import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConfirmOccupancyDto } from './unit-occupancy.dto';

/**
 * The confirmation of a move-in / move-out, validated exactly as the application's global ValidationPipe does it (`transform: true`, `enableImplicitConversion: true`). `confirmed` must be the literal `true`:
 * with implicit conversion a boolean property is converted with `Boolean(value)`, so without the raw-value transform the TEXT "false" would have passed as a confirmation.
 */
const check = async (body: Record<string, unknown>) => {
  const dto = plainToInstance(ConfirmOccupancyDto, body, { enableImplicitConversion: true });
  return validate(dto, { whitelist: true, forbidNonWhitelisted: true });
};

describe('ConfirmOccupancyDto', () => {
  const valid = { confirmed: true, effectiveDate: '2026-11-20' };

  it('accepts a literal true, a calendar date, an optional customer and an optional note', async () => {
    expect(await check(valid)).toEqual([]);
    expect(await check({ ...valid, customerId: 12, notes: 'Keys handed over.' })).toEqual([]);
  });

  it.each([
    ['the text "false"', 'false'],
    ['the text "true"', 'true'],
    ['the text "yes"', 'yes'],
    ['the number 1', 1],
    ['the number 0', 0],
    ['an object', {}],
    ['a list', [true]],
    ['null', null],
    ['false', false],
  ])('refuses %s as a confirmation', async (_label, confirmed) => {
    const errors = await check({ ...valid, confirmed });
    expect(errors.some((error) => error.property === 'confirmed')).toBe(true);
  });

  it('refuses a missing confirmation', async () => {
    const errors = await check({ effectiveDate: '2026-11-20' });
    expect(errors.some((error) => error.property === 'confirmed')).toBe(true);
  });

  it('refuses a date that is not a calendar date in the one allowed form', async () => {
    for (const effectiveDate of ['20/11/2026', '2026-11-20T10:00:00Z', '2026-02-30', 'yesterday', '']) {
      const errors = await check({ ...valid, effectiveDate });
      expect(errors.some((error) => error.property === 'effectiveDate')).toBe(true);
    }
  });

  it('refuses notes beyond 500 characters, a customer id that is not a positive whole number, and fields it does not know', async () => {
    expect((await check({ ...valid, notes: 'x'.repeat(501) })).some((e) => e.property === 'notes')).toBe(true);
    expect((await check({ ...valid, customerId: 0 })).some((e) => e.property === 'customerId')).toBe(true);
    expect((await check({ ...valid, customerId: 1.5 })).some((e) => e.property === 'customerId')).toBe(true);
    expect((await check({ ...valid, extra: 1 })).length).toBeGreaterThan(0);
  });
});
