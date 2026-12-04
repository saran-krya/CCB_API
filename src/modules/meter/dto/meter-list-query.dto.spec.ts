import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { MeterQueryDto, SubMeterQueryDto } from './meter.dto';

// The Meter Inventory lists are narrowed by place (community, property), status, search, the meters' type, make and integration source — and, for sub meters, by where the meter stands on its unit
// (`mapping`). There is NO origin filter and NO unit filter: both were removed, so a request that still names one is refused instead of being silently ignored. The DTOs run through a ValidationPipe
// built with the exact options main.ts installs globally, so nothing unknown gets through.
describe('meter list query validation (global ValidationPipe options)', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const run = (metatype: new () => unknown, query: unknown) => pipe.transform(query, { type: 'query', metatype });
  const rejected = (metatype: new () => unknown, query: unknown) => expect(run(metatype, query)).rejects.toBeInstanceOf(BadRequestException);

  describe('SubMeterQueryDto', () => {
    it('reads the remaining filters: place, status, mapping, meter type, manufacturer and source', async () => {
      await expect(
        run(SubMeterQueryDto, { communityId: '3', propertyId: '7', status: 'active', mapping: 'unmapped', meterType: 'ultrasonic', manufacturer: 'Kamstrup', sourceId: '4' }),
      ).resolves.toMatchObject({ communityId: 3, propertyId: 7, status: 'active', mapping: 'unmapped', meterType: 'ultrasonic', manufacturer: 'Kamstrup', sourceId: 4 });
    });

    it('has no unit filter and no origin filter: asking for either is a 400', async () => {
      await rejected(SubMeterQueryDto, { unitId: '12' });
      await rejected(SubMeterQueryDto, { origin: 'EXTERNAL' });
    });
  });

  describe('MeterQueryDto (master meters)', () => {
    it('has no origin filter: asking for it is a 400, while the other filters are still read', async () => {
      await expect(run(MeterQueryDto, { communityId: '3', propertyId: '7' })).resolves.toMatchObject({ communityId: 3, propertyId: 7 });
      await rejected(MeterQueryDto, { origin: 'CCB' });
    });
  });
});
