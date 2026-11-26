import { BadRequestException, ExecutionContext, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../common/decorators/permission.decorator';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { isAdministrationActionCode } from '../modules/iam/administration-permissions';
import { AuditLogController } from './audit-log.controller';
import { AUDIT_FILTER_OPTIONS_TTL_MS, AuditLogQueryService, MAX_AUDIT_EXPORT_ROWS, MAX_RECENT_AUDIT_ENTRIES } from './audit-log-query.service';
import { AUDIT_REDACTED_VALUE, humanizeAuditToken, parseAuditValue, toCsv } from './audit-log.util';
import { AUDIT_SCOPE, auditScopeCondition } from './audit-scope';
import { SECURITY_EVENT } from './audit.constants';
import { BusinessAuditLogController } from './business-audit-log.controller';
import type { SecurityEventService } from './security-event.service';
import { AuditLogQueryDto } from './dto/audit-log-query.dto';

describe('audit-log.util', () => {
  describe('humanizeAuditToken', () => {
    it.each([
      ['BillRun', 'Bill Run'],
      ['MeterReading', 'Meter Reading'],
      ['billing_cycles', 'Billing Cycles'],
      ['BILLING_MANAGEMENT', 'Billing Management'],
      ['registration-requests', 'Registration Requests'],
      ['ADMIN_RESET_PASSWORD', 'Admin Reset Password'],
      ['CREATE', 'Create'],
    ])('%s -> %s', (raw, label) => {
      expect(humanizeAuditToken(raw)).toBe(label);
    });
  });

  describe('parseAuditValue', () => {
    it('is null for a missing value', () => {
      expect(parseAuditValue(null)).toBeNull();
      expect(parseAuditValue(undefined)).toBeNull();
    });

    it('parses the JSON a writer stored', () => {
      expect(parseAuditValue('{"name":"Role A","active":true}')).toEqual({ name: 'Role A', active: true });
    });

    it('returns text that is not JSON as it is', () => {
      expect(parseAuditValue('plain note')).toBe('plain note');
    });

    it('masks secret-looking STRING values at any depth, in arrays too, and nothing else', () => {
      const stored = JSON.stringify({
        email: 'a@b.c',
        passwordHash: '$2b$10$abc',
        mustChangePassword: true,
        nested: { refreshToken: 'tok', list: [{ apiKey: 'k1', label: 'ok' }] },
        otp: '123456',
        emptySecret: '',
      });

      expect(parseAuditValue(stored)).toEqual({
        email: 'a@b.c',
        passwordHash: AUDIT_REDACTED_VALUE,
        mustChangePassword: true, // a boolean fact, not a secret
        nested: { refreshToken: AUDIT_REDACTED_VALUE, list: [{ apiKey: AUDIT_REDACTED_VALUE, label: 'ok' }] },
        otp: AUDIT_REDACTED_VALUE,
        emptySecret: '',
      });
    });
  });

  describe('toCsv', () => {
    const columns: { header: string; value: (row: { id: number; note: string | null }) => string | number | null }[] = [
      { header: 'id', value: (row) => row.id },
      { header: 'note', value: (row) => row.note },
    ];

    it('renders a header row and one row per entry, CRLF-terminated', () => {
      expect(toCsv(columns, [{ id: 1, note: 'ok' }, { id: 2, note: null }])).toBe('id,note\r\n1,ok\r\n2,\r\n');
    });

    it('quotes a field containing a comma, a quote or a newline, doubling any internal quote', () => {
      expect(toCsv(columns, [{ id: 1, note: 'a, b' }])).toBe('id,note\r\n1,"a, b"\r\n');
      expect(toCsv(columns, [{ id: 1, note: 'say "hi"' }])).toBe('id,note\r\n1,"say ""hi"""\r\n');
      expect(toCsv(columns, [{ id: 1, note: 'line1\nline2' }])).toBe('id,note\r\n1,"line1\nline2"\r\n');
    });

    it('renders just the header for no rows', () => {
      expect(toCsv(columns, [])).toBe('id,note\r\n');
    });
  });
});

/** A chainable stand-in for TypeORM's SelectQueryBuilder that records what the service asked of it. */
function fakeQueryBuilder(result: { rows?: unknown[]; row?: unknown; count?: number; distinct?: Record<string, { value: string }[]> }) {
  const calls: { andWhere: [string, Record<string, unknown>?][]; where: [string, Record<string, unknown>?][]; orderBy: unknown[][]; select: unknown[][]; offset?: number; limit?: number } = {
    andWhere: [],
    where: [],
    orderBy: [],
    select: [],
  };
  let selected = '';
  const qb: Record<string, unknown> = {
    calls,
    withDeleted: () => qb,
    leftJoin: () => qb,
    select: (expr: string, alias?: string) => {
      selected = expr;
      calls.select.push([expr, alias]);
      return qb;
    },
    addSelect: (expr: string, alias?: string) => {
      calls.select.push([expr, alias]);
      return qb;
    },
    where: (sql: string, params?: Record<string, unknown>) => {
      calls.where.push([sql, params]);
      return qb;
    },
    andWhere: (sql: string, params?: Record<string, unknown>) => {
      calls.andWhere.push([sql, params]);
      return qb;
    },
    orderBy: (...args: unknown[]) => {
      calls.orderBy.push(args);
      return qb;
    },
    addOrderBy: (...args: unknown[]) => {
      calls.orderBy.push(args);
      return qb;
    },
    offset: (n: number) => {
      calls.offset = n;
      return qb;
    },
    limit: (n: number) => {
      calls.limit = n;
      return qb;
    },
    clone: () => qb,
    getCount: async () => result.count ?? 0,
    getRawOne: async () => result.row,
    getRawMany: async () => {
      if (selected.startsWith('DISTINCT')) return result.distinct?.[selected.replace('DISTINCT audit.', '')] ?? [];
      return result.rows ?? [];
    },
  };
  return qb as typeof qb & { calls: typeof calls };
}

const row = (overrides: Record<string, unknown> = {}) => ({
  id: 5,
  createdAt: new Date('2026-11-10T04:30:00.000Z'),
  moduleName: 'billing_cycles',
  action: 'UPDATE',
  entityId: 12,
  performedBy: 7,
  actorFirstName: 'Asha',
  actorLastName: 'Nair',
  actorEmail: 'asha@ccb.local',
  hasDetails: 1,
  ...overrides,
});

const query = (overrides: Partial<AuditLogQueryDto> = {}): AuditLogQueryDto => Object.assign(new AuditLogQueryDto(), overrides);

describe('AuditLogQueryService', () => {
  let builders: ReturnType<typeof fakeQueryBuilder>[];
  let result: Parameters<typeof fakeQueryBuilder>[0];
  let service: AuditLogQueryService;

  // Every read names the trail it reads. Most of these tests are about the mechanics shared by both trails, so they use the platform's; the
  // "every read is limited to ONE trail" block below pins what the scope itself does.
  const PLATFORM = AUDIT_SCOPE.PLATFORM;

  beforeEach(() => {
    builders = [];
    result = {
      rows: [row()],
      count: 41,
      distinct: { moduleName: [{ value: 'billing_cycles' }, { value: 'BillRun' }], action: [{ value: 'UPDATE' }, { value: 'ADMIN_RESET_PASSWORD' }] },
    };
    const repo = {
      createQueryBuilder: jest.fn(() => {
        const qb = fakeQueryBuilder(result);
        builders.push(qb);
        return qb;
      }),
    };
    service = new AuditLogQueryService(repo as never);
  });

  afterEach(() => jest.restoreAllMocks());

  /** The builder that produced the page of rows (the first one created; the others are the filter-option queries). */
  const pageBuilder = () => builders[0];

  describe('list', () => {
    it('returns the newest entries first by default, with a stable id tie-break, and the pagination block', async () => {
      const response = await service.list(query({ page: 3, limit: 10 }), PLATFORM);

      expect(pageBuilder().calls.orderBy).toEqual([
        ['audit.createdAt', 'DESC'],
        ['audit.id', 'DESC'],
      ]);
      expect(pageBuilder().calls.offset).toBe(20);
      expect(pageBuilder().calls.limit).toBe(10);
      expect(response.pagination).toEqual({ page: 3, limit: 10, total: 41, totalPages: 5 });
    });

    it('maps a row: ISO timestamp, readable labels, the actor, and whether there is anything to open', async () => {
      const { items } = await service.list(query(), PLATFORM);

      expect(items).toEqual([
        {
          id: 5,
          createdAt: '2026-11-10T04:30:00.000Z',
          moduleName: 'billing_cycles',
          moduleLabel: 'Billing Cycles',
          action: 'UPDATE',
          actionLabel: 'Update',
          entityId: 12,
          performedBy: { id: 7, name: 'Asha Nair', email: 'asha@ccb.local' },
          // null: the fixture row doesn't set it, same as every real row written before this Phase 1
          // column existed (see audit.service.spec.ts for the cases where it IS populated).
          actorType: null,
          hasDetails: true,
        },
      ]);
    });

    it('shows no actor for a system entry, the email when the account has no name, and a null name for a vanished account', async () => {
      result.rows = [
        row({ id: 1, performedBy: null, actorFirstName: null, actorLastName: null, actorEmail: null, entityId: null, hasDetails: 0 }),
        row({ id: 2, actorFirstName: null, actorLastName: null }),
        row({ id: 3, actorFirstName: null, actorLastName: null, actorEmail: null }),
      ];

      const { items } = await service.list(query(), PLATFORM);

      expect(items[0]).toMatchObject({ performedBy: null, entityId: null, hasDetails: false });
      expect(items[1].performedBy).toEqual({ id: 7, name: 'asha@ccb.local', email: 'asha@ccb.local' });
      expect(items[2].performedBy).toEqual({ id: 7, name: null, email: null });
    });

    it('applies each exact-match filter as a bound parameter', async () => {
      await service.list(query({ moduleName: 'roles', action: 'DELETE', performedBy: 7, entityId: 99 }), PLATFORM);

      expect(pageBuilder().calls.andWhere).toEqual([
        ['audit.moduleName = :moduleName', { moduleName: 'roles' }],
        ['audit.action = :action', { action: 'DELETE' }],
        ['audit.performedBy = :performedBy', { performedBy: 7 }],
        ['audit.entityId = :entityId', { entityId: 99 }],
      ]);
    });

    it('includes the whole "to" day: from = local midnight of the first day, to = local midnight AFTER the last day', async () => {
      await service.list(query({ dateFrom: '2026-11-01', dateTo: '2026-11-10' }), PLATFORM);

      const params = Object.assign({}, ...pageBuilder().calls.andWhere.map(([, p]) => p));
      expect(params.dateFrom).toEqual(new Date(2026, 10, 1));
      expect(params.dateToExclusive).toEqual(new Date(2026, 10, 11));
    });

    it('rolls "to" over a month end correctly', async () => {
      await service.list(query({ dateTo: '2026-12-31' }), PLATFORM);

      const params = Object.assign({}, ...pageBuilder().calls.andWhere.map(([, p]) => p));
      expect(params.dateToExclusive).toEqual(new Date(2027, 0, 1));
    });

    it('rejects a date that does not exist on the calendar, and a reversed range', async () => {
      await expect(service.list(query({ dateFrom: '2026-02-31' }), PLATFORM)).rejects.toThrow(BadRequestException);
      await expect(service.list(query({ dateTo: '2026-13-01' }), PLATFORM)).rejects.toThrow(BadRequestException);
      await expect(service.list(query({ dateFrom: '2026-11-10', dateTo: '2026-11-01' }), PLATFORM)).rejects.toThrow(/must not be after/);
    });

    it('requires EVERY searched word to match somewhere, with LIKE wildcards in the text escaped', async () => {
      await service.list(query({ search: 'asha 100%' }), PLATFORM);

      const searches = pageBuilder().calls.andWhere;
      expect(searches).toHaveLength(2);
      expect(searches[0][0]).toContain('audit.action LIKE :auditSearch0');
      expect(searches[0][0]).toContain('actor.email LIKE :auditSearch0');
      expect(searches[0][1]).toEqual({ auditSearch0: '%asha%' });
      expect(searches[1][1]).toEqual({ auditSearch1: '%100\\%%' });
    });

    it('ignores a blank search but refuses an over-long one', async () => {
      await service.list(query({ search: '   ' }), PLATFORM);
      expect(pageBuilder().calls.andWhere).toHaveLength(0);

      await expect(service.list(query({ search: 'x'.repeat(101) }), PLATFORM)).rejects.toThrow(/too long/);
    });

    it('sorts by only the allowed columns, ascending when asked', async () => {
      await service.list(query({ sortBy: 'moduleName', sortOrder: 'ASC' }), PLATFORM);

      expect(pageBuilder().calls.orderBy[0]).toEqual(['audit.moduleName', 'ASC']);
    });

    it('lists every module and action present in the trail with readable labels, and reuses them for a minute', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);

      const first = await service.list(query(), PLATFORM);
      expect(first.meta).toEqual({
        modules: [
          { value: 'billing_cycles', label: 'Billing Cycles' },
          { value: 'BillRun', label: 'Bill Run' },
        ],
        actions: [
          { value: 'UPDATE', label: 'Update' },
          { value: 'ADMIN_RESET_PASSWORD', label: 'Admin Reset Password' },
        ],
      });
      const created = builders.length;

      now.mockReturnValue(1_000_000 + AUDIT_FILTER_OPTIONS_TTL_MS - 1);
      await service.list(query(), PLATFORM);
      expect(builders.length).toBe(created + 1); // only the page query — options came from the cache

      now.mockReturnValue(1_000_000 + AUDIT_FILTER_OPTIONS_TTL_MS + 1);
      await service.list(query(), PLATFORM);
      expect(builders.length).toBe(created + 1 + 3); // page + two fresh DISTINCT queries
    });
  });

  describe('recent', () => {
    it('returns the newest entries and never more than the cap', async () => {
      await service.recent(10_000, PLATFORM);

      expect(pageBuilder().calls.limit).toBe(MAX_RECENT_AUDIT_ENTRIES);
      expect(pageBuilder().calls.orderBy[0]).toEqual(['audit.createdAt', 'DESC']);
    });

    it('asks for at least one', async () => {
      await service.recent(0, PLATFORM);
      expect(pageBuilder().calls.limit).toBe(1);
    });
  });

  describe('findOne', () => {
    it('returns the entry with its old and new values parsed and secret-looking values masked', async () => {
      result.row = row({ oldValue: '{"active":true}', newValue: '{"active":false,"passwordHash":"x"}' });

      const detail = await service.findOne(5, PLATFORM);

      // The trail scope is the query's first (and only) WHERE; the id is an AND on top of it, so it can never widen the scope.
      const scope = auditScopeCondition(PLATFORM);
      expect(pageBuilder().calls.where).toEqual([[scope.sql, scope.params]]);
      expect(pageBuilder().calls.andWhere).toEqual([['audit.id = :id', { id: 5 }]]);
      expect(detail.oldValue).toEqual({ active: true });
      expect(detail.newValue).toEqual({ active: false, passwordHash: AUDIT_REDACTED_VALUE });
      expect(detail.moduleLabel).toBe('Billing Cycles');
    });

    it('is a 404 for an entry that does not exist', async () => {
      result.row = undefined;

      await expect(service.findOne(404, PLATFORM)).rejects.toThrow(NotFoundException);
    });

    it('is a 404 for an entry that belongs to the OTHER trail — the lookup is scoped, so it finds no row, exactly as if the entry did not exist', async () => {
      result.row = undefined; // what the database returns when the id exists but the scope condition excludes it

      await expect(service.findOne(5, AUDIT_SCOPE.BUSINESS)).rejects.toThrow(NotFoundException);

      const scope = auditScopeCondition(AUDIT_SCOPE.BUSINESS);
      expect(pageBuilder().calls.where).toEqual([[scope.sql, scope.params]]);
      expect(pageBuilder().calls.andWhere).toEqual([['audit.id = :id', { id: 5 }]]);
    });
  });

  describe('exportRows', () => {
    it('reuses the same filters as list(), sorted the same way, with no pagination and the export cap as the row limit', async () => {
      await service.exportRows(query({ moduleName: 'roles' }), PLATFORM);

      expect(pageBuilder().calls.andWhere).toEqual([['audit.moduleName = :moduleName', { moduleName: 'roles' }]]);
      expect(pageBuilder().calls.orderBy).toEqual([
        ['audit.createdAt', 'DESC'],
        ['audit.id', 'DESC'],
      ]);
      expect(pageBuilder().calls.offset).toBeUndefined();
      expect(pageBuilder().calls.limit).toBe(MAX_AUDIT_EXPORT_ROWS);
    });

    it('is limited to the trail asked for, like every other read', async () => {
      await service.exportRows(query(), PLATFORM);

      const scope = auditScopeCondition(PLATFORM);
      expect(pageBuilder().calls.where).toEqual([[scope.sql, scope.params]]);
    });

    it('carries ipAddress/userAgent alongside the ordinary list columns', async () => {
      result.rows = [row({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' })];

      const { rows } = await service.exportRows(query(), PLATFORM);

      expect(rows[0]).toMatchObject({ id: 5, moduleName: 'billing_cycles', ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' });
    });

    it('is null for ip/user-agent on an entry recorded outside any request (no active RequestContextService store)', async () => {
      result.rows = [row({ ipAddress: null, userAgent: null })];

      const { rows } = await service.exportRows(query(), PLATFORM);

      expect(rows[0].ipAddress).toBeNull();
      expect(rows[0].userAgent).toBeNull();
    });

    it('reports truncated once matching rows exceed the cap', async () => {
      result.count = MAX_AUDIT_EXPORT_ROWS + 1;

      const { total, truncated } = await service.exportRows(query(), PLATFORM);

      expect(total).toBe(MAX_AUDIT_EXPORT_ROWS + 1);
      expect(truncated).toBe(true);
    });

    it('is not truncated exactly at the cap', async () => {
      result.count = MAX_AUDIT_EXPORT_ROWS;

      expect((await service.exportRows(query(), PLATFORM)).truncated).toBe(false);
    });
  });

  // ONE table, TWO read-side trails (audit-scope.ts): the platform's (SUPER_ADMIN) and the business's (Business Activity Audit). The scope is part of the base query, so nothing
  // a caller adds — a filter, a search, an id, a dropdown, an export — can reach a row of the other trail.
  describe('every read is limited to ONE trail', () => {
    it.each([AUDIT_SCOPE.PLATFORM, AUDIT_SCOPE.BUSINESS] as const)(
      'list(%s): the scope is the first WHERE with its own bound parameters; every filter is an AND on top; the two filter-option queries carry the same scope',
      async (scope) => {
        await service.list(query({ moduleName: 'roles', search: 'asha' }), scope);

        const condition = auditScopeCondition(scope);
        expect(pageBuilder().calls.where).toEqual([[condition.sql, condition.params]]);
        expect(pageBuilder().calls.andWhere.length).toBeGreaterThan(0);
        // builders[1] and builders[2] are the DISTINCT module / action option queries
        expect(builders[1].calls.where).toEqual([[condition.sql, condition.params]]);
        expect(builders[2].calls.where).toEqual([[condition.sql, condition.params]]);
      },
    );

    it.each([AUDIT_SCOPE.PLATFORM, AUDIT_SCOPE.BUSINESS] as const)('recent(%s) and exportRows(%s) are scoped the same way', async (scope) => {
      await service.recent(5, scope);
      await service.exportRows(query(), scope);

      const condition = auditScopeCondition(scope);
      expect(builders[0].calls.where).toEqual([[condition.sql, condition.params]]);
      expect(builders[1].calls.where).toEqual([[condition.sql, condition.params]]);
    });

    it('the two scopes are different conditions: the platform trail lists the platform modules, the business trail the business ones', () => {
      const platform = auditScopeCondition(AUDIT_SCOPE.PLATFORM);
      const business = auditScopeCondition(AUDIT_SCOPE.BUSINESS);

      expect(platform.params.auditOwnModules).toContain('security');
      expect(platform.params.auditOwnModules).not.toContain('customers');
      expect(business.params.auditOwnModules).toContain('customers');
      expect(business.params.auditOwnModules).not.toContain('security');
    });

    it('the module / action dropdown options are cached PER trail: one trail\'s options are never served to the other', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(2_000_000);

      await service.list(query(), AUDIT_SCOPE.PLATFORM);
      const afterPlatform = builders.length;

      await service.list(query(), AUDIT_SCOPE.PLATFORM);
      expect(builders.length).toBe(afterPlatform + 1); // platform options came from the cache

      await service.list(query(), AUDIT_SCOPE.BUSINESS);
      expect(builders.length).toBe(afterPlatform + 1 + 3); // the business trail asked for its own options (page + two DISTINCT queries)

      await service.list(query(), AUDIT_SCOPE.BUSINESS);
      expect(builders.length).toBe(afterPlatform + 1 + 3 + 1); // ...and now caches them too
      now.mockRestore();
    });
  });
});

// The PLATFORM trail is guarded by PLATFORM permissions (docs/PLATFORM_RBAC.md): PLATFORM_AUDIT_VIEW reads it, PLATFORM_AUDIT_EXPORT exports it. A platform permission can be held only by a platform
// role — SUPER_ADMIN, or another platform role a platform administrator creates (a Platform Auditor) — so the business administrator and every business role are refused, whatever they were delegated.
describe('AuditLogController access', () => {
  const PLATFORM_AUDITOR_ROLE = 41;
  const PLATFORM_EXPORTER_ROLE = 42;
  const reflector = new Reflector();
  const rolesGuard = new RolesGuard(reflector);
  // What the permission guard asks the resolver: role 41 may read the platform trail, role 42 may read and export it; nobody else holds either code.
  const rolesHaveAnyAction = jest.fn((roleIds: number[], codes: string[]) =>
    Promise.resolve(
      (roleIds.includes(PLATFORM_AUDITOR_ROLE) && codes.includes(ACTION_CODES.PLATFORM_AUDIT_VIEW)) ||
        (roleIds.includes(PLATFORM_EXPORTER_ROLE) && (codes.includes(ACTION_CODES.PLATFORM_AUDIT_VIEW) || codes.includes(ACTION_CODES.PLATFORM_AUDIT_EXPORT))),
    ),
  );
  const permissionGuard = new PermissionGuard(reflector, { rolesHaveAnyAction } as never);
  const contextFor = (handler: 'findAll' | 'findOne' | 'exportCsv', user: unknown) =>
    ({
      getHandler: () => AuditLogController.prototype[handler],
      getClass: () => AuditLogController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as unknown as ExecutionContext;
  const allowed = async (handler: 'findAll' | 'findOne' | 'exportCsv', user: unknown): Promise<boolean> =>
    rolesGuard.canActivate(contextFor(handler, user)) && (await permissionGuard.canActivate(contextFor(handler, user)));
  const staff = (roleName: string, roleId: number) => ({ type: 'staff', sub: 1, roleName, roleNames: [roleName], roleId, roleIds: [roleId] });

  beforeEach(() => rolesHaveAnyAction.mockClear());

  it('every route is a PLATFORM permission — read and detail PLATFORM_AUDIT_VIEW, export PLATFORM_AUDIT_EXPORT — and carries no @Roles rule', () => {
    expect(reflector.get(PERMISSION_KEY, AuditLogController.prototype.findAll)).toEqual([ACTION_CODES.PLATFORM_AUDIT_VIEW]);
    expect(reflector.get(PERMISSION_KEY, AuditLogController.prototype.findOne)).toEqual([ACTION_CODES.PLATFORM_AUDIT_VIEW]);
    expect(reflector.get(PERMISSION_KEY, AuditLogController.prototype.exportCsv)).toEqual([ACTION_CODES.PLATFORM_AUDIT_EXPORT]);
    for (const handler of ['findAll', 'findOne', 'exportCsv'] as const) {
      expect(reflector.get(ROLES_KEY, AuditLogController.prototype[handler])).toBeUndefined();
      expect(isAdministrationActionCode(reflector.get(PERMISSION_KEY, AuditLogController.prototype[handler])[0])).toBe(true);
    }
    expect(reflector.get(ROLES_KEY, AuditLogController)).toBeUndefined();
  });

  it.each(['findAll', 'findOne'] as const)('%s admits a platform session whose role grants PLATFORM_AUDIT_VIEW (a Platform Auditor, or SUPER_ADMIN through its system policy)', async (handler) => {
    expect(await allowed(handler, staff('Platform Auditor', PLATFORM_AUDITOR_ROLE))).toBe(true);
    expect(rolesHaveAnyAction).toHaveBeenCalledWith([PLATFORM_AUDITOR_ROLE], [ACTION_CODES.PLATFORM_AUDIT_VIEW], 1);
  });

  it('exportCsv needs PLATFORM_AUDIT_EXPORT: a platform auditor that may only read is refused, one that may export is admitted', async () => {
    expect(await allowed('exportCsv', staff('Platform Auditor', PLATFORM_AUDITOR_ROLE))).toBe(false);
    expect(await allowed('exportCsv', staff('Platform Exporter', PLATFORM_EXPORTER_ROLE))).toBe(true);
  });

  it.each(['findAll', 'findOne', 'exportCsv'] as const)('%s refuses any role without the code — the business administrator included —, a customer, and an anonymous request', async (handler) => {
    expect(await allowed(handler, staff('BUSINESS_ADMIN', 11))).toBe(false);
    expect(await allowed(handler, staff('AUDITOR', 12))).toBe(false);
    expect(await allowed(handler, { type: 'customer', sub: 1 })).toBe(false);
    expect(await allowed(handler, undefined)).toBe(false);
  });

  it('exposes no route that writes: only GET handlers exist (export downloads a file but never creates/edits/deletes a row)', () => {
    const handlers = Object.getOwnPropertyNames(AuditLogController.prototype).filter((name) => name !== 'constructor');
    expect(handlers.sort()).toEqual(['exportCsv', 'findAll', 'findOne']);
  });

  it('reads the PLATFORM trail only — list, detail and export all name the platform scope', async () => {
    const auditLogs = {
      list: jest.fn().mockResolvedValue({ items: [] }),
      findOne: jest.fn().mockResolvedValue({ id: 5 }),
      exportRows: jest.fn().mockResolvedValue({ rows: [], total: 0, truncated: false }),
    };
    const controller = new AuditLogController(auditLogs as unknown as AuditLogQueryService, { record: jest.fn() } as unknown as SecurityEventService);
    const dto = query({ moduleName: 'security' });

    await controller.findAll(dto);
    await controller.findOne(5);
    await controller.exportCsv(dto, { sub: 1 } as never, { set: jest.fn(), send: jest.fn() } as never);

    expect(auditLogs.list).toHaveBeenCalledWith(dto, AUDIT_SCOPE.PLATFORM);
    expect(auditLogs.findOne).toHaveBeenCalledWith(5, AUDIT_SCOPE.PLATFORM);
    expect(auditLogs.exportRows).toHaveBeenCalledWith(dto, AUDIT_SCOPE.PLATFORM);
  });
});

// Business Activity Audit: the BUSINESS trail, read by the business administrator (and the roles it delegates BUSINESS_AUDIT_VIEW to). A permission route — never a @Roles one — so the
// platform administrator, which holds no business permission, is refused; and it has no export.
describe('BusinessAuditLogController', () => {
  const BUSINESS_AUDIT_ROLE = 11;
  const reflector = new Reflector();
  const rolesGuard = new RolesGuard(reflector);
  // The role-permission lookup PermissionGuard makes: only role 11 grants BUSINESS_AUDIT_VIEW (what the platform administrator holds is pinned by administration-permissions.spec.ts).
  const rolesHaveAnyAction = jest.fn((roleIds: number[], codes: string[]) =>
    Promise.resolve(roleIds.includes(BUSINESS_AUDIT_ROLE) && codes.includes(ACTION_CODES.BUSINESS_AUDIT_VIEW)),
  );
  const permissionGuard = new PermissionGuard(reflector, { rolesHaveAnyAction } as never);

  const contextFor = (handler: 'findAll' | 'findOne', user: unknown) =>
    ({
      getHandler: () => BusinessAuditLogController.prototype[handler],
      getClass: () => BusinessAuditLogController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as unknown as ExecutionContext;
  const allowed = async (handler: 'findAll' | 'findOne', user: unknown): Promise<boolean> =>
    rolesGuard.canActivate(contextFor(handler, user)) && (await permissionGuard.canActivate(contextFor(handler, user)));
  const staff = (roleName: string, roleId: number) => ({ type: 'staff', sub: 1, roleName, roleNames: [roleName], roleId, roleIds: [roleId] });

  beforeEach(() => rolesHaveAnyAction.mockClear());

  it.each(['findAll', 'findOne'] as const)('%s is guarded by the BUSINESS_AUDIT_VIEW permission and carries no @Roles rule', (handler) => {
    const route = BusinessAuditLogController.prototype[handler];

    expect(reflector.get(PERMISSION_KEY, route)).toEqual([ACTION_CODES.BUSINESS_AUDIT_VIEW]);
    expect(reflector.get(ROLES_KEY, route)).toBeUndefined();
    expect(reflector.get(ROLES_KEY, BusinessAuditLogController)).toBeUndefined();
  });

  it.each(['findAll', 'findOne'] as const)('%s admits a session whose role grants BUSINESS_AUDIT_VIEW (the business administrator)', async (handler) => {
    expect(await allowed(handler, staff('BUSINESS_ADMIN', BUSINESS_AUDIT_ROLE))).toBe(true);
    expect(rolesHaveAnyAction).toHaveBeenCalledWith([BUSINESS_AUDIT_ROLE], [ACTION_CODES.BUSINESS_AUDIT_VIEW], 1);
  });

  it.each(['findAll', 'findOne'] as const)('%s refuses a staff role without the code, the platform administrator, a customer and an anonymous request', async (handler) => {
    expect(await allowed(handler, staff('FINANCE', 22))).toBe(false);
    expect(await allowed(handler, staff('SUPER_ADMIN', 33))).toBe(false); // SUPER_ADMIN holds no business permission
    expect(await allowed(handler, { type: 'customer', sub: 1 })).toBe(false);
    expect(await allowed(handler, undefined)).toBe(false);
  });

  it('exposes only the two read routes: no export (the CSV carries client addresses and stays the platform trail\'s) and no route that writes', () => {
    const handlers = Object.getOwnPropertyNames(BusinessAuditLogController.prototype).filter((name) => name !== 'constructor');
    expect(handlers.sort()).toEqual(['findAll', 'findOne']);
  });

  it('reads the BUSINESS trail only — list and detail both name the business scope', async () => {
    const auditLogs = { list: jest.fn().mockResolvedValue({ items: [] }), findOne: jest.fn().mockResolvedValue({ id: 5 }) };
    const controller = new BusinessAuditLogController(auditLogs as unknown as AuditLogQueryService);
    const dto = query({ moduleName: 'customers' });

    await controller.findAll(dto);
    await controller.findOne(5);

    expect(auditLogs.list).toHaveBeenCalledWith(dto, AUDIT_SCOPE.BUSINESS);
    expect(auditLogs.findOne).toHaveBeenCalledWith(5, AUDIT_SCOPE.BUSINESS);
  });
});

describe('AuditLogController.exportCsv', () => {
  function fakeRes() {
    return { set: jest.fn(), send: jest.fn() } as unknown as { set: jest.Mock; send: jest.Mock };
  }

  const exportedRow = {
    id: 5,
    createdAt: '2026-11-10T04:30:00.000Z',
    moduleName: 'billing_cycles',
    moduleLabel: 'Billing Cycles',
    action: 'UPDATE',
    actionLabel: 'Update',
    entityId: 12,
    performedBy: { id: 7, name: 'Asha Nair', email: 'asha@ccb.local' },
    hasDetails: true,
    ipAddress: '203.0.113.9',
    userAgent: 'Mozilla/5.0',
  };

  function build(exportResult: { rows: unknown[]; total: number; truncated: boolean }) {
    const auditLogs = { exportRows: jest.fn().mockResolvedValue(exportResult) };
    const securityEvents = { record: jest.fn().mockResolvedValue(undefined) };
    const controller = new AuditLogController(auditLogs as unknown as AuditLogQueryService, securityEvents as unknown as SecurityEventService);
    return { controller, auditLogs, securityEvents };
  }

  it('sends CSV with the download headers and reports truncation via a response header, never the response body shape', async () => {
    const { controller } = build({ rows: [exportedRow], total: 1, truncated: false });
    const res = fakeRes();

    await controller.exportCsv(Object.assign(new AuditLogQueryDto(), { moduleName: 'billing_cycles' }), { sub: 1 } as never, res as never);

    expect(res.set).toHaveBeenCalledWith(
      expect.objectContaining({ 'Content-Type': 'text/csv; charset=utf-8', 'X-Audit-Export-Truncated': 'false' }),
    );
    expect(res.set.mock.calls[0][0]['Content-Disposition']).toMatch(/^attachment; filename="audit-logs-export-\d{4}-\d{2}-\d{2}\.csv"$/);
    const csv = res.send.mock.calls[0][0] as string;
    expect(csv.split('\r\n')[0]).toBe('id,created_at,module,action,entity_id,performed_by_id,performed_by_name,performed_by_email,ip_address,user_agent');
    expect(csv).toContain('5,2026-11-10T04:30:00.000Z,billing_cycles,UPDATE,12,7,Asha Nair,asha@ccb.local,203.0.113.9,Mozilla/5.0');
  });

  it('exports the PLATFORM trail only', async () => {
    const { controller, auditLogs } = build({ rows: [exportedRow], total: 1, truncated: false });
    const dto = Object.assign(new AuditLogQueryDto(), { moduleName: 'billing_cycles' });

    await controller.exportCsv(dto, { sub: 1 } as never, fakeRes() as never);

    expect(auditLogs.exportRows).toHaveBeenCalledWith(dto, AUDIT_SCOPE.PLATFORM);
  });

  it('reports truncation via X-Audit-Export-Truncated when the export cap was hit', async () => {
    const { controller } = build({ rows: [exportedRow], total: MAX_AUDIT_EXPORT_ROWS + 1, truncated: true });
    const res = fakeRes();

    await controller.exportCsv(new AuditLogQueryDto(), { sub: 1 } as never, res as never);

    expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'X-Audit-Export-Truncated': 'true' }));
  });

  it('records AUDIT_EXPORTED with who exported it and the filters used — never the row count or the exported content', async () => {
    const { controller, securityEvents } = build({ rows: [exportedRow], total: 1, truncated: false });
    const query = Object.assign(new AuditLogQueryDto(), { moduleName: 'billing_cycles', dateFrom: '2026-11-01' });

    await controller.exportCsv(query, { sub: 42 } as never, fakeRes() as never);

    expect(securityEvents.record).toHaveBeenCalledTimes(1);
    const event = securityEvents.record.mock.calls[0][0];
    expect(event.action).toBe(SECURITY_EVENT.AUDIT_EXPORTED);
    expect(event.actorId).toBe(42);
    expect(event.details).toEqual({
      filters: {
        moduleName: 'billing_cycles',
        action: undefined,
        performedBy: undefined,
        entityId: undefined,
        dateFrom: '2026-11-01',
        dateTo: undefined,
        search: undefined,
      },
    });
    expect(event.details.filters).not.toHaveProperty('total');
    expect(event.details.filters).not.toHaveProperty('rows');
  });
});
