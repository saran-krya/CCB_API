import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { standardFileMapping } from '../reading-ingestion/mapping/mapping-validator';
import { ScheduleType } from '../reading-ingestion/reading-source.constants';
import { MqttReadingAdapter } from './adapters/mqtt.adapter';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { RestPullAdapter } from './adapters/rest-pull.adapter';
import { SftpReadingAdapter } from './adapters/sftp-reading.adapter';
import { WebhookReadingAdapter } from './adapters/webhook.adapter';
import {
  allowlistDiffers,
  BUSINESS_ACCESS,
  businessConfig,
  changedBusinessKeys,
  changedConnectionKeys,
  connectionConfigured,
  FULL_ACCESS,
  mergeBusinessConfig,
  mergeConnectionConfig,
  PLATFORM_ACCESS,
} from './reading-source-connection';
import { ReadingSourceService } from './reading-source.service';
import { decryptAuth } from './source-credentials';

/**
 * The split of a meter reading source between its two owners (docs/READING_SOURCE_RESPONSIBILITIES.md), tested at the service — where the fields are decided — against an
 * in-memory stand-in for the table:
 *   - the PLATFORM administrator (READING_SOURCE_CONNECTION_MANAGE) completes the connection of a source the business registered, once: address / URL, credentials, allow-list, webhook
 *     secret. It registers nothing and changes no business setting (403) — `PLATFORM_ACCESS` is connection-only;
 *   - the BUSINESS administrator registers the source and manages everything else, never reads the connection's values and can neither set nor change them;
 *   - a caller that holds BOTH permissions (`FULL_ACCESS` — nobody by default: it is what a deliberately double-privileged account, or an internal caller that did its own checks, gets) does both.
 */

const MAPPING = { ...standardFileMapping({ strict: true }), format: 'json', recordsPath: '$.data[*]' } as unknown as Record<string, unknown>;

class FakeTable {
  rows: any[] = [];
  private next = 1;
  exist = jest.fn(async ({ where }: any) => this.rows.some((r) => r.code === where.code));
  create = (entity: any) => ({ ...entity });
  save = jest.fn(async (entity: any) => {
    if (!entity.id) {
      entity.id = this.next++;
      entity.createdAt = new Date();
      this.rows.push(entity);
    }
    entity.updatedAt = new Date();
    return entity;
  });
  find = jest.fn(async () => this.rows);
  findOne = jest.fn(async ({ where }: any) => this.rows.find((r) => r.id === where.id) ?? null);
  update = jest.fn(async (id: number, patch: Record<string, unknown>) => {
    Object.assign(this.rows.find((r) => r.id === id) ?? {}, patch);
  });
  createQueryBuilder = () => {
    let one: number | null = null;
    let ids: number[] = [];
    const qb: any = {
      select: () => qb,
      addSelect: () => qb,
      where: (_sql: string, params: any) => {
        if (params?.id !== undefined) one = params.id;
        if (params?.ids) ids = params.ids;
        return qb;
      },
      getOne: async () => this.rows.find((r) => r.id === one) ?? null,
      getMany: async () => this.rows.filter((r) => ids.includes(r.id)),
    };
    return qb;
  };
}

function build() {
  const table = new FakeTable();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const legacy = { envSummary: () => ({ host: 'sftp.internal.example', port: 22, remotePath: '/incoming', cronEnabled: true }) };
  const registry = new ReadingSourceAdapterRegistry([new RestPullAdapter(), new WebhookReadingAdapter(), new SftpReadingAdapter(() => ({}) as never), new MqttReadingAdapter(() => ({}) as never)]);
  const service = new ReadingSourceService(table as never, {} as never, { count: jest.fn() } as never, {} as never, {} as never, registry, {} as never, {} as never, legacy as never, audit as never);
  return { service, table, audit };
}

const business = {
  name: 'Main HES',
  mapping: MAPPING,
  scheduleType: ScheduleType.INTERVAL,
  scheduleValue: '60',
  expectation: { type: 'all_mapped_meters', communityIds: [1] },
  retentionDays: 90,
};
const FULL_CONNECTION = { baseUrl: 'https://hes.internal.example/api/readings', headers: { 'X-Tenant': 'acme' } };
const SECRET = 'sk-live-very-secret-123';

describe('a reading source is split between the platform administrator (connection) and the business administrator (everything else)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
  });

  describe('registering a source', () => {
    it('the BUSINESS administrator registers it with its business settings only — the connection stays empty, the source stays off', async () => {
      const { service, table } = build();
      const view = await service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: { overlapMinutes: 30 } } as never, 5, BUSINESS_ACCESS);

      expect(view).toMatchObject({ code: 'hes-main', enabled: false, connection: { configured: false, canManage: false }, config: { overlapMinutes: 30 } });
      expect(table.rows[0].authConfigEncrypted).toBeNull();
      expect(table.rows[0].config).toEqual({ overlapMinutes: 30 });
    });

    it('refuses (403) a connection setting from the business administrator — naming the setting, never a value — and saves nothing', async () => {
      const { service, table } = build();
      const attempt = service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: { ...FULL_CONNECTION } } as never, 5, BUSINESS_ACCESS);

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toMatchObject({ response: { code: 'READING_SOURCE_CONNECTION_FORBIDDEN', fields: ['baseUrl', 'headers'] } });
      expect(JSON.stringify(await attempt.catch((e) => e.getResponse()))).not.toContain('hes.internal.example');
      expect(table.rows).toHaveLength(0);
    });

    it.each([
      ['a credential', { auth: { authType: 'api_key', apiKey: SECRET } }, 'auth'],
      ['a network allow-list', { networkAllowlist: [{ host: '10.0.0.5' }] }, 'networkAllowlist'],
      ['a setting the adapter does not declare at all (the safe side: it is treated as connection)', { config: { rogue: 'x' } }, 'rogue'],
    ])('refuses %s from the business administrator', async (_label, extra, field) => {
      const { service, table } = build();
      await expect(service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, ...extra } as never, 5, BUSINESS_ACCESS)).rejects.toMatchObject({ response: { fields: [field] } });
      expect(table.rows).toHaveLength(0);
    });

    it('ignores blank connection fields from a form (an empty text box is not a change)', async () => {
      const { service } = build();
      await expect(service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: { baseUrl: '', headers: {}, overlapMinutes: 15 } } as never, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ code: 'hes-main' });
    });

    it('does not let the business administrator switch a source on at registration (its connection cannot be complete)', async () => {
      const { service, table } = build();
      await expect(service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, enabled: true } as never, 5, BUSINESS_ACCESS)).rejects.toBeInstanceOf(BadRequestException);
      expect(table.rows).toHaveLength(0);
    });

    it('still checks everything else for the business administrator: a bad schedule is refused', async () => {
      const { service } = build();
      await expect(service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, scheduleValue: 'x' } as never, 5, BUSINESS_ACCESS)).rejects.toMatchObject({ response: { issues: [{ path: 'scheduleValue' }] } });
    });

    it('the PLATFORM administrator (connection only) cannot register a source — 403 naming "registration", nothing is saved: it completes the connection of a source the business registered', async () => {
      const { service, table } = build();
      const attempt = service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: FULL_CONNECTION, auth: { authType: 'api_key', apiKey: SECRET } } as never, 1, PLATFORM_ACCESS);

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toMatchObject({ response: { code: 'READING_SOURCE_BUSINESS_FORBIDDEN', fields: ['registration'] } });
      expect(JSON.stringify(await attempt.catch((e) => e.getResponse()))).not.toContain(SECRET);
      expect(table.rows).toHaveLength(0);
    });

    it('a caller that holds BOTH permissions (FULL_ACCESS) registers a source with its whole connection in one go; the credentials are stored encrypted', async () => {
      const { service, table } = build();
      const view = await service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: FULL_CONNECTION, auth: { authType: 'api_key', apiKey: SECRET }, networkAllowlist: [{ host: '10.0.0.5' }], enabled: true } as never, 1, FULL_ACCESS);

      expect(view).toMatchObject({ enabled: true, connection: { configured: true, canManage: true }, config: { baseUrl: FULL_CONNECTION.baseUrl }, auth: { configured: true, fields: ['authType', 'apiKey'] } });
      expect(table.rows[0].authConfigEncrypted).not.toContain(SECRET);
      expect(decryptAuth(table.rows[0].authConfigEncrypted)).toMatchObject({ apiKey: SECRET });
    });
  });

  describe('what each administrator can read of a source', () => {
    const seed = async () => {
      const ctx = build();
      // a fully configured source — registered by the business and completed by the platform administrator — in one step (FULL_ACCESS: the connection-only platform administrator cannot register)
      await ctx.service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: { ...FULL_CONNECTION, overlapMinutes: 45 }, auth: { authType: 'api_key', apiKey: SECRET }, networkAllowlist: [{ host: '10.0.0.5' }] } as never, 1, FULL_ACCESS);
      return ctx;
    };

    it('the platform administrator sees the connection settings and WHICH credential fields are set — never a credential value', async () => {
      const { service } = await seed();
      const view = await service.findOne(1, PLATFORM_ACCESS);

      expect(view.config).toMatchObject({ baseUrl: FULL_CONNECTION.baseUrl, overlapMinutes: 45 });
      expect(view.auth).toEqual({ configured: true, fields: ['authType', 'apiKey'] });
      expect(JSON.stringify(view)).not.toContain(SECRET);
    });

    it('the business administrator sees the business settings only: no address, no header, no allow-list host, no credential field names, no secret', async () => {
      const { service } = await seed();
      for (const view of [await service.findOne(1, BUSINESS_ACCESS), (await service.list(BUSINESS_ACCESS))[0], await service.findOne(1)]) {
        expect(view.config).toEqual({ overlapMinutes: 45 });
        expect(view.auth).toEqual({ configured: true, fields: [] });
        expect(view.connection).toEqual({ configured: true, canManage: false });
        const text = JSON.stringify(view);
        for (const leak of [SECRET, 'hes.internal.example', 'X-Tenant', 'apiKey']) expect(text).not.toContain(leak);
        expect(view.mapping).toEqual(MAPPING); // the business settings are all there
        expect(view.expectation).toMatchObject({ communityIds: [1] });
      }
    });

    it('the legacy SFTP source: the business administrator sees whether the nightly job is on, not the server, port or folder (the SFTP_* environment)', async () => {
      const { service, table } = build();
      table.rows.push({ id: 9, code: 'legacy-sftp', name: 'SFTP', adapterKey: 'sftp', isLegacy: true, enabled: true, paused: false, config: { filePattern: '.*' }, scheduleType: 'manual', timezone: 'Asia/Dubai', breakerThreshold: 5, networkAllowlist: null, createdAt: new Date(), updatedAt: new Date() });

      expect((await service.findOne(9, PLATFORM_ACCESS)).config).toMatchObject({ host: 'sftp.internal.example', port: 22, remotePath: '/incoming', cronEnabled: true });
      const seen = await service.findOne(9, BUSINESS_ACCESS);
      expect(seen.config).toEqual({ filePattern: '.*', cronEnabled: true });
      expect(JSON.stringify(seen)).not.toContain('sftp.internal.example');
    });
  });

  describe('changing a source', () => {
    const seed = async () => {
      const ctx = build();
      // a fully configured source — registered by the business and completed by the platform administrator — in one step (FULL_ACCESS: the connection-only platform administrator cannot register)
      await ctx.service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: { ...FULL_CONNECTION, overlapMinutes: 45 }, auth: { authType: 'api_key', apiKey: SECRET }, networkAllowlist: [{ host: '10.0.0.5' }] } as never, 1, FULL_ACCESS);
      return ctx;
    };

    it('the business administrator changes business settings — name, schedule, retention, expected deliveries, an adapter business setting — and the stored connection is kept untouched', async () => {
      const { service, table } = await seed();
      const view = await service.update(1, { name: 'Renamed', scheduleValue: '30', retentionDays: 30, expectation: { type: 'all_mapped_meters', communityIds: [1, 2] } as never, config: { overlapMinutes: 10 } }, 5, BUSINESS_ACCESS);

      expect(view).toMatchObject({ name: 'Renamed', scheduleValue: '30', retentionDays: 30, config: { overlapMinutes: 10 } });
      expect(table.rows[0].config).toEqual({ ...FULL_CONNECTION, overlapMinutes: 10 }); // the connection part survived the business-only edit
      expect(decryptAuth(table.rows[0].authConfigEncrypted)).toMatchObject({ apiKey: SECRET });
      expect(table.rows[0].networkAllowlist).toHaveLength(1);
    });

    it('a business-only edit may resend the connection values unchanged, but not CHANGE one', async () => {
      const { service, table } = await seed();
      await expect(service.update(1, { config: { ...FULL_CONNECTION, overlapMinutes: 12 } }, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ config: { overlapMinutes: 12 } });

      const attempt = service.update(1, { config: { ...FULL_CONNECTION, baseUrl: 'https://evil.example/exfil', overlapMinutes: 12 } }, 5, BUSINESS_ACCESS);
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toMatchObject({ response: { fields: ['baseUrl'] } });
      expect(table.rows[0].config.baseUrl).toBe(FULL_CONNECTION.baseUrl);
    });

    it('the business administrator cannot set or replace a credential, or change the allow-list', async () => {
      const { service, table } = await seed();
      await expect(service.update(1, { auth: { apiKey: 'attacker-key' } }, 5, BUSINESS_ACCESS)).rejects.toMatchObject({ response: { fields: ['auth'] } });
      await expect(service.update(1, { networkAllowlist: [{ host: '10.0.0.5' }, { host: '169.254.169.254' }] }, 5, BUSINESS_ACCESS)).rejects.toMatchObject({ response: { fields: ['networkAllowlist'] } });
      await expect(service.update(1, { networkAllowlist: [] }, 5, BUSINESS_ACCESS)).rejects.toMatchObject({ response: { fields: ['networkAllowlist'] } });
      expect(decryptAuth(table.rows[0].authConfigEncrypted)).toMatchObject({ apiKey: SECRET });
      expect(table.rows[0].networkAllowlist).toHaveLength(1);
      // the same allow-list, resent, is not a change
      await expect(service.update(1, { networkAllowlist: [{ host: '10.0.0.5' }] }, 5, BUSINESS_ACCESS)).resolves.toBeDefined();
    });

    it('the platform administrator changes the connection: address, credentials (merged, never echoed), allow-list', async () => {
      const { service, table, audit } = await seed();
      await service.update(1, { config: { ...FULL_CONNECTION, baseUrl: 'https://hes2.internal.example/api' }, auth: { apiKey: 'rotated' }, networkAllowlist: [{ host: '10.0.0.6' }] }, 1, PLATFORM_ACCESS);

      expect(table.rows[0].config.baseUrl).toBe('https://hes2.internal.example/api');
      expect(decryptAuth(table.rows[0].authConfigEncrypted)).toMatchObject({ authType: 'api_key', apiKey: 'rotated' });
      expect(table.rows[0].networkAllowlist[0]).toMatchObject({ host: '10.0.0.6', approvedBy: 1 });
      expect(JSON.stringify(audit.record.mock.calls)).not.toContain('rotated'); // the audit trail names the credential fields, never a value
    });

    it('the platform administrator (connection only) cannot change a business setting — name, schedule, retention, enabling, an adapter setting — 403 naming them (never a value), and the stored settings are kept', async () => {
      const { service, table } = await seed();
      const attempt = service.update(1, { name: 'Hijacked', scheduleValue: '5', retentionDays: 1, enabled: true, config: { overlapMinutes: 1 } }, 1, PLATFORM_ACCESS);

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toMatchObject({ response: { code: 'READING_SOURCE_BUSINESS_FORBIDDEN', fields: ['name', 'scheduleValue', 'retentionDays', 'enabled', 'overlapMinutes'] } });
      expect(table.rows[0]).toMatchObject({ name: 'Main HES', scheduleValue: '60', retentionDays: 90, enabled: false });
      expect(table.rows[0].config.overlapMinutes).toBe(45);
    });

    it('a connection edit by the platform administrator keeps the stored BUSINESS settings: the adapter setting (overlapMinutes), the name and the schedule are untouched', async () => {
      const { service, table } = await seed();
      await service.update(1, { config: { baseUrl: 'https://hes3.internal.example/api' } }, 1, PLATFORM_ACCESS);

      expect(table.rows[0].config).toMatchObject({ baseUrl: 'https://hes3.internal.example/api', overlapMinutes: 45 });
      expect(table.rows[0]).toMatchObject({ name: 'Main HES', scheduleValue: '60', retentionDays: 90 });
    });

    it('resending the business setting UNCHANGED alongside a connection edit is not a change (a form that carries every field)', async () => {
      const { service, table } = await seed();
      await expect(service.update(1, { config: { baseUrl: 'https://hes4.internal.example/api', overlapMinutes: 45 } }, 1, PLATFORM_ACCESS)).resolves.toBeDefined();

      expect(table.rows[0].config).toMatchObject({ baseUrl: 'https://hes4.internal.example/api', overlapMinutes: 45 });
    });

    it('a source is enabled only when its connection is complete: the business administrator is told who completes it, the platform administrator completes it, then the business administrator enables it', async () => {
      const { service } = build();
      await service.create({ code: 'hes-main', adapterKey: 'rest_pull', ...business, config: {} } as never, 5, BUSINESS_ACCESS);

      const refused = service.setEnabled(1, true, 5, BUSINESS_ACCESS);
      await expect(refused).rejects.toBeInstanceOf(BadRequestException);
      await expect(refused).rejects.toMatchObject({ response: { message: expect.arrayContaining([expect.stringContaining('platform administrator')]) } });

      await service.update(1, { config: FULL_CONNECTION, auth: { authType: 'none' } }, 1, PLATFORM_ACCESS);
      await expect(service.setEnabled(1, true, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: true, config: {} });
    });

    it('pause, resume and disable are business operations and return a view without the connection', async () => {
      const { service } = await seed();
      await service.setEnabled(1, true, 5, BUSINESS_ACCESS);
      const paused = await service.pause(1, 5, BUSINESS_ACCESS);
      expect(paused).toMatchObject({ paused: true, connection: { canManage: false } });
      expect(JSON.stringify(paused)).not.toContain('hes.internal.example');
      expect((await service.resume(1, 5, BUSINESS_ACCESS)).paused).toBe(false);
      expect((await service.setEnabled(1, false, 5, BUSINESS_ACCESS)).enabled).toBe(false);
    });
  });

  describe('the webhook secret is a connection secret', () => {
    const pushSource = async () => {
      const ctx = build();
      await ctx.service.create({ code: 'hook-1', adapterKey: 'webhook', name: 'Hook', mapping: MAPPING, scheduleType: ScheduleType.PUSH } as never, 5, BUSINESS_ACCESS);
      return ctx;
    };

    it('only the platform administrator can issue one — the service refuses the business administrator even if the route let it through', async () => {
      const { service } = await pushSource();
      await expect(service.generateWebhookSecret(1, 5, BUSINESS_ACCESS)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.generateWebhookSecret(1, 5)).rejects.toBeInstanceOf(ForbiddenException); // no access given = business-only

      const issued = await service.generateWebhookSecret(1, 1, PLATFORM_ACCESS);
      expect(issued.secret).toMatch(/^[0-9a-f]{64}$/);
    });

    it('a webhook source has no connection settings: the business administrator can register and tune it completely', async () => {
      const { service } = await pushSource();
      const view = await service.update(1, { config: { toleranceSeconds: 120, requireTimestamp: true } }, 5, BUSINESS_ACCESS);
      expect(view.config).toEqual({ toleranceSeconds: 120, requireTimestamp: true });
    });
  });
});

describe('reading-source-connection helpers', () => {
  const rest = new RestPullAdapter().describe();
  const sftp = new SftpReadingAdapter(() => ({}) as never).describe();
  const mqtt = new MqttReadingAdapter(() => ({}) as never).describe();
  const hook = new WebhookReadingAdapter().describe();

  it('every adapter declares its connection settings; a webhook has none and no adapter marks a pure business setting as connection', () => {
    const connectionOf = (d: typeof rest) => d.configFields.filter((f) => f.connection).map((f) => f.name).sort();
    expect(connectionOf(rest)).toEqual(['baseUrl', 'headers', 'method', 'queryParams', 'requestBody']);
    expect(connectionOf(sftp)).toEqual(['archiveBase', 'host', 'hostKeyFingerprint', 'port', 'remotePath']);
    expect(connectionOf(mqtt)).toEqual(['brokerUrl', 'caPem', 'clientId', 'rejectUnauthorized', 'topics']);
    expect(connectionOf(hook)).toEqual([]);
    for (const d of [rest, sftp, mqtt, hook]) for (const f of d.configFields.filter((x) => ['pagination', 'filePattern', 'qos', 'toleranceSeconds'].includes(x.name))) expect(f.connection).toBeUndefined();
  });

  it('a credential is always a connection setting: every adapter keeps its secrets out of the business config', () => {
    for (const d of [rest, sftp, mqtt]) for (const secret of d.secretFields) expect(d.configFields.map((f) => f.name)).not.toContain(secret.name);
  });

  it('businessConfig keeps declared business settings only (unknown adapter: nothing)', () => {
    expect(businessConfig({ baseUrl: 'x', pagination: { type: 'none' }, other: 1 }, rest)).toEqual({ pagination: { type: 'none' } });
    expect(businessConfig({ a: 1 }, null)).toEqual({});
    expect(businessConfig({ host: 'h', cronEnabled: true }, sftp, ['cronEnabled'])).toEqual({ cronEnabled: true });
  });

  it('changedConnectionKeys ignores key order and blanks; mergeBusinessConfig keeps the stored connection', () => {
    expect(changedConnectionKeys({ headers: { a: '1', b: '2' } }, { headers: { b: '2', a: '1' } }, rest)).toEqual([]);
    expect(changedConnectionKeys({}, { baseUrl: '', headers: {}, queryParams: null }, rest)).toEqual([]);
    expect(changedConnectionKeys({ baseUrl: 'a' }, { baseUrl: 'b', pagination: {} }, rest)).toEqual(['baseUrl']);
    expect(mergeBusinessConfig({ baseUrl: 'a', overlapMinutes: 1 }, { overlapMinutes: 2, baseUrl: 'ignored' }, rest)).toEqual({ baseUrl: 'a', overlapMinutes: 2 });
  });

  it('connectionConfigured is about presence only', () => {
    expect(connectionConfigured({ baseUrl: ' ' }, rest)).toBe(false);
    expect(connectionConfigured({ baseUrl: 'https://x' }, rest)).toBe(true);
    expect(connectionConfigured({ brokerUrl: 'mqtts://b', topics: [] }, mqtt)).toBe(false);
    expect(connectionConfigured({}, hook)).toBe(true);
  });

  it('changedBusinessKeys is the mirror image: the declared business settings a submission would CHANGE (what the connection-only platform administrator may not do); mergeConnectionConfig keeps the stored business settings', () => {
    expect(changedBusinessKeys({ overlapMinutes: 45, baseUrl: 'a' }, { overlapMinutes: 45, baseUrl: 'b' }, rest)).toEqual([]); // a connection key is not a business key
    expect(changedBusinessKeys({ overlapMinutes: 45 }, { overlapMinutes: 1 }, rest)).toEqual(['overlapMinutes']);
    expect(changedBusinessKeys({}, { overlapMinutes: null, pagination: {} }, rest)).toEqual([]); // blank over blank is not a change
    expect(mergeConnectionConfig({ baseUrl: 'a', overlapMinutes: 45 }, { baseUrl: 'b', overlapMinutes: 1 }, rest)).toEqual({ baseUrl: 'b', overlapMinutes: 45 });
  });

  it('allowlistDiffers compares host and port only, in any order', () => {
    expect(allowlistDiffers([{ host: 'A.example', port: 1, approvedBy: 3, approvedAt: 'x' }], [{ host: 'a.example', port: 1 }])).toBe(false);
    expect(allowlistDiffers(null, [])).toBe(false);
    expect(allowlistDiffers(null, [{ host: 'a' }])).toBe(true);
  });
});
