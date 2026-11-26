import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { SYSTEM_PROTECTED_ROLE_NAMES, isSystemProtectedRoleName } from '../../common/security/administrator-roles';
import { RBAC_ENTITY_KIND, RBAC_SCOPE, RBAC_SCOPE_MESSAGE, RbacEntityKind, RbacScope, SYSTEM_SCOPE_STORED_VALUES } from '../../common/constants/rbac-scope.constants';
import { Role } from '../role/entities/role.entity';
import { Policy } from './entities/policy.entity';
import { RbacScopeEntry } from './entities/rbac-scope-entry.entity';

/** How long the platform sets are reused: the table is tiny and changes only when a platform role / policy is created or deleted (which invalidates the cache at once). */
const CACHE_TTL_MS = 15_000;

/** The roles and policies of the PLATFORM scope. `installed` is false while the scope table does not exist yet (the migration is staged): the sets then hold the predefined platform roles (SUPER_ADMIN, SYSTEM_ADMIN) and their system policies only. */
export interface SystemEntities {
  roles: ReadonlySet<number>;
  policies: ReadonlySet<number>;
  installed: boolean;
}

const isMissingTable = (error: unknown): boolean => {
  const e = error as { code?: string; errno?: number; driverError?: { code?: string; errno?: number } } | undefined;
  return e?.code === 'ER_NO_SUCH_TABLE' || e?.errno === 1146 || e?.driverError?.code === 'ER_NO_SUCH_TABLE' || e?.driverError?.errno === 1146;
};

/**
 * THE source of truth for "which scope does this role / policy belong to" (docs/PLATFORM_RBAC.md). Everything that has to tell a platform role from a business one asks here:
 * the permission resolver (a principal that holds a platform role is a platform principal), the role / policy / user services (what a platform or business administrator may see and change),
 * the assignment rule (one account, one scope) and the sign-in (the principal's `platformScope`).
 *
 * SUPER_ADMIN and SYSTEM_ADMIN are PLATFORM by definition — the two predefined platform roles, matched on their exact names, so they are platform even before their rows exist (and their system
 * policies, "SUPER_ADMIN Policy" and "SYSTEM_ADMIN Policy", the same way). Every other platform role is a row in `rbac_scopes`; a role without a row is a business role (BUSINESS_ADMIN included). The
 * service is deliberately TOLERANT of a database the scope table has not reached yet (the migration is staged and never applied by the application): reads then see the two predefined platform
 * roles and their system policies as the only platform entities — which is the whole hierarchy; only roles an administrator creates need the table — and a write that would CREATE a platform
 * role / policy is refused with a 503 that names the migration. Nothing else about the application depends on the table.
 */
@Injectable()
export class RbacScopeService {
  private readonly logger = new Logger(RbacScopeService.name);
  private cache: { at: number; value: SystemEntities } | null = null;
  private degradedLogged = false;

  constructor(
    @InjectRepository(RbacScopeEntry) private readonly entries: Repository<RbacScopeEntry>,
    @InjectRepository(Role) private readonly roles: Repository<Role>,
    @InjectRepository(Policy) private readonly policies: Repository<Policy>,
  ) {}

  /** Forget the cached sets (after this process created / deleted a platform role or policy). */
  invalidate(): void {
    this.cache = null;
  }

  // ── reads ───────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The platform roles and policies. A caller inside a transaction passes its `manager` so it reads on its own connection (and sees its own uncommitted rows); that read bypasses the cache. */
  async platform(manager?: EntityManager): Promise<SystemEntities> {
    if (!manager && this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) return this.cache.value;
    const value = await this.read(manager);
    if (!manager) this.cache = { at: Date.now(), value };
    return value;
  }

  private async read(manager?: EntityManager): Promise<SystemEntities> {
    const entryRepo = manager ? manager.getRepository(RbacScopeEntry) : this.entries;
    const roles = new Set<number>(await this.protectedPlatformRoleIds(manager));
    const policies = new Set<number>(await this.protectedPlatformPolicyIds(manager));
    try {
      // SYSTEM rows — and, for a database that already holds rows written before the rename, the legacy value (SYSTEM_SCOPE_STORED_VALUES): reading it changes nothing a legacy row ever meant
      const rows = await entryRepo.find({ where: { scope: In([...SYSTEM_SCOPE_STORED_VALUES] as RbacScope[]) } });
      for (const row of rows) (row.entityKind === RBAC_ENTITY_KIND.ROLE ? roles : policies).add(Number(row.entityId));
      return { roles, policies, installed: true };
    } catch (error) {
      if (!isMissingTable(error)) throw error;
      if (!this.degradedLogged) {
        this.degradedLogged = true;
        this.logger.warn('The rbac_scopes table does not exist yet — only SUPER_ADMIN, SYSTEM_ADMIN and their system policies are treated as platform. Apply migration 1799200000000-AddRbacScopes (staged in src/migrations-pending) to enable the platform roles and policies an administrator creates.');
      }
      return { roles, policies, installed: false };
    }
  }

  /** The ids of the predefined PLATFORM roles — SUPER_ADMIN and SYSTEM_ADMIN. */
  private async protectedPlatformRoleIds(manager?: EntityManager): Promise<number[]> {
    const repo = manager ? manager.getRepository(Role) : this.roles;
    // the database compares names case- and accent-insensitively: only the EXACT reserved names are the predefined roles
    const candidates = await repo.find({ where: { roleName: In([...SYSTEM_PROTECTED_ROLE_NAMES]) }, select: { id: true, roleName: true } });
    return candidates.filter((role) => isSystemProtectedRoleName(role.roleName)).map((role) => role.id);
  }

  /** The ids of the system policies of the predefined platform roles: "SUPER_ADMIN Policy" and "SYSTEM_ADMIN Policy", each only while it is flagged system-managed. */
  private async protectedPlatformPolicyIds(manager?: EntityManager): Promise<number[]> {
    const repo = manager ? manager.getRepository(Policy) : this.policies;
    const names = SYSTEM_PROTECTED_ROLE_NAMES.map((roleName) => `${roleName} Policy`);
    const candidates = await repo.find({ where: { name: In(names) }, select: { id: true, name: true, isSystem: true } });
    return candidates.filter((policy) => names.includes(policy.name) && policy.isSystem).map((policy) => policy.id);
  }

  async systemRoleIds(manager?: EntityManager): Promise<Set<number>> {
    return new Set((await this.platform(manager)).roles);
  }

  async systemPolicyIds(manager?: EntityManager): Promise<Set<number>> {
    return new Set((await this.platform(manager)).policies);
  }

  async isSystemScopeRoleId(roleId: number, manager?: EntityManager): Promise<boolean> {
    return (await this.platform(manager)).roles.has(roleId);
  }

  /** Whether `role` is a platform role: SUPER_ADMIN and SYSTEM_ADMIN by their exact names, any other by its row. */
  async isSystemScopeRole(role: Pick<Role, 'id' | 'roleName'>, manager?: EntityManager): Promise<boolean> {
    return isSystemProtectedRoleName(role.roleName) || (await this.isSystemScopeRoleId(role.id, manager));
  }

  async isSystemScopePolicyId(policyId: number, manager?: EntityManager): Promise<boolean> {
    return (await this.platform(manager)).policies.has(policyId);
  }

  async scopeOfRole(role: Pick<Role, 'id' | 'roleName'>, manager?: EntityManager): Promise<RbacScope> {
    return (await this.isSystemScopeRole(role, manager)) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS;
  }

  async scopeOfPolicyId(policyId: number, manager?: EntityManager): Promise<RbacScope> {
    return (await this.isSystemScopePolicyId(policyId, manager)) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS;
  }

  /** Splits role ids by scope. */
  async splitRoleIds(roleIds: readonly number[], manager?: EntityManager): Promise<{ platform: number[]; business: number[] }> {
    const { roles } = await this.platform(manager);
    const unique = [...new Set(roleIds)];
    return { platform: unique.filter((id) => roles.has(id)), business: unique.filter((id) => !roles.has(id)) };
  }

  /** Whether any of the roles is a platform role — what makes a principal a PLATFORM principal. */
  async holdsSystemScopeRole(roleIds: readonly number[], manager?: EntityManager): Promise<boolean> {
    const { roles } = await this.platform(manager);
    return roleIds.some((id) => roles.has(id));
  }

  // ── writes ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** 503 while the scope table has not been installed: a platform role / policy cannot be created without somewhere to record that it is one. */
  async assertInstalled(manager?: EntityManager): Promise<void> {
    if (!(await this.platform(manager)).installed) throw new ServiceUnavailableException(RBAC_SCOPE_MESSAGE.NOT_INSTALLED);
  }

  /** Records `entityId` of `kind` as PLATFORM (idempotent). Inside the caller's transaction when `manager` is given. */
  async markSystemScope(kind: RbacEntityKind, entityId: number, manager?: EntityManager): Promise<void> {
    await this.assertInstalled(manager);
    const repo = manager ? manager.getRepository(RbacScopeEntry) : this.entries;
    const existing = await repo.findOne({ where: { entityKind: kind, entityId } });
    if (!existing) await repo.save(repo.create({ entityKind: kind, entityId, scope: RBAC_SCOPE.SYSTEM }));
    this.invalidate();
  }

  /** Forgets the row of a role / policy (a no-op for a business entity, and while the table is missing). NOT used when a role or policy is deleted: a deleted platform role / policy keeps its row so the
   *  audit trail can still tell the rows about it (audit-scope.ts) — its id is never reused. Kept for a deliberate clean-up. */
  async unmark(kind: RbacEntityKind, entityId: number, manager?: EntityManager): Promise<void> {
    const repo = manager ? manager.getRepository(RbacScopeEntry) : this.entries;
    try {
      await repo.delete({ entityKind: kind, entityId });
    } catch (error) {
      if (!isMissingTable(error)) throw error;
    }
    this.invalidate();
  }

  /** Boot: SUPER_ADMIN, SYSTEM_ADMIN and their system policies are PLATFORM rows. Idempotent, never throws (a database without the table simply stays in the tolerant mode). */
  async ensureProtectedScopes(): Promise<void> {
    try {
      this.invalidate();
      if (!(await this.platform()).installed) return;
      for (const id of await this.protectedPlatformRoleIds()) await this.markSystemScope(RBAC_ENTITY_KIND.ROLE, id);
      for (const id of await this.protectedPlatformPolicyIds()) await this.markSystemScope(RBAC_ENTITY_KIND.POLICY, id);
    } catch (error) {
      this.logger.error(`ensureProtectedScopes failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
