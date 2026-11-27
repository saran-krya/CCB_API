import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { CreateIntegrationSourceDto, UpdateIntegrationSourceDto } from './integration-source.dto';

/** Runs a payload through the same two steps the global ValidationPipe does (src/main.ts): convert with implicit conversion, then validate with whitelist + forbidNonWhitelisted.
 *  Resolves to every failed constraint as "property: message". */
async function failures<T extends object>(cls: new () => T, plain: Record<string, unknown>): Promise<string[]> {
  const errors = await validate(plainToInstance(cls, plain, { enableImplicitConversion: true }), { whitelist: true, forbidNonWhitelisted: true });
  return errors.flatMap((error) => Object.values(error.constraints ?? {}).map((message) => `${error.property}: ${message}`));
}

const BASE = { name: 'Supabase master data', code: 'SUPABASE', sourceType: IntegrationSourceType.OTHER_EXTERNAL };

describe('CreateIntegrationSourceDto — syncFrequency', () => {
  it.each(['manual', 'every_15_minutes', 'hourly', 'daily', 'webhook', '0 2 * * *', '*/30 * * * *', '@daily'])('accepts %j', async (syncFrequency) => {
    expect(await failures(CreateIntegrationSourceDto, { ...BASE, syncFrequency })).toEqual([]);
  });

  it('accepts a source that sets no frequency at all, and one that sends it empty (both mean no schedule)', async () => {
    expect(await failures(CreateIntegrationSourceDto, BASE)).toEqual([]);
    expect(await failures(CreateIntegrationSourceDto, { ...BASE, syncFrequency: '' })).toEqual([]);
  });

  it.each(['Hourly', 'every hour', '* * * *', '60 * * * *', '0 0 31 2 *', 'nonsense'])('refuses %j with a message that names the accepted values', async (syncFrequency) => {
    const result = await failures(CreateIntegrationSourceDto, { ...BASE, syncFrequency });
    expect(result).toHaveLength(1);
    expect(result[0]).toMatch(/^syncFrequency: syncFrequency must be manual, webhook, every_15_minutes, hourly, daily, or a valid cron expression/);
  });

  it('still refuses a frequency that is not text, or longer than 100 characters', async () => {
    expect((await failures(CreateIntegrationSourceDto, { ...BASE, syncFrequency: { $ne: null } })).length).toBeGreaterThan(0);
    expect((await failures(CreateIntegrationSourceDto, { ...BASE, syncFrequency: `0 2 * * * ${' '.repeat(100)}` })).length).toBeGreaterThan(0);
  });

  it('does not change what a direction accepts', async () => {
    for (const syncDirection of ['inbound', 'outbound', 'bidirectional']) expect(await failures(CreateIntegrationSourceDto, { ...BASE, syncDirection })).toEqual([]);
    expect(await failures(CreateIntegrationSourceDto, { ...BASE, syncDirection: 'sideways' })).toEqual([expect.stringMatching(/^syncDirection:/)]);
  });
});

describe('UpdateIntegrationSourceDto — syncFrequency', () => {
  it('an update that does not mention the frequency is never judged by it (an existing source keeps whatever it has)', async () => {
    expect(await failures(UpdateIntegrationSourceDto, {})).toEqual([]);
    expect(await failures(UpdateIntegrationSourceDto, { name: 'Renamed' })).toEqual([]);
  });

  it('judges a frequency that is sent exactly like a create does', async () => {
    expect(await failures(UpdateIntegrationSourceDto, { syncFrequency: 'manual' })).toEqual([]);
    expect(await failures(UpdateIntegrationSourceDto, { syncFrequency: '0 2 * * *' })).toEqual([]);
    expect(await failures(UpdateIntegrationSourceDto, { syncFrequency: 'Hourly' })).toEqual([expect.stringMatching(/^syncFrequency: /)]);
  });
});
