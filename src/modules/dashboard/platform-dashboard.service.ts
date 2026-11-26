import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { AuditLogQueryService } from '../../audit/audit-log-query.service';
import { AUDIT_SCOPE } from '../../audit/audit-scope';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { PRINCIPAL_TYPE } from '../../common/constants/auth.constants';
import { ROLES } from '../../common/constants/global';
import { PModule } from '../pmodules/entities/pmodule.entity';
import { SystemHealthService } from '../system-health/system-health.service';
import { User } from '../user/entities/user.entity';
import { UserRole } from '../user-role/entities/user-role.entity';
import { PlatformDashboardResponse, PlatformUserStats } from './dto/platform-dashboard-response.dto';
import { buildPlatformAlerts } from './platform-alerts';

/** "Signed in recently" means within this many days. */
export const RECENT_SIGN_IN_WINDOW_DAYS = 30;

/** Recent audit entries shown on the dashboard. */
export const DASHBOARD_RECENT_ACTIVITY_COUNT = 10;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The SUPER_ADMIN dashboard section: platform-administrator statistics, the live staff sessions, the module catalog, the latest audit
 * entries and system health. Read-only and uncached — each figure is a count over the live tables (or a live health probe)
 * taken when the dashboard is opened, so nothing on it is hardcoded or stale.
 *
 * It is the PLATFORM's view and holds no business figure: the user counts are of the platform administrators (the accounts that hold SUPER_ADMIN — the only
 * accounts a platform administrator administers), the business's own roles and policies are not counted at all (they are the BUSINESS_ADMIN's), and the recent
 * activity is the platform audit trail's (audit-scope.ts) — no business entry.
 */
@Injectable()
export class PlatformDashboardService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(UserRole) private readonly userRoles: Repository<UserRole>,
    @InjectRepository(RefreshToken) private readonly refreshTokens: Repository<RefreshToken>,
    @InjectRepository(PModule) private readonly modules: Repository<PModule>,
    private readonly auditLogs: AuditLogQueryService,
    private readonly health: SystemHealthService,
  ) {}

  async getPlatform(): Promise<PlatformDashboardResponse> {
    const now = new Date();
    const since = new Date(now.getTime() - RECENT_SIGN_IN_WINDOW_DAYS * DAY_MS);

    const [
      totalUsers,
      activeUsers,
      activeSuperAdmins,
      mustChangePassword,
      signedInRecently,
      neverSignedIn,
      activeStaffSessions,
      totalModules,
      activeModules,
      recentActivity,
      health,
    ] = await Promise.all([
      this.platformAdministrators().getCount(),
      this.platformAdministrators().andWhere('user.active = :active', { active: true }).getCount(),
      this.countActiveSuperAdmins(),
      this.platformAdministrators().andWhere('user.active = :active AND user.mustChangePassword = :mustChange', { active: true, mustChange: true }).getCount(),
      this.platformAdministrators().andWhere('user.active = :active AND user.lastLoginAt >= :since', { active: true, since }).getCount(),
      this.platformAdministrators().andWhere('user.active = :active AND user.lastLoginAt IS NULL', { active: true }).getCount(),
      this.countActiveStaffSessions(now),
      this.modules.count(),
      this.modules.count({ where: { isActive: true } }),
      // The PLATFORM trail only: the platform administrator reads no business activity, not even in a recent-activity widget.
      this.auditLogs.recent(DASHBOARD_RECENT_ACTIVITY_COUNT, AUDIT_SCOPE.PLATFORM),
      this.health.summary(),
    ]);

    const userStats: PlatformUserStats = {
      total: totalUsers,
      active: activeUsers,
      inactive: totalUsers - activeUsers,
      activeSuperAdmins,
      mustChangePassword,
      signedInRecently,
      signedInWindowDays: RECENT_SIGN_IN_WINDOW_DAYS,
      neverSignedIn,
    };

    return {
      generatedAt: now.toISOString(),
      users: userStats,
      access: { activeStaffSessions },
      modules: { total: totalModules, active: activeModules },
      alerts: buildPlatformAlerts(userStats, health),
      recentActivity,
      health,
    };
  }

  /** The platform administrators: the accounts that hold SUPER_ADMIN (NOT a join — one row per account, however many roles it holds). A fresh builder per call, so each count adds its own conditions. */
  private platformAdministrators(): SelectQueryBuilder<User> {
    return this.users.createQueryBuilder('user').where(
      `EXISTS (
        SELECT 1
        FROM user_roles ur_platform
        INNER JOIN roles r_platform ON r_platform.id = ur_platform.role_id AND r_platform.deleted_at IS NULL
        WHERE ur_platform.user_id = user.id
          AND ur_platform.deleted_at IS NULL
          AND BINARY r_platform.role_name = :platformRole
      )`,
      { platformRole: ROLES.SUPER_ADMIN },
    );
  }

  private countActiveSuperAdmins(): Promise<number> {
    return this.userRoles
      .createQueryBuilder('ur')
      .innerJoin('ur.user', 'user', 'user.active = :active AND user.deletedAt IS NULL', { active: true })
      // BINARY: only the exact SUPER_ADMIN row counts (the database compares names case- and accent-insensitively — administrator-roles.ts).
      .innerJoin('ur.role', 'role', 'BINARY role.roleName = :roleName', { roleName: ROLES.SUPER_ADMIN })
      .getCount();
  }

  /** Distinct sessions, not tokens: one session is a refresh-token family that keeps one live token across rotations. */
  private async countActiveStaffSessions(now: Date): Promise<number> {
    const row = await this.refreshTokens
      .createQueryBuilder('rt')
      .select('COUNT(DISTINCT rt.family)', 'sessions')
      .where('rt.principalType = :principalType', { principalType: PRINCIPAL_TYPE.STAFF })
      .andWhere('rt.revokedAt IS NULL')
      .andWhere('rt.expiresAt > :now', { now })
      .getRawOne<{ sessions: string | number }>();
    return Number(row?.sessions ?? 0);
  }
}
