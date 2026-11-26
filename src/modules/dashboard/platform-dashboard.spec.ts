import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AUDIT_SCOPE } from '../../audit/audit-scope';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { DashboardController } from './dashboard.controller';
import { PlatformUserStats } from './dto/platform-dashboard-response.dto';
import { buildPlatformAlerts } from './platform-alerts';
import { SystemHealthSummary } from '../system-health/dto/system-health-response.dto';
import {
  DASHBOARD_RECENT_ACTIVITY_COUNT,
  PlatformDashboardService,
  RECENT_SIGN_IN_WINDOW_DAYS,
} from './platform-dashboard.service';

// PlatformDashboardService against stubbed repositories: every figure must come from a count over the live tables (or the live
// audit/health services) — never a constant. It is the PLATFORM's view and holds no business figure: the user counts are of the platform
// administrators (the accounts that hold SUPER_ADMIN), the business's own roles and policies are not on it at all (the service is built
// without a role or a policy repository), and the recent activity is the platform audit trail's.
describe('PlatformDashboardService', () => {
  const NOW = new Date('2026-11-10T06:00:00.000Z');

  type UserQb = { where: jest.Mock; andWhere: jest.Mock; getCount: jest.Mock; conditions: string[] };

  let users: { createQueryBuilder: jest.Mock };
  let userQbs: UserQb[];
  let userRoles: { createQueryBuilder: jest.Mock };
  let refreshTokens: { createQueryBuilder: jest.Mock };
  let modules: { count: jest.Mock };
  let auditLogs: { recent: jest.Mock };
  let health: { summary: jest.Mock };
  let service: PlatformDashboardService;
  let superAdminQb: { innerJoin: jest.Mock; getCount: jest.Mock };
  let sessionQb: Record<string, jest.Mock>;

  /** A stand-in for `users.createQueryBuilder('user')`: it answers getCount by the conditions chained on it, like the real table would. */
  const newUserQb = (): UserQb => {
    const conditions: string[] = [];
    const qb = { conditions } as UserQb;
    qb.where = jest.fn((sql: string) => {
      conditions.push(sql);
      return qb;
    });
    qb.andWhere = jest.fn((sql: string) => {
      conditions.push(sql);
      return qb;
    });
    qb.getCount = jest.fn(async () => {
      const added = conditions.slice(1).join(' '); // conditions[0] is the platform-administrator scope
      if (added.includes('lastLoginAt IS NULL')) return 3;
      if (added.includes('lastLoginAt >= :since')) return 7;
      if (added.includes('mustChangePassword')) return 2;
      if (added.includes('user.active = :active')) return 10;
      return 12;
    });
    return qb;
  };

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);

    userQbs = [];
    users = {
      createQueryBuilder: jest.fn(() => {
        const qb = newUserQb();
        userQbs.push(qb);
        return qb;
      }),
    };
    superAdminQb = { innerJoin: jest.fn().mockReturnThis(), getCount: jest.fn().mockResolvedValue(2) };
    userRoles = { createQueryBuilder: jest.fn().mockReturnValue(superAdminQb) };
    sessionQb = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ sessions: '4' }),
    };
    refreshTokens = { createQueryBuilder: jest.fn().mockReturnValue(sessionQb) };
    modules = { count: jest.fn(async (options?: { where?: { isActive?: boolean } }) => (options?.where?.isActive ? 8 : 10)) };
    auditLogs = { recent: jest.fn().mockResolvedValue([{ id: 99, action: 'UPDATE' }]) };
    health = { summary: jest.fn().mockResolvedValue({ status: 'degraded', checkedAt: NOW.toISOString(), api: 'up', database: 'up', redis: 'down' }) };

    service = new PlatformDashboardService(
      users as never,
      userRoles as never,
      refreshTokens as never,
      modules as never,
      auditLogs as never,
      health as never,
    );
  });

  afterEach(() => jest.useRealTimers());

  it('builds every section from live counts', async () => {
    const dashboard = await service.getPlatform();

    expect(dashboard.generatedAt).toBe(NOW.toISOString());
    expect(dashboard.users).toEqual({
      total: 12,
      active: 10,
      inactive: 2, // total - active, never a separate guess
      activeSuperAdmins: 2,
      mustChangePassword: 2,
      signedInRecently: 7,
      signedInWindowDays: RECENT_SIGN_IN_WINDOW_DAYS,
      neverSignedIn: 3,
    });
    // The platform administrator administers no business role or policy, so none is counted: only the live staff sessions are on it.
    expect(dashboard.access).toEqual({ activeStaffSessions: 4 });
    expect(dashboard.modules).toEqual({ total: 10, active: 8 });
    expect(dashboard.recentActivity).toEqual([{ id: 99, action: 'UPDATE' }]);
    expect(dashboard.health).toMatchObject({ status: 'degraded', redis: 'down' });
    // Redis is down in this fixture, 2 accounts must change their password and 3 never signed in; 2 SUPER_ADMINs is healthy.
    expect(dashboard.alerts).toEqual([
      { code: 'REDIS_DOWN', severity: 'warning', count: null },
      { code: 'PASSWORD_CHANGE_PENDING', severity: 'info', count: 2 },
      { code: 'NEVER_SIGNED_IN', severity: 'info', count: 3 },
    ]);
  });

  it("counts the PLATFORM administrators only: every user figure starts from the accounts that hold SUPER_ADMIN, never from the business's users", async () => {
    await service.getPlatform();

    expect(userQbs).toHaveLength(5); // total, active, must-change-password, signed-in-recently, never-signed-in
    for (const qb of userQbs) {
      expect(qb.where).toHaveBeenCalledTimes(1); // the scope is the first condition and nothing re-opens it with a second where()
      const [scope, params] = qb.where.mock.calls[0];
      expect(scope).toContain('EXISTS');
      expect(scope).toContain('FROM user_roles ur_platform');
      expect(scope).toContain('r_platform.role_name = :platformRole');
      expect(params).toEqual({ platformRole: 'SUPER_ADMIN' });
    }
  });

  it('counts "signed in recently" from a date exactly the window ago, and "never signed in" as active accounts with no login', async () => {
    await service.getPlatform();

    const since = new Date(NOW.getTime() - RECENT_SIGN_IN_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const added = userQbs.flatMap((qb) => qb.andWhere.mock.calls);
    expect(added).toContainEqual(['user.active = :active', { active: true }]);
    expect(added).toContainEqual(['user.active = :active AND user.lastLoginAt >= :since', { active: true, since }]);
    expect(added).toContainEqual(['user.active = :active AND user.lastLoginAt IS NULL', { active: true }]);
    expect(added).toContainEqual(['user.active = :active AND user.mustChangePassword = :mustChange', { active: true, mustChange: true }]);
  });

  it('counts SUPER_ADMIN holders among ACTIVE, non-deleted users only', async () => {
    await service.getPlatform();

    const joins = superAdminQb.innerJoin.mock.calls;
    expect(joins[0][0]).toBe('ur.user');
    expect(joins[0][2]).toContain('user.active = :active');
    expect(joins[0][2]).toContain('user.deletedAt IS NULL');
    expect(joins[1][3]).toEqual({ roleName: 'SUPER_ADMIN' });
  });

  it('counts sessions as distinct refresh-token families that are staff, unrevoked and unexpired', async () => {
    await service.getPlatform();

    expect(sessionQb.select).toHaveBeenCalledWith('COUNT(DISTINCT rt.family)', 'sessions');
    expect(sessionQb.where).toHaveBeenCalledWith('rt.principalType = :principalType', { principalType: 'staff' });
    expect(sessionQb.andWhere).toHaveBeenCalledWith('rt.revokedAt IS NULL');
    expect(sessionQb.andWhere).toHaveBeenCalledWith('rt.expiresAt > :now', { now: NOW });
  });

  it('shows zero sessions when none are live (an empty aggregate row, not an error)', async () => {
    sessionQb.getRawOne.mockResolvedValue(undefined);

    expect((await service.getPlatform()).access.activeStaffSessions).toBe(0);
  });

  it('asks the PLATFORM audit trail for the newest entries only — the dashboard never reads a business entry', async () => {
    await service.getPlatform();

    expect(auditLogs.recent).toHaveBeenCalledTimes(1);
    expect(auditLogs.recent).toHaveBeenCalledWith(DASHBOARD_RECENT_ACTIVITY_COUNT, AUDIT_SCOPE.PLATFORM);
  });
});

describe('buildPlatformAlerts', () => {
  const users = (overrides: Partial<PlatformUserStats> = {}): PlatformUserStats => ({
    total: 10,
    active: 10,
    inactive: 0,
    activeSuperAdmins: 2,
    mustChangePassword: 0,
    signedInRecently: 10,
    signedInWindowDays: 30,
    neverSignedIn: 0,
    ...overrides,
  });
  const health = (overrides: Partial<SystemHealthSummary> = {}): SystemHealthSummary => ({
    status: 'healthy',
    checkedAt: '2026-11-10T06:00:00.000Z',
    api: 'up',
    database: 'up',
    redis: 'up',
    ...overrides,
  });

  it('reports nothing when everything is fine', () => {
    expect(buildPlatformAlerts(users(), health())).toEqual([]);
  });

  it('a database that is down is critical, Redis only a warning', () => {
    expect(buildPlatformAlerts(users(), health({ database: 'down', status: 'unhealthy' }))).toEqual([
      { code: 'DATABASE_DOWN', severity: 'critical', count: null },
    ]);
    expect(buildPlatformAlerts(users(), health({ redis: 'down', status: 'degraded' }))).toEqual([
      { code: 'REDIS_DOWN', severity: 'warning', count: null },
    ]);
  });

  it('protects administrator access: no active SUPER_ADMIN is critical, exactly one is a warning, two or more is fine', () => {
    expect(buildPlatformAlerts(users({ activeSuperAdmins: 0 }), health())).toEqual([
      { code: 'NO_ACTIVE_SUPER_ADMIN', severity: 'critical', count: null },
    ]);
    expect(buildPlatformAlerts(users({ activeSuperAdmins: 1 }), health())).toEqual([
      { code: 'SINGLE_ACTIVE_SUPER_ADMIN', severity: 'warning', count: 1 },
    ]);
    expect(buildPlatformAlerts(users({ activeSuperAdmins: 2 }), health())).toEqual([]);
  });

  it('counts the accounts that still have to set a password or never signed in, and only when there are some', () => {
    expect(buildPlatformAlerts(users({ mustChangePassword: 4, neverSignedIn: 1 }), health())).toEqual([
      { code: 'PASSWORD_CHANGE_PENDING', severity: 'info', count: 4 },
      { code: 'NEVER_SIGNED_IN', severity: 'info', count: 1 },
    ]);
  });

  it('lists the most severe first however the conditions arise', () => {
    const alerts = buildPlatformAlerts(
      users({ activeSuperAdmins: 0, mustChangePassword: 1 }),
      health({ database: 'down', redis: 'down', status: 'unhealthy' }),
    );

    expect(alerts.map((alert) => alert.severity)).toEqual(['critical', 'critical', 'warning', 'info']);
    expect(alerts.map((alert) => alert.code)).toEqual(['DATABASE_DOWN', 'NO_ACTIVE_SUPER_ADMIN', 'REDIS_DOWN', 'PASSWORD_CHANGE_PENDING']);
  });
});

describe('DashboardController access', () => {
  // A staff request passes RolesGuard (@Roles) and then PermissionGuard (@Permission / @Authenticated / @BusinessOnly). The platform section is @Permission(PLATFORM_OPERATIONS_VIEW): only the roles
  // that HOLD it (SUPER_ADMIN, SYSTEM_ADMIN — here, role ids 1 and 6) pass; the business figures need no permission lookup.
  const GRANTS: Record<number, string[]> = { 1: ['PLATFORM_OPERATIONS_VIEW'], 6: ['PLATFORM_OPERATIONS_VIEW'] };
  const rolesGuard = new RolesGuard(new Reflector());
  const permissionGuard = new PermissionGuard(new Reflector(), {
    rolesHaveAnyAction: jest.fn(async (roleIds: number[], codes: string[]) => roleIds.some((id) => codes.some((code) => (GRANTS[id] ?? []).includes(code)))),
  } as never);
  const contextFor = (handler: keyof DashboardController, user: unknown) =>
    ({
      getHandler: () => DashboardController.prototype[handler],
      getClass: () => DashboardController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as unknown as ExecutionContext;
  const allowed = async (handler: keyof DashboardController, user: unknown): Promise<boolean> =>
    rolesGuard.canActivate(contextFor(handler, user)) && (await permissionGuard.canActivate(contextFor(handler, user)));

  const superAdmin = { type: 'staff', roleName: 'SUPER_ADMIN', roleNames: ['SUPER_ADMIN'], roleId: 1, roleIds: [1] };
  const systemAdmin = { type: 'staff', roleName: 'SYSTEM_ADMIN', roleNames: ['SYSTEM_ADMIN'], roleId: 6, roleIds: [6], platformScope: true };
  const businessAdmin = { type: 'staff', roleName: 'BUSINESS_ADMIN', roleNames: ['BUSINESS_ADMIN'], roleId: 3, roleIds: [3] };
  const operations = { type: 'staff', roleName: 'OPERATIONS', roleNames: ['OPERATIONS'], roleId: 4, roleIds: [4] };

  it('the platform section is behind the platform permission PLATFORM_OPERATIONS_VIEW: the SUPER_ADMIN and a SYSTEM_ADMIN reach it; the business administrator, other staff, customers and anonymous requests are refused', async () => {
    expect(await allowed('getPlatform', superAdmin)).toBe(true);
    expect(await allowed('getPlatform', systemAdmin)).toBe(true);
    expect(await allowed('getPlatform', businessAdmin)).toBe(false);
    expect(await allowed('getPlatform', operations)).toBe(false);
    // a customer session and an anonymous request never pass the permission guard (a refusal may also be thrown): neither reaches the section
    const refused = async (user: unknown) => {
      try {
        return !(await allowed('getPlatform', user));
      } catch {
        return true;
      }
    };
    expect(await refused({ type: 'customer', sub: 1 })).toBe(true);
    expect(await refused(undefined)).toBe(true);
  });

  it('the four business figures carry no @Roles, so every staff session reaches them — EXCEPT a platform-ONLY administrator (SYSTEM_ADMIN), which has no access to business data; the SUPER_ADMIN, the cross-scope owner, does', async () => {
    for (const handler of ['getStats', 'getUnitOccupancy', 'getConsumption', 'getBillingPipeline'] as const) {
      expect(await allowed(handler, operations)).toBe(true);
      expect(await allowed(handler, businessAdmin)).toBe(true);
      expect(await allowed(handler, superAdmin)).toBe(true);
      expect(await allowed(handler, systemAdmin)).toBe(false);
    }
  });
});
