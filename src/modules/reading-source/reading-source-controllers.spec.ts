import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { isAdministrationActionCode, isSystemScopeRolePermittedActionCode } from '../iam/administration-permissions';
import { BUSINESS_ACCESS, FULL_ACCESS, PLATFORM_ACCESS } from './reading-source-connection';
import { ReadingIngestController } from './reading-ingest.controller';
import { ReadingOperationsController } from './reading-operations.controller';
import { ReadingSourceController, rawDownloadName } from './reading-source.controller';
import { toBusinessSourceSummary } from './reading-operations.mapper';
import { SourceHealth } from '../reading-ingestion/reading-source.constants';

type Ctor = { prototype: object };
const routes = (controller: Ctor) => Object.getOwnPropertyNames(controller.prototype).filter((n) => n !== 'constructor');
const handler = (controller: Ctor, name: string) => (controller.prototype as Record<string, object>)[name];
const permissionOf = (controller: Ctor, name: string) => Reflect.getMetadata(PERMISSION_KEY, handler(controller, name)) as string[] | undefined;

describe('Reading sources controller (no role gate: every route names the action it needs, and the connection is a platform permission)', () => {
  it('has no role gate of its own — access follows the permission alone, so the business administrator reaches the business routes', () => {
    expect(Reflect.getMetadata(ROLES_KEY, ReadingSourceController)).toBeUndefined();
    for (const name of routes(ReadingSourceController)) expect(Reflect.getMetadata(ROLES_KEY, handler(ReadingSourceController, name))).toBeUndefined();
  });

  it('every route requires a reading-source action — exactly one, except the four routes the platform administrator also reaches, which accept the business action OR the connection action', () => {
    const allowed: string[] = [
      ACTION_CODES.READING_SOURCE_VIEW,
      ACTION_CODES.READING_SOURCE_MANAGE,
      ACTION_CODES.READING_SOURCE_TRIGGER,
      ACTION_CODES.READING_SOURCE_TEST,
      ACTION_CODES.READING_SOURCE_RAW_VIEW,
      ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE,
    ];
    // The platform administrator reads a source (adapters, list, one) and completes its CONNECTION (update): any-of the business action and the connection action.
    const eitherSide: Record<string, string[]> = {
      adapters: [ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE],
      list: [ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE],
      findOne: [ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE],
      update: [ACTION_CODES.READING_SOURCE_MANAGE, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE],
    };
    for (const name of routes(ReadingSourceController).filter((n) => n !== 'accessOf')) {
      const codes = permissionOf(ReadingSourceController, name);
      if (eitherSide[name]) {
        expect({ [name]: codes }).toEqual({ [name]: eitherSide[name] });
      } else {
        expect({ [name]: codes?.length }).toEqual({ [name]: 1 });
      }
      for (const code of codes ?? []) expect(allowed).toContain(code);
    }
  });

  it('the dangerous routes need the dangerous actions: connection tests, raw payloads and secrets are not covered by VIEW or MANAGE', () => {
    const need = (name: string) => permissionOf(ReadingSourceController, name)?.[0];
    expect(need('testDraft')).toBe(ACTION_CODES.READING_SOURCE_TEST);
    expect(need('testConnection')).toBe(ACTION_CODES.READING_SOURCE_TEST);
    expect(need('run')).toBe(ACTION_CODES.READING_SOURCE_TRIGGER);
    expect(need('downloadRaw')).toBe(ACTION_CODES.READING_SOURCE_RAW_VIEW);
    expect(need('webhookSecret')).toBe(ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE);
    for (const name of ['create', 'update', 'remove', 'enable', 'disable', 'pause', 'resume', 'purgeRaw', 'addAlias', 'removeAlias', 'preview', 'previewUpload', 'previewForSource']) expect(need(name)).toBe(ACTION_CODES.READING_SOURCE_MANAGE);
    for (const name of ['adapters', 'health', 'list', 'findOne', 'runs', 'batches', 'batch', 'expected', 'aliases']) expect(need(name)).toBe(ACTION_CODES.READING_SOURCE_VIEW);
  });

  it('the business administrator reaches every route except the connection tests and the webhook secret — nothing platform-only is delegable, nothing business-only (raw payloads, the meter import included) is locked away', () => {
    const platformOnly = new Set(['testDraft', 'testConnection', 'webhookSecret']);
    for (const name of routes(ReadingSourceController).filter((n) => n !== 'accessOf')) {
      const codes = permissionOf(ReadingSourceController, name) ?? [];
      const reachableByBusiness = codes.some((code) => !isAdministrationActionCode(code));
      expect({ [name]: reachableByBusiness }).toEqual({ [name]: !platformOnly.has(name) });
    }
    expect(isAdministrationActionCode(ACTION_CODES.READING_SOURCE_RAW_VIEW)).toBe(false);
  });

  it('a PLATFORM-ONLY administrator (SYSTEM_ADMIN, any other platform role) reaches a source only to read it (adapters, list, one) and to complete its CONNECTION (update, connection tests, webhook secret) — never a run, a batch, a raw payload or a business setting', () => {
    const platformRoutes = new Set(['adapters', 'list', 'findOne', 'update', 'testDraft', 'testConnection', 'webhookSecret']);
    for (const name of routes(ReadingSourceController).filter((n) => n !== 'accessOf')) {
      const codes = permissionOf(ReadingSourceController, name) ?? [];
      // the platform ∪ common permissions — NOT the SUPER_ADMIN's wider set (the cross-scope owner also holds the business codes)
      const reachableByPlatform = codes.some((code) => isSystemScopeRolePermittedActionCode(code));
      expect({ [name]: reachableByPlatform }).toEqual({ [name]: platformRoutes.has(name) });
    }
  });

  describe('the caller\'s access to the connection is worked out from the LIVE permission set, once per request', () => {
    // `held` are the reading-source actions the principal holds right now (what the live role set resolves to): the lookup answers per code.
    const build = (held: string[]) => {
      const sources = { list: jest.fn().mockResolvedValue([]), findOne: jest.fn().mockResolvedValue({}), create: jest.fn().mockResolvedValue({}), update: jest.fn().mockResolvedValue({}), generateWebhookSecret: jest.fn().mockResolvedValue({}) };
      const monitor = { overview: jest.fn().mockResolvedValue([]) };
      const rolePermissions = { rolesHaveAction: jest.fn(async (_roleIds: number[], code: string) => held.includes(code)) };
      const controller = new ReadingSourceController(sources as never, monitor as never, rolePermissions as never);
      return { controller, sources, monitor, rolePermissions };
    };
    const user = { sub: 9, roleId: 4, roleIds: [4, 6] } as never;
    const PLATFORM_ADMIN_HOLDS = [ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE, ACTION_CODES.READING_SOURCE_TEST];
    const BUSINESS_ADMIN_HOLDS = [ACTION_CODES.READING_SOURCE_VIEW, ACTION_CODES.READING_SOURCE_MANAGE, ACTION_CODES.READING_SOURCE_TRIGGER, ACTION_CODES.READING_SOURCE_RAW_VIEW];

    it('asks for READING_SOURCE_CONNECTION_MANAGE across ALL the user\'s live roles, plus the user\'s own inline policies', async () => {
      const { controller, rolePermissions } = build(PLATFORM_ADMIN_HOLDS);
      await controller.list(user);
      expect(rolePermissions.rolesHaveAction).toHaveBeenCalledWith([4, 6], ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE, 9);
    });

    it('a holder of the connection permission gets platform access on every route that returns or changes a source', async () => {
      const { controller, sources, monitor } = build(PLATFORM_ADMIN_HOLDS);
      await controller.list(user);
      await controller.findOne(3, user);
      await controller.health(user);
      await controller.create({} as never, user);
      await controller.update(3, {} as never, user);
      await controller.webhookSecret(3, user);
      expect(sources.list).toHaveBeenCalledWith(PLATFORM_ACCESS);
      expect(sources.findOne).toHaveBeenCalledWith(3, PLATFORM_ACCESS);
      expect(monitor.overview).toHaveBeenCalledWith(PLATFORM_ACCESS);
      expect(sources.create).toHaveBeenCalledWith({}, 9, PLATFORM_ACCESS);
      expect(sources.update).toHaveBeenCalledWith(3, {}, 9, PLATFORM_ACCESS);
      expect(sources.generateWebhookSecret).toHaveBeenCalledWith(3, 9, PLATFORM_ACCESS);
    });

    it('anyone else — the business administrator included — gets business access', async () => {
      const { controller, sources, monitor } = build(BUSINESS_ADMIN_HOLDS);
      await controller.list(user);
      await controller.health(user);
      await controller.update(3, {} as never, user);
      expect(sources.list).toHaveBeenCalledWith(BUSINESS_ACCESS);
      expect(monitor.overview).toHaveBeenCalledWith(BUSINESS_ACCESS);
      expect(sources.update).toHaveBeenCalledWith(3, {}, 9, BUSINESS_ACCESS);
    });

    it('a caller that holds NO reading-source permission at all is business access too — the guard refuses its routes before this is ever asked', async () => {
      const { controller, sources } = build([]);
      await controller.list(user);
      expect(sources.list).toHaveBeenCalledWith(BUSINESS_ACCESS);
    });

    it('a holder of the connection permission who ALSO holds READING_SOURCE_MANAGE has full access (the platform administrator does not: it completes a connection and nothing else)', async () => {
      const { controller, sources, rolePermissions } = build([ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE, ACTION_CODES.READING_SOURCE_MANAGE]);
      await controller.list(user);
      expect(sources.list).toHaveBeenCalledWith(FULL_ACCESS);
      expect(rolePermissions.rolesHaveAction).toHaveBeenCalledWith([4, 6], ACTION_CODES.READING_SOURCE_MANAGE, 9);
    });

    it('no principal, or a principal with no live role, never gets platform access (and the permission lookup is not even made)', async () => {
      const { controller, sources, rolePermissions } = build(PLATFORM_ADMIN_HOLDS);
      await controller.list(undefined);
      await controller.list({ sub: 9, roleId: 4, roleIds: [] } as never);
      expect(sources.list).toHaveBeenNthCalledWith(1, BUSINESS_ACCESS);
      expect(sources.list).toHaveBeenNthCalledWith(2, BUSINESS_ACCESS);
      expect(rolePermissions.rolesHaveAction).not.toHaveBeenCalled();
    });
  });
});

describe('the public webhook controller', () => {
  it('is public (a delivery has no staff session) and has no role or permission gate of its own — the HMAC signature is the authentication', () => {
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, ReadingIngestController)).toBe(true);
    expect(Reflect.getMetadata(ROLES_KEY, ReadingIngestController)).toBeUndefined();
    expect(permissionOf(ReadingIngestController, 'ingest')).toBeUndefined();
  });
});

describe('the business "Meter Reading Operations" controller', () => {
  it('uses the SFTP monitor permission it grew out of, and deciding a conflict needs the same permission as correcting a reading', () => {
    expect(Reflect.getMetadata(ROLES_KEY, ReadingOperationsController)).toBeUndefined();
    for (const name of ['sources', 'batches', 'batch', 'expected', 'conflictCount', 'listConflicts']) expect(permissionOf(ReadingOperationsController, name)).toEqual([ACTION_CODES.SFTP_MONITOR_VIEW]);
    expect(permissionOf(ReadingOperationsController, 'resolveConflict')).toEqual([ACTION_CODES.METER_READING_APPROVE]);
  });

  it('never exposes any Integration Management action to business users', () => {
    for (const name of routes(ReadingOperationsController)) {
      const codes = permissionOf(ReadingOperationsController, name) ?? [];
      expect(codes.some((c) => c.startsWith('READING_SOURCE_'))).toBe(false);
    }
  });
});

describe('what a business user sees of a source', () => {
  const row = {
    id: 3, code: 'rest-1', name: 'REST', description: 'internal note', adapterKey: 'rest_pull', adapterLabel: 'REST API (pull)', mode: 'pull', isLegacy: false, enabled: true, paused: false, pausedReason: null,
    config: { baseUrl: 'http://10.0.0.5:8080/readings', password: 'p@ss' }, mapping: { fields: {} }, scheduleType: 'interval', scheduleValue: '60', timezone: 'Asia/Dubai', retryPolicy: null, breakerThreshold: 5,
    networkAllowlist: [{ host: '10.0.0.5' }], expectation: null, retentionDays: null, auth: { configured: true, fields: ['apiKey'] }, webhook: null,
    health: { status: SourceHealth.DEGRADED, lastAttemptAt: new Date(1), lastSuccessAt: new Date(2), lastFailureAt: new Date(3), lastError: 'connect ECONNREFUSED 10.0.0.5:8080', consecutiveFailures: 2, nextRunAt: new Date(4), lastMessageAt: null },
    createdAt: new Date(), updatedAt: new Date(),
    lastRun: { id: 1, status: 'failed', startedAt: new Date(5), finishedAt: new Date(6), batchesReceived: 1, readingsInserted: 0, errorSummary: 'ECONNREFUSED 10.0.0.5:8080' },
    last24h: { batches: 4, failed: 1, readingsInserted: 90 }, openConflicts: 2,
  };

  it('is a summary of how the source is doing — no address, credential, mapping, allow-list or technical error text', () => {
    const summary = toBusinessSourceSummary(row as never);
    const text = JSON.stringify(summary);
    for (const secret of ['10.0.0.5', 'p@ss', 'ECONNREFUSED', 'baseUrl', 'apiKey', 'internal note', 'fields']) expect(text).not.toContain(secret);
    expect(summary).toMatchObject({ id: 3, code: 'rest-1', name: 'REST', type: 'REST API (pull)', health: 'degraded', consecutiveFailures: 2, openConflicts: 2, last24h: { batches: 4, failed: 1, readingsInserted: 90 }, lastRun: { status: 'failed', batchesReceived: 1 } });
  });
});

describe('rawDownloadName (a raw payload is untrusted bytes: the name it is saved under is safe whatever the sender called it)', () => {
  const name = (over: Record<string, unknown>) => rawDownloadName({ id: 7, fileName: null, batchKey: 'evt-1', contentType: 'application/json', ...over } as never);
  it('keeps letters, digits, dot, dash and underscore only', () => {
    expect(name({ fileName: 'DTU_A-1_20261110.csv' })).toBe('DTU_A-1_20261110.csv');
    const traversal = name({ fileName: '../../etc/passwd' });
    expect(traversal).toMatch(/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/); // no separator, no leading dot, nothing a browser or a file system treats specially
    expect(traversal).not.toContain('/');
    expect(name({ fileName: 'a b"c\r\nd.csv' })).toBe('a_b_c_d.csv');
    expect(name({ fileName: '.hidden' })).toBe('hidden.json');
  });
  it('falls back to the batch key, then the batch id, and picks an extension from the content type', () => {
    expect(name({})).toBe('evt-1.json');
    expect(name({ batchKey: 'push 2026-11-19T10:00:00.000Z', contentType: 'text/csv' })).toBe('push_2026-11-19T10_00_00.000Z.csv');
    expect(name({ fileName: null, batchKey: '', contentType: null })).toBe('batch-7.bin');
    expect(name({ fileName: 'x'.repeat(300), batchKey: 'k' }).length).toBeLessThanOrEqual(130);
  });
});
