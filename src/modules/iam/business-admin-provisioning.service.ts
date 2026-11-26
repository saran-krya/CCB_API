import { Injectable, Logger } from '@nestjs/common';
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
import { isBusinessAdministratorRoleName } from '../../common/security/administrator-roles';
import { isAdministrationActionCode } from './administration-permissions';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { Resource } from './entities/resource.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { POLICY_EFFECT } from './iam.constants';
import { RESOURCES } from './resource-catalog';

/** The system-managed policy of the predefined BUSINESS_ADMIN role — the ONE place its permissions live. */
export const BUSINESS_ADMIN_POLICY_NAME = `${ROLES.BUSINESS_ADMIN} Policy`;

/** Stored in `roles.role_description` (varchar 255). */
export const BUSINESS_ADMIN_ROLE_DESCRIPTION =
  'Business administration: communities, customers, meters, billing, approvals, business users, roles and permissions. ' +
  'Created with the initial business administrator; holds no platform permission; cannot be renamed or deleted.';

/** Stored in `policies.description` (500 characters). */
export const BUSINESS_ADMIN_POLICY_DESCRIPTION =
  `System policy granting "${ROLES.BUSINESS_ADMIN}" every active, supported business resource and action — everything in the permission ` +
  'catalogue except the platform permissions that belong to SUPER_ADMIN. It is kept in sync automatically and is protected: it cannot be ' +
  'edited, deleted, or detached from the role through the API.';

/** The audit verb of a provisioning that changed something (created the role, adopted an existing one, or changed the policy's grants). */
export const PROVISION_BUSINESS_ADMIN_ACTION = 'PROVISION_BUSINESS_ADMIN_ROLE';

/**
 * resourceCode -> the action codes the BUSINESS_ADMIN system policy holds for it: every ACTIVE code of the catalogue that is not a platform
 * permission (administration-permissions.ts). Derived from the catalogue, never from a list kept elsewhere — so a code added to any business
 * resource later reaches the role on the next start, and a platform code can never be granted to it. Pure; a resource with no grantable code
 * is left out.
 */
export function businessAdminGrantableCodes(activeCodes: ReadonlySet<string>): Map<string, string[]> {
  const grantable = new Map<string, string[]>();
  for (const resource of RESOURCES) {
    const codes = resource.actionCodes.filter((code) => activeCodes.has(code) && !isAdministrationActionCode(code));
    if (codes.length > 0) grantable.set(resource.code, [...new Set(codes)].sort());
  }
  return grantable;
}

/** What a provisioning call found and did. */
export type BusinessAdminProvisionState =
  /** The role did not exist: it was created with its system policy. */
  | 'created'
  /** The role and its system policy existed (or the policy was missing and was added): grants were brought up to date. */
  | 'synced'
  /** A role of that name existed WITHOUT the system policy and `adoptExisting` was set: the system policy was attached to it. */
  | 'adopted'
  /** A role of that name exists without the system policy and `adoptExisting` was NOT set: nothing was touched (its holders would gain permissions). */
  | 'needs-adoption';

export interface BusinessAdminProvisionResult {
  state: BusinessAdminProvisionState;
  role: Role;
  /** The policy attached (null only for `needs-adoption`). */
  policy: Policy | null;
  /** How many accounts hold the role right now. */
  holderCount: number;
  grantedCodeCount: number;
  /** Whether this call wrote anything. */
  changed: boolean;
}

export interface BusinessAdminProvisionOptions {
  /** Attach the system policy to a PRE-EXISTING role of that name that is not system-managed (it hands its holders the business permissions). Never set by the boot. */
  adoptExisting?: boolean;
  /** The user performing it, for the audit trail (undefined = the system at start-up). */
  actorId?: number;
}

/**
 * BUSINESS ADMIN PROVISIONING — creates the predefined, protected BUSINESS_ADMIN role and keeps its ONE system-managed policy in step with the
 * permission catalogue. Used (1) on every start, after the catalogue has been synchronised, so the role and its grants always exist and are
 * complete, and (2) by the initial setup, in the transaction that creates the first business administrator.
 *
 * IDEMPOTENT: every step is find-or-create / compare-and-write on a natural key (the role's exact name, the policy's name, the (role, policy)
 * pair), so a retry — a second start, a repeated setup, a setup that failed half-way — reuses what is there and never duplicates a role, a
 * policy, a statement or an attachment. It runs in ONE transaction: the role and its grants appear together or not at all.
 *
 * It NEVER silently widens an existing role. A role that already carries the name but is not system-managed (an ordinary role somebody created
 * with that name before the name was reserved) is reported as `needs-adoption` and left exactly as it is: attaching the system policy would hand
 * every holder of that role the full business permissions. Only an explicit `adoptExisting` (the super administrator confirming it in the
 * setup) does that.
 */
@Injectable()
export class BusinessAdminProvisioningService {
  private readonly logger = new Logger(BusinessAdminProvisioningService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  /** The role row (soft-deleted rows included — the unique name spans them), matched on the EXACT stored name: the database compares names case- and accent-insensitively, so a look-alike is not it. */
  private async findRole(manager: EntityManager): Promise<{ role: Role | null; lookAlike: Role | null }> {
    const candidates = await manager.getRepository(Role).find({ where: { roleName: ROLES.BUSINESS_ADMIN }, withDeleted: true });
    const role = candidates.find((candidate) => isBusinessAdministratorRoleName(candidate.roleName)) ?? null;
    return { role, lookAlike: role ? null : (candidates[0] ?? null) };
  }

  /** Read-only: whether the role exists, whether it is system-managed (carries the system policy) and how many accounts hold it. */
  async status(manager: EntityManager = this.dataSource.manager): Promise<{ exists: boolean; systemManaged: boolean; holderCount: number; roleId: number | null }> {
    const { role } = await this.findRole(manager);
    if (!role || role.deletedAt) return { exists: false, systemManaged: false, holderCount: 0, roleId: null };
    const [systemManaged, holderCount] = await Promise.all([this.hasSystemPolicy(manager, role.id), this.countHolders(manager, role.id)]);
    return { exists: true, systemManaged, holderCount, roleId: role.id };
  }

  async countHolders(manager: EntityManager, roleId: number): Promise<number> {
    return manager.getRepository(UserRole).count({ where: { roleId } });
  }

  private async hasSystemPolicy(manager: EntityManager, roleId: number): Promise<boolean> {
    const attached = await manager.getRepository(RolePolicy).find({ where: { roleId }, relations: { policy: true } });
    return attached.some((row) => row.policy?.isSystem === true && row.policy.name === BUSINESS_ADMIN_POLICY_NAME);
  }

  /**
   * Finds or creates the predefined role and synchronises its system policy. Pass `manager` to run inside the caller's transaction (the initial
   * setup does, so the role and the account that receives it are one unit of work); otherwise it opens its own.
   */
  async ensureBusinessAdminRole(options: BusinessAdminProvisionOptions = {}, manager?: EntityManager): Promise<BusinessAdminProvisionResult> {
    if (manager) return this.provision(manager, options);
    return this.dataSource.transaction((own) => this.provision(own, options));
  }

  private async provision(manager: EntityManager, options: BusinessAdminProvisionOptions): Promise<BusinessAdminProvisionResult> {
    const { role: found, lookAlike } = await this.findRole(manager);
    if (!found && lookAlike) {
      // The unique index would refuse a second row anyway; say why instead of failing on the insert.
      throw new Error(
        `A role named "${lookAlike.roleName}" already exists and is a look-alike of ${ROLES.BUSINESS_ADMIN}; rename or remove it before provisioning the predefined role.`,
      );
    }

    const roleRepo = manager.getRepository(Role);
    let role = found;
    let state: BusinessAdminProvisionState = 'synced';
    let changed = false;

    if (!role) {
      const internal = await manager.getRepository(LovValue).findOne({ where: { category: LOV_CATEGORY.USER_CATEGORY, code: 'internal' } });
      if (!internal) this.logger.warn('The "Internal" user category was not found — the BUSINESS_ADMIN role is created without a category.');
      role = await roleRepo.save(
        roleRepo.create({
          roleName: ROLES.BUSINESS_ADMIN,
          roleDescription: BUSINESS_ADMIN_ROLE_DESCRIPTION,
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
          action: PROVISION_BUSINESS_ADMIN_ACTION,
          newValue: { roleName: role.roleName, state, policy: policy.name, grantedCodeCount, holderCount },
          performedBy: options.actorId,
        },
        manager,
      );
      this.logger.log(`BUSINESS_ADMIN role ${state}: "${BUSINESS_ADMIN_POLICY_NAME}" grants ${grantedCodeCount} permission(s) (${holderCount} holder(s)).`);
    }
    return { state, role, policy, holderCount, grantedCodeCount, changed };
  }

  /** Creates (or restores) the system policy, attaches it to the role and makes its statements equal the catalogue's business codes — and nothing else. */
  private async syncPolicy(manager: EntityManager, role: Role): Promise<{ policy: Policy; policyChanged: boolean; grantedCodeCount: number }> {
    const policyRepo = manager.getRepository(Policy);
    const statementRepo = manager.getRepository(PolicyStatement);
    const rolePolicyRepo = manager.getRepository(RolePolicy);
    let policyChanged = false;

    let policy = await policyRepo.findOne({ where: { name: BUSINESS_ADMIN_POLICY_NAME }, withDeleted: true });
    if (!policy) {
      policy = await policyRepo.save(policyRepo.create({ name: BUSINESS_ADMIN_POLICY_NAME, description: BUSINESS_ADMIN_POLICY_DESCRIPTION, isSystem: true }));
      policyChanged = true;
    } else {
      if (policy.deletedAt) {
        await policyRepo.restore(policy.id);
        policyChanged = true;
      }
      if (!policy.isSystem || policy.description !== BUSINESS_ADMIN_POLICY_DESCRIPTION) {
        policy.isSystem = true;
        policy.description = BUSINESS_ADMIN_POLICY_DESCRIPTION;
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
    const desired = businessAdminGrantableCodes(new Set(activeActions.map((action) => action.code)));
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
    // Statements for resources that are no longer grantable (a retired or platform resource) are removed: the system policy mirrors the catalogue exactly.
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
