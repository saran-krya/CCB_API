import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { Action } from '../actions/entities/action.entity';
import { LovValue } from '../lov/entities/lov-value.entity';
import { LOV_CATEGORY } from '../lov/lov.constants';
import { Role } from '../role/entities/role.entity';
import { UserRole } from '../user-role/entities/user-role.entity';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { ROLES } from '../../common/constants/global';
import { isSystemAdministratorRoleName } from '../../common/security/administrator-roles';
import { isSystemScopeRolePermittedActionCode } from './administration-permissions';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { Resource } from './entities/resource.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { POLICY_EFFECT } from './iam.constants';
import { RESOURCES } from './resource-catalog';
import { RbacScopeService } from './rbac-scope.service';

/** The system-managed policy of the predefined SYSTEM_ADMIN role — the ONE place its permissions live. */
export const SYSTEM_ADMIN_POLICY_NAME = `${ROLES.SYSTEM_ADMIN} Policy`;

/** Stored in `roles.role_description` (varchar 255). */
export const SYSTEM_ADMIN_ROLE_DESCRIPTION =
  'System administration: platform administrators, platform roles and policies, security and e-mail configuration, integration infrastructure, platform audit and system health. ' +
  'Holds no business permission; cannot be renamed or deleted.';

/** Stored in `policies.description` (500 characters). */
export const SYSTEM_ADMIN_POLICY_DESCRIPTION =
  `System policy granting "${ROLES.SYSTEM_ADMIN}" every active, supported platform and common resource and action — everything in the permission catalogue except the business ` +
  'permissions, which belong to BUSINESS_ADMIN (and to SUPER_ADMIN). It is kept in sync automatically and is protected: it cannot be edited, deleted, or detached from the role through the API.';

/** The audit verb of a provisioning that changed something (created the role, adopted an existing one, or changed the policy's grants). */
export const PROVISION_SYSTEM_ADMIN_ACTION = 'PROVISION_SYSTEM_ADMIN_ROLE';

/**
 * resourceCode -> the action codes the SYSTEM_ADMIN system policy holds for it: every ACTIVE code of the catalogue that is a platform or a common permission
 * (administration-permissions.ts isSystemScopeRolePermittedActionCode). Derived from the catalogue, never from a list kept elsewhere — so a code added to any platform resource later reaches
 * the role on the next start, and a business code can never be granted to it. Pure; a resource with no grantable code is left out.
 */
export function systemAdminGrantableCodes(activeCodes: ReadonlySet<string>): Map<string, string[]> {
  const grantable = new Map<string, string[]>();
  for (const resource of RESOURCES) {
    const codes = resource.actionCodes.filter((code) => activeCodes.has(code) && isSystemScopeRolePermittedActionCode(code));
    if (codes.length > 0) grantable.set(resource.code, [...new Set(codes)].sort());
  }
  return grantable;
}

/** What a provisioning call found and did. */
export type SystemAdminProvisionState =
  /** The role did not exist: it was created with its system policy. */
  | 'created'
  /** The role and its system policy existed (or the policy was missing and was added): grants were brought up to date. */
  | 'synced'
  /** A role of that name existed WITHOUT the system policy and `adoptExisting` was set: the system policy was attached to it. */
  | 'adopted'
  /** A role of that exact name exists without the system policy and `adoptExisting` was NOT set: nothing was touched (its holders would gain platform permissions). */
  | 'needs-adoption';

export interface SystemAdminProvisionResult {
  state: SystemAdminProvisionState;
  role: Role;
  /** The policy attached (null only for `needs-adoption`). */
  policy: Policy | null;
  /** How many accounts hold the role right now. */
  holderCount: number;
  grantedCodeCount: number;
  /** Whether this call wrote anything. */
  changed: boolean;
}

/** A read-only look at the predefined role (SystemAdminProvisioningService.status). */
export interface SystemAdminStatus {
  exists: boolean;
  /** The role carries its protected, system-managed policy. */
  systemManaged: boolean;
  holderCount: number;
  roleId: number | null;
  /** How many distinct permissions the system policy grants (0 while the catalogue has not been synchronised into it). */
  permissionCount: number;
}

export interface SystemAdminProvisionOptions {
  /** Attach the system policy to a PRE-EXISTING role of that exact name that is not system-managed (it hands its holders the platform permissions). Never set by the boot. */
  adoptExisting?: boolean;
  /** The user performing it, for the audit trail (undefined = the system at start-up). */
  actorId?: number;
}

/**
 * SYSTEM ADMIN PROVISIONING — creates the predefined, protected SYSTEM_ADMIN role and keeps its ONE system-managed policy in step with the permission catalogue
 * (docs/PLATFORM_RBAC.md). SYSTEM_ADMIN is the platform's own administrator: System Administration only — platform and common permissions, never a business one. It is the mirror of
 * BusinessAdminProvisioningService, rule for rule:
 *
 *   - used on every start (after the catalogue and SUPER_ADMIN's grants are in step), so the role and its grants always exist and are complete, by the "Create System Administrator" flow
 *     (System Administration → System users), and by the INITIAL SETUP (modules/setup) — both auto-assign the role this service guarantees, and the setup reads `status()` to verify it
 *     (role, system policy, permissions) before it creates the account;
 *   - IDEMPOTENT: every step is find-or-create / compare-and-write on a natural key (the role's exact name, the policy's name, the (role, policy) pair), so a second start or a retry reuses what is
 *     there and never duplicates a role, a policy, a statement or an attachment — one transaction, the role and its grants appear together or not at all;
 *   - it NEVER silently widens an existing role: a role that already carries the exact name but is not system-managed (an ordinary role somebody created with that name before the name was reserved)
 *     is reported as `needs-adoption` and left exactly as it is — attaching the system policy would hand its holders the platform permissions;
 *   - the role is PLATFORM by its exact name (RbacScopeService), so it is a platform role even on a database the staged scope migration has not reached; once the table exists the role and its policy are
 *     also recorded there (ensureProtectedScopes, after the commit).
 *
 * Nothing but this policy is ever attached to the role, by anyone (IamService.attachPolicyToRole / detachPolicyFromRole), and the role cannot be renamed, deleted or re-scoped.
 */
@Injectable()
export class SystemAdminProvisioningService {
  private readonly logger = new Logger(SystemAdminProvisioningService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    // The RBAC scope registry (global module). Optional so a unit test can build the service without it — absent, the scope rows are simply not re-asserted.
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  /** The role row (soft-deleted rows included — the unique name spans them), matched on the EXACT stored name: the database compares names case- and accent-insensitively, so a look-alike is not it. */
  private async findRole(manager: EntityManager): Promise<{ role: Role | null; lookAlike: Role | null }> {
    const candidates = await manager.getRepository(Role).find({ where: { roleName: ROLES.SYSTEM_ADMIN }, withDeleted: true });
    const role = candidates.find((candidate) => isSystemAdministratorRoleName(candidate.roleName)) ?? null;
    return { role, lookAlike: role ? null : (candidates[0] ?? null) };
  }

  /**
   * Read-only: whether the role exists, whether it is system-managed (carries the system policy), how many DISTINCT permissions that policy grants (`permissionCount` — the initial setup
   * refuses to hand the role to an account while it grants none) and how many accounts hold the role.
   */
  async status(manager: EntityManager = this.dataSource.manager): Promise<SystemAdminStatus> {
    const { role } = await this.findRole(manager);
    if (!role || role.deletedAt) return { exists: false, systemManaged: false, holderCount: 0, roleId: null, permissionCount: 0 };
    const [policy, holderCount] = await Promise.all([this.attachedSystemPolicy(manager, role.id), this.countHolders(manager, role.id)]);
    const permissionCount = policy ? await this.countPermissions(manager, policy.id) : 0;
    return { exists: true, systemManaged: policy !== null, holderCount, roleId: role.id, permissionCount };
  }

  async countHolders(manager: EntityManager, roleId: number): Promise<number> {
    return manager.getRepository(UserRole).count({ where: { roleId } });
  }

  /** The role's system policy — the attached policy that is flagged system-managed AND carries the predefined name (a look-alike policy never counts) — or null. */
  private async attachedSystemPolicy(manager: EntityManager, roleId: number): Promise<Policy | null> {
    const attached = await manager.getRepository(RolePolicy).find({ where: { roleId }, relations: { policy: true } });
    const row = attached.find((candidate) => candidate.policy?.isSystem === true && candidate.policy.name === SYSTEM_ADMIN_POLICY_NAME);
    return row?.policy ?? null;
  }

  private async hasSystemPolicy(manager: EntityManager, roleId: number): Promise<boolean> {
    return (await this.attachedSystemPolicy(manager, roleId)) !== null;
  }

  /** The distinct action codes the policy's Allow statements list — what the role can really do, as stored (not what the catalogue says it should). */
  private async countPermissions(manager: EntityManager, policyId: number): Promise<number> {
    const statements = await manager.getRepository(PolicyStatement).find({ where: { policyId } });
    return new Set(statements.filter((statement) => statement.effect === POLICY_EFFECT.ALLOW).flatMap((statement) => statement.actions ?? [])).size;
  }

  /**
   * Finds or creates the predefined role and synchronises its system policy. Pass `manager` to run inside the caller's transaction (the role and the account that receives it are then one unit of
   * work); otherwise it opens its own and, once that has committed, records the role and its policy in the scope registry.
   */
  async ensureSystemAdminRole(options: SystemAdminProvisionOptions = {}, manager?: EntityManager): Promise<SystemAdminProvisionResult> {
    if (manager) return this.provision(manager, options);
    const result = await this.dataSource.transaction((own) => this.provision(own, options));
    // After the commit: the scope registry reads on its own connection and must see the rows. Idempotent, never throws.
    await this.rbacScope?.ensureProtectedScopes();
    return result;
  }

  private async provision(manager: EntityManager, options: SystemAdminProvisionOptions): Promise<SystemAdminProvisionResult> {
    const { role: found, lookAlike } = await this.findRole(manager);
    if (!found && lookAlike) {
      // The unique index would refuse a second row anyway; say why instead of failing on the insert.
      throw new Error(
        `A role named "${lookAlike.roleName}" already exists and is a look-alike of ${ROLES.SYSTEM_ADMIN}; rename or remove it before provisioning the predefined role.`,
      );
    }

    const roleRepo = manager.getRepository(Role);
    let role = found;
    let state: SystemAdminProvisionState = 'synced';
    let changed = false;

    if (!role) {
      const internal = await manager.getRepository(LovValue).findOne({ where: { category: LOV_CATEGORY.USER_CATEGORY, code: 'internal' } });
      if (!internal) this.logger.warn('The "Internal" user category was not found — the SYSTEM_ADMIN role is created without a category.');
      role = await roleRepo.save(
        roleRepo.create({
          roleName: ROLES.SYSTEM_ADMIN,
          roleDescription: SYSTEM_ADMIN_ROLE_DESCRIPTION,
          ...(internal ? { userCategoryId: internal.id } : {}),
          canBeReportingManager: false,
        }),
      );
      state = 'created';
      changed = true;
    } else if (role.deletedAt) {
      // A deleted row still owns the unique name. Bring the predefined role back rather than fail (the role can no longer be deleted through the API).
      await roleRepo.restore(role.id);
      role = (await roleRepo.findOneByOrFail({ id: role.id })) as Role;
      state = 'created';
      changed = true;
    } else if (!(await this.hasSystemPolicy(manager, role.id))) {
      const holders = await this.countHolders(manager, role.id);
      if (!options.adoptExisting) {
        return { state: 'needs-adoption', role, policy: null, holderCount: holders, grantedCodeCount: 0, changed: false };
      }
      state = 'adopted';
    }

    const { policy, policyChanged, grantedCodeCount } = await this.syncPolicy(manager, role);
    changed = changed || policyChanged || state === 'adopted';

    const holderCount = await this.countHolders(manager, role.id);
    if (changed) {
      await this.audit.record(
        {
          moduleName: AUDIT_MODULE.ROLES,
          entityId: role.id,
          action: PROVISION_SYSTEM_ADMIN_ACTION,
          newValue: { roleName: role.roleName, state, policy: policy.name, grantedCodeCount, holderCount },
          performedBy: options.actorId,
        },
        manager,
      );
      this.logger.log(`SYSTEM_ADMIN role ${state}: "${SYSTEM_ADMIN_POLICY_NAME}" grants ${grantedCodeCount} permission(s) (${holderCount} holder(s)).`);
    }
    return { state, role, policy, holderCount, grantedCodeCount, changed };
  }

  /** Creates (or restores) the system policy, attaches it to the role and makes its statements equal the catalogue's platform ∪ common codes — and nothing else. */
  private async syncPolicy(manager: EntityManager, role: Role): Promise<{ policy: Policy; policyChanged: boolean; grantedCodeCount: number }> {
    const policyRepo = manager.getRepository(Policy);
    const statementRepo = manager.getRepository(PolicyStatement);
    const rolePolicyRepo = manager.getRepository(RolePolicy);
    let policyChanged = false;

    let policy = await policyRepo.findOne({ where: { name: SYSTEM_ADMIN_POLICY_NAME }, withDeleted: true });
    if (!policy) {
      policy = await policyRepo.save(policyRepo.create({ name: SYSTEM_ADMIN_POLICY_NAME, description: SYSTEM_ADMIN_POLICY_DESCRIPTION, isSystem: true }));
      policyChanged = true;
    } else {
      if (policy.deletedAt) {
        await policyRepo.restore(policy.id);
        policyChanged = true;
      }
      if (!policy.isSystem || policy.description !== SYSTEM_ADMIN_POLICY_DESCRIPTION) {
        policy.isSystem = true;
        policy.description = SYSTEM_ADMIN_POLICY_DESCRIPTION;
        policy = await policyRepo.save(policy);
        policyChanged = true;
      }
    }

    const attached = await rolePolicyRepo.findOne({ where: { roleId: role.id, policyId: policy.id } });
    if (!attached) {
      await rolePolicyRepo.save(rolePolicyRepo.create({ roleId: role.id, policyId: policy.id }));
      policyChanged = true;
    }

    const [activeActions, resources, existing] = await Promise.all([
      manager.getRepository(Action).find({ where: { isActive: true } }),
      manager.getRepository(Resource).find(),
      statementRepo.find({ where: { policyId: policy.id } }),
    ]);
    const desired = systemAdminGrantableCodes(new Set(activeActions.map((action) => action.code)));
    const resourceByCode = new Map(resources.map((resource) => [resource.code, resource]));
    const existingByResource = new Map(existing.map((statement) => [statement.resourceId, statement]));
    const keptResourceIds = new Set<number>();
    let grantedCodeCount = 0;

    for (const [resourceCode, codes] of desired) {
      const resource = resourceByCode.get(resourceCode);
      if (!resource) continue; // the catalogue has not created this resource yet — the next start will
      keptResourceIds.add(resource.id);
      grantedCodeCount += codes.length;
      const current = existingByResource.get(resource.id);
      if (!current) {
        await statementRepo.save(statementRepo.create({ policyId: policy.id, resourceId: resource.id, effect: POLICY_EFFECT.ALLOW, actions: codes }));
        policyChanged = true;
      } else if (!sameCodes(current.actions, codes) || current.effect !== POLICY_EFFECT.ALLOW) {
        current.actions = codes;
        current.effect = POLICY_EFFECT.ALLOW;
        await statementRepo.save(current);
        policyChanged = true;
      }
    }
    // Statements for resources that are no longer grantable (a retired or business resource) are removed: the system policy mirrors the catalogue exactly.
    for (const statement of existing) {
      if (keptResourceIds.has(statement.resourceId)) continue;
      await statementRepo.delete({ id: statement.id });
      policyChanged = true;
    }

    return { policy, policyChanged, grantedCodeCount };
  }
}

const sameCodes = (stored: readonly string[] | null | undefined, wanted: readonly string[]): boolean => {
  const have = [...new Set(stored ?? [])].sort();
  return have.length === wanted.length && have.every((code, index) => code === wanted[index]);
};
