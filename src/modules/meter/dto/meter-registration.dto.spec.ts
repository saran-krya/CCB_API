import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { CreateMasterMeterDto, CreateSubMeterDto } from './meter.dto';

// Request-validation tests for registering ONE meter, run through a ValidationPipe built with the exact options main.ts installs globally.
// Two rules: a serial number is required (the unique index still decides duplicates), and a sub meter is never registered on a unit — it is
// created in stock and put on a unit only through the Meter Assignment workflow.
describe('meter registration DTO validation (global ValidationPipe options)', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const run = (metatype: new () => unknown, body: unknown) => pipe.transform(body, { type: 'body', metatype });

  /** The 400's validation messages, flattened. */
  async function rejectionMessages(metatype: new () => unknown, body: unknown): Promise<string[]> {
    const error = await run(metatype, body).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    const { message } = (error as BadRequestException).getResponse() as { message: string | string[] };
    return Array.isArray(message) ? message : [message];
  }

  describe('CreateMasterMeterDto', () => {
    it('accepts a property and a serial number', async () => {
      await expect(run(CreateMasterMeterDto, { propertyId: 1, serialNumber: 'SN-1' })).resolves.toMatchObject({ propertyId: 1, serialNumber: 'SN-1' });
    });

    it('requires the serial number', async () => {
      expect(await rejectionMessages(CreateMasterMeterDto, { propertyId: 1 })).toContain('Serial Number is required');
    });

    it('treats a blank serial number as missing, and trims a real one', async () => {
      expect(await rejectionMessages(CreateMasterMeterDto, { propertyId: 1, serialNumber: '   ' })).toContain('Serial Number is required');
      await expect(run(CreateMasterMeterDto, { propertyId: 1, serialNumber: '  SN-2  ' })).resolves.toMatchObject({ serialNumber: 'SN-2' });
    });
  });

  describe('CreateSubMeterDto', () => {
    it('accepts a property, a master meter and a serial number', async () => {
      await expect(run(CreateSubMeterDto, { propertyId: 1, masterMeterId: 10, serialNumber: 'SN-1' })).resolves.toMatchObject({ masterMeterId: 10, serialNumber: 'SN-1' });
    });

    it('requires the serial number', async () => {
      expect(await rejectionMessages(CreateSubMeterDto, { propertyId: 1, masterMeterId: 10 })).toContain('Serial Number is required');
      expect(await rejectionMessages(CreateSubMeterDto, { propertyId: 1, masterMeterId: 10, serialNumber: ' ' })).toContain('Serial Number is required');
    });

    it('refuses a unit: a sub meter is registered in stock, never on a unit', async () => {
      const messages = await rejectionMessages(CreateSubMeterDto, { propertyId: 1, masterMeterId: 10, serialNumber: 'SN-1', unitId: 101 });
      expect(messages.join(' ')).toMatch(/cannot be registered on a unit/);
    });
  });
});
