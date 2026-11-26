import { standardFileMapping } from '../reading-ingestion/mapping/mapping-validator';
import { ScheduleType } from '../reading-ingestion/reading-source.constants';
import { RestPullAdapter } from './adapters/rest-pull.adapter';
import { WebhookReadingAdapter } from './adapters/webhook.adapter';
import { SourceFields, validateSourceFields } from './reading-source-validation';
import { authSummary, mergeAuth } from './source-credentials';

const rest = new RestPullAdapter();
const hook = new WebhookReadingAdapter();
const json = { ...standardFileMapping({ strict: true }), format: 'json', recordsPath: '$.data[*]' } as unknown as Record<string, unknown>;
const fields = (over: Partial<SourceFields> = {}): SourceFields => ({
  name: 'Main API',
  description: null,
  config: { baseUrl: 'https://api.example.com/readings' },
  mapping: json,
  scheduleType: ScheduleType.INTERVAL,
  scheduleValue: '60',
  timezone: 'Asia/Dubai',
  retryPolicy: null,
  breakerThreshold: 5,
  networkAllowlist: null,
  expectation: null,
  retentionDays: null,
  ...over,
});
const paths = (r: { issues: Array<{ path: string }> }) => r.issues.map((i) => i.path);
const opts = { isLegacy: false, requireMapping: true };

describe('validateSourceFields', () => {
  it('accepts a complete source', () => {
    const r = validateSourceFields(rest, fields(), {}, opts);
    expect(r.issues).toEqual([]);
    expect(r.mapping?.format).toBe('json');
  });

  it('the schedule must suit the adapter\'s mode: polled sources are manual / interval / cron, a webhook is push', () => {
    expect(paths(validateSourceFields(rest, fields({ scheduleType: ScheduleType.PUSH, scheduleValue: null }), {}, opts))).toContain('scheduleType');
    expect(paths(validateSourceFields(rest, fields({ scheduleValue: 'x' }), {}, opts))).toContain('scheduleValue');
    expect(paths(validateSourceFields(rest, fields({ scheduleType: ScheduleType.CRON, scheduleValue: '0 6 * * *' }), {}, opts))).toEqual([]);
    expect(paths(validateSourceFields(rest, fields({ timezone: 'Mars/Base' }), {}, opts))).toContain('timezone');
    expect(paths(validateSourceFields(hook, fields({ config: {}, scheduleType: ScheduleType.PUSH, scheduleValue: null }), {}, opts))).toEqual([]);
  });

  it('requires a mapping only when asked, and reports mapping problems under mapping.*', () => {
    expect(paths(validateSourceFields(rest, fields({ mapping: null }), {}, opts))).toContain('mapping');
    expect(paths(validateSourceFields(rest, fields({ mapping: null }), {}, { ...opts, requireMapping: false }))).toEqual([]);
    const bad = validateSourceFields(rest, fields({ mapping: { ...json, value: { semantics: 'delta' } } }), {}, opts);
    expect(bad.issues[0].path).toBe('mapping.value.semantics');
  });

  it('D2: only the legacy source may keep units as received; everyone else must convert to kWh', () => {
    const passthrough = { ...standardFileMapping({ strict: false }), format: 'json', recordsPath: '$.data[*]' } as unknown as Record<string, unknown>;
    expect(paths(validateSourceFields(rest, fields({ mapping: passthrough }), {}, opts))).toContain('mapping.units.mode');
    expect(paths(validateSourceFields(rest, fields({ mapping: passthrough }), {}, { isLegacy: true, requireMapping: true }))).not.toContain('mapping.units.mode');
  });

  it('checks the mapping format against what the adapter can carry, and the adapter configuration with its credentials', () => {
    expect(paths(validateSourceFields(rest, fields({ mapping: standardFileMapping({ strict: true }) as never }), {}, opts))).not.toContain('mapping.format'); // csv is fine over REST
    const xlsx = { ...standardFileMapping({ strict: true }), format: 'xlsx' } as unknown as Record<string, unknown>;
    expect(paths(validateSourceFields(rest, fields({ mapping: xlsx }), {}, opts))).toContain('mapping.format');
    expect(paths(validateSourceFields(rest, fields({ config: {} }), {}, opts))).toContain('config.baseUrl');
    expect(paths(validateSourceFields(rest, fields(), { authType: 'bearer' }, opts))).toContain('auth.bearerToken');
  });

  it('bounds the retry policy, the breaker, the allowlist, the expectation and the retention', () => {
    const r = validateSourceFields(
      rest,
      fields({
        retryPolicy: { maxAttempts: 0, baseDelayMs: 10, maxDelayMs: 5 },
        breakerThreshold: 0,
        networkAllowlist: [{ host: '10.0.*' }],
        expectation: { type: 'file_per_dtu', cutoffTime: '25:00' },
        retentionDays: 0,
      }),
      {},
      opts,
    );
    expect(paths(r)).toEqual(expect.arrayContaining(['retryPolicy.maxAttempts', 'retryPolicy.baseDelayMs', 'retryPolicy.maxDelayMs', 'breakerThreshold', 'networkAllowlist', 'expectation.type', 'expectation.cutoffTime', 'retentionDays']));
    expect(paths(validateSourceFields(rest, fields({ networkAllowlist: [{ host: '192.168.217.110', port: 2222 }], expectation: { type: 'all_mapped_meters', cutoffTime: '06:30', propertyIds: [1, 2] }, retentionDays: 400, retryPolicy: { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 30000 } }), {}, opts))).toEqual([]);
  });
});

describe('source credentials', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });

  it('say only WHICH settings are stored, never a value, and keep stored secrets the form did not resend', async () => {
    const { encryptAuth } = await import('./source-credentials');
    const encrypted = encryptAuth({ authType: 'bearer', bearerToken: 'super-secret-token', apiKeyHeader: '' });
    expect(encrypted).not.toContain('super-secret-token');
    const summary = authSummary(rest.describe(), encrypted);
    expect(summary).toEqual({ configured: true, fields: ['authType', 'bearerToken'] });
    expect(JSON.stringify(summary)).not.toContain('super-secret-token');
    expect(authSummary(rest.describe(), null)).toEqual({ configured: false, fields: [] });
    expect(mergeAuth({ bearerToken: 'old', authType: 'bearer' }, { authType: 'api_key', apiKey: 'k' })).toEqual({ bearerToken: 'old', authType: 'api_key', apiKey: 'k' });
    expect(mergeAuth({ bearerToken: 'old', authType: 'bearer' }, { bearerToken: '' })).toEqual({ authType: 'bearer' });
  });
});
