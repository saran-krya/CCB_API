import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';
import {
  CreateRolePermissionDto,

} from './dto/create-role-permission.dto';
import { RolePermission } from './entities/role-permission.entity';
import { Role } from '../role/entities/role.entity';
import { SubModule } from '../sub-modules/entities/sub-module.entity';
import { Action } from '../actions/entities/action.entity';
import { PModule } from '../pmodules/entities/pmodule.entity';
import { Screen } from '../screens/entities/screen.entity';
import { SaveRoleWithPermissionsDto } from './dto/save-role-with-permissions.dto';
import { AuditService } from '../../audit/audit.service';
import { ADMINISTRATOR_ROLES, AdministratorRole, isAdministratorRoleName, isReservedRoleName, isSystemManagedRoleName } from '../../common/security/administrator-roles';
import { IamService } from '../iam/iam.service';
import { BUSINESS_APPROVAL_ACTION_CODES } from '../iam/business-approval-actions';
import {
  ADMINISTRATION_SCREEN_CODES,
  ADMINISTRATION_SUB_MODULE_CODES,
  administrationGrantMessage,
  isAdministrationActionCode,
  isSuperAdminPermittedActionCode,
} from '../iam/administration-permissions';
import { Policy } from '../iam/entities/policy.entity';
import { PolicyStatement } from '../iam/entities/policy-statement.entity';
import { RolePolicy } from '../iam/entities/role-policy.entity';
import { RbacScopeService } from '../iam/rbac-scope.service';
import { ACTION_TO_RESOURCE_CODE } from '../iam/resource-catalog';
import { POLICY_EFFECT } from '../iam/iam.constants';
import { MYSQL_ERROR_CODE } from '../../common/constants/database.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';

/**
 * The marker every Policy this editor creates carries in its `description` (prefixed, so the real,
 * human-readable description stays readable in the Policy console too). It is how a role's OWN
 * managed Policy is found again on the next save — NEVER by Policy name (which changes whenever the
 * role is renamed) and NEVER by assuming "the role's first attached Policy" (an administrator may
 * separately attach other Policies to this same role via the IAM console; those must never be
 * touched, renamed or have their statements replaced by this editor). Exactly one managed Policy
 * per role: re-saving replaces its statements wholesale, and deselecting every permission removes
 * the Policy (and its RolePolicy attachment) entirely rather than leaving an empty policy with zero
 * statements, which the Policy engine's own CreatePolicyDto/UpdatePolicyDto never allow.
 */
const MANAGED_POLICY_MARKER = '[role-permissions-editor]';

const managedPolicyName = (roleName: string): string => `${roleName} — Role Permissions`.slice(0, 150);

const managedPolicyDescription = (roleName: string): string =>
  `${MANAGED_POLICY_MARKER} Auto-managed by the Role Permissions editor for role "${roleName}". Its statements are replaced ` +
  'wholesale on every save there — edit this role\'s permissions from Role Permissions, not from the Policy console.';

const isDuplicateKeyError = (err: unknown): boolean =>
  /duplicate entry/i.test(err instanceof Error ? err.message : '') ||
  (err as { code?: string; driverError?: { code?: string } })?.code === MYSQL_ERROR_CODE.DUP_ENTRY ||
  (err as { driverError?: { code?: string } })?.driverError?.code === MYSQL_ERROR_CODE.DUP_ENTRY;

@Injectable()
export class RolePermissionsService {
  private readonly logger = new Logger(RolePermissionsService.name);

  constructor(
    @InjectRepository(RolePermission)
    private readonly rolePermissionRepository: Repository<RolePermission>,

    @InjectRepository(Role)
    private readonly roleRepository: Repository<Role>,

    @InjectRepository(SubModule)
    private readonly subModuleRepository: Repository<SubModule>,

    @InjectRepository(Action)
    private readonly actionRepository: Repository<Action>,

    @InjectRepository(PModule)
    private readonly pModuleRepository: Repository<PModule>,

    @InjectRepository(Screen)
    private readonly screenRepository: Repository<Screen>,

    private readonly dataSource: DataSource,

    private readonly audit: AuditService,

    private readonly iamService: IamService,

    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md). Optional so a unit test can build the service without it — absent, only SUPER_ADMIN is a platform role (by its name).
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) { }

  /**
   * Refuses (400) a permission-tree write that would give a PLATFORM-ONLY permission to any role but SUPER_ADMIN: the permission catalogue, the reading sources' connection and the platform e-mail, and
   * the System Admin sidebar pages that stand for them (administration-permissions.ts; Users, Roles and Policies are business permissions, not among them). `rows` are the
   * tree rows about to be saved for `role`. The tree is a BUSINESS_ADMIN-only route, so this is not about who is asking — it keeps the
   * platform-only permissions out of every ordinary role however the request was put together. SUPER_ADMIN passes.
   */
  private async assertNoAdministrationGrants(role: Pick<Role, 'roleName'>, rows: ReadonlyArray<Pick<RolePermission, 'subModuleId' | 'screenId' | 'actionId'>>): Promise<void> {
    if (isAdministratorRoleName(role.roleName) || rows.length === 0) return;
    const idsOf = (pick: (row: Pick<RolePermission, 'subModuleId' | 'screenId' | 'actionId'>) => number | null | undefined): number[] => [
      ...new Set(rows.map(pick).filter((id): id is number => typeof id === 'number')),
    ];
    const actionIds = idsOf((row) => row.actionId);
    const subModuleIds = idsOf((row) => row.subModuleId);
    const screenIds = idsOf((row) => row.screenId);
    const [actions, subModules, screens] = await Promise.all([
      actionIds.length > 0 ? this.actionRepository.find({ where: { id: In(actionIds) }, select: { id: true, code: true } }) : Promise.resolve([] as Action[]),
      subModuleIds.length > 0 ? this.subModuleRepository.find({ where: { id: In(subModuleIds) }, select: { id: true, code: true } }) : Promise.resolve([] as SubModule[]),
      screenIds.length > 0 ? this.screenRepository.find({ where: { id: In(screenIds) }, select: { id: true, code: true } }) : Promise.resolve([] as Screen[]),
    ]);
    const offending = [
      ...actions.filter((action) => isAdministrationActionCode(action.code)).map((action) => action.code),
      ...subModules.filter((subModule) => ADMINISTRATION_SUB_MODULE_CODES.has(subModule.code)).map((subModule) => subModule.code),
      ...screens.filter((screen) => ADMINISTRATION_SCREEN_CODES.has(screen.code)).map((screen) => screen.code),
    ];
    if (offending.length > 0) throw new BadRequestException(administrationGrantMessage([...new Set(offending)].sort()));
  }

  /** Throws the exact same (403) RoleService.create/update throws for a reserved-SUPER_ADMIN-look-alike `roleName` —
   *  this editor's own create (savePermissions) and rename (updateRolePermissions) paths call it so a look-alike can
   *  never slip past THIS write path even though it never goes through RoleService itself. isReservedRoleName is the
   *  single shared definition (common/security/administrator-roles.ts); a bare no-op for a non-reserved name. */
  private assertNotReservedRoleName(roleName: string | undefined): void {
    if (isReservedRoleName(roleName)) {
      throw new ForbiddenException(`"${roleName}" is a reserved system role name and cannot be used.`);
    }
  }

  /**
   * Translates the tree selection just saved to `role_permissions` above into the REAL grant: a single Policy this
   * method alone owns and fully manages for `role`, attached to it via RolePolicy — the only thing
   * IamService.getActionCodesGrantedByPoliciesForRoles (the live authorization engine) actually reads. Runs inside
   * the SAME transaction as the legacy `role_permissions` write (the caller's open `manager`), so the legacy rows
   * and the real grant always commit — or roll back — together; there is never a moment where one reflects a save
   * the other doesn't.
   *
   * `grantedActionIds`: the actionId of every leaf action row just written with real access (i.e. every entry of
   * the `permissions` array that carries an `actionId` — a bare module/sub-module/screen row with no actionId is
   * nav-visibility-only in the legacy tree and was never a real capability, so it grants nothing here either).
   *
   * SUPER_ADMIN (and any other administrator role) is skipped entirely: its real access already comes from the
   * boot-time system Policy (IamService.ensureAdminPolicyGrants), which this method must never duplicate or
   * interfere with — and IamService.validateStatements refuses the USER/ROLE resources this role's tree legitimately
   * includes for ANY policy, managed or not (they are SUPER_ADMIN's alone — see administration-permissions.ts).
   *
   * Finding "this role's managed Policy" again on a later save is done by a MARKER in the Policy's own description
   * (MANAGED_POLICY_MARKER), never by name (which must change whenever the role is renamed) and never by assuming
   * "the role's only/first attached Policy" — an administrator may separately attach other Policies to this same
   * role from the IAM console, and those must never be touched by this editor.
   */
  private async syncManagedPolicyForRole(
    manager: EntityManager,
    role: Pick<Role, 'id' | 'roleName'>,
    grantedActionIds: readonly number[],
    actorId?: number,
  ): Promise<void> {
    // SUPER_ADMIN (the only administrator role) is granted everything it may hold through its own boot-time system
    // Policy — this editor's tree is shown to it purely for visibility/consistency and must never create a second,
    // competing Policy for it (nor could it: USER/ROLE are refused by validateStatements for every other policy).
    // ...and the same for the other system-managed role: BUSINESS_ADMIN's system policy (BusinessAdminProvisioningService) is its only policy.
    if (isAdministratorRoleName(role.roleName) || isSystemManagedRoleName(role.roleName)) return;

    const policyRepo = manager.getRepository(Policy);
    const statementRepo = manager.getRepository(PolicyStatement);
    const rolePolicyRepo = manager.getRepository(RolePolicy);

    // This role's own managed Policy, if this editor has ever saved one for it before — found by the marker in its
    // description, never by name or by "first attached", so an administrator's own separately-attached Policies on
    // this same role are never touched, renamed, or have their statements replaced.
    const attachments = await rolePolicyRepo.find({ where: { roleId: role.id }, relations: { policy: true } });
    const existing = attachments.find((attachment) => attachment.policy?.description?.startsWith(MANAGED_POLICY_MARKER));

    const uniqueActionIds = [...new Set(grantedActionIds)];
    const grantedActions = uniqueActionIds.length > 0
      ? await this.actionRepository.find({ where: { id: In(uniqueActionIds) }, select: { id: true, code: true } })
      : [];

    // Group the granted Action codes by the Resource they belong to (resource-catalog.ts's own, already-reviewed
    // mapping — the exact mapping the Policy editor itself uses, so a selection made here means exactly what the
    // same selection would mean if made there). A code with no Resource mapping is one of the five deliberately
    // nav-only codes (VIEW_POLICY, ...) — never reachable from this non-SUPER_ADMIN tree in practice (Policy/Resource
    // administration is excluded from it), but skipped defensively rather than crashing the save if it ever is.
    const codesByResource = new Map<string, Set<string>>();
    for (const action of grantedActions) {
      const resourceCode = ACTION_TO_RESOURCE_CODE[action.code];
      if (!resourceCode) continue;
      if (!codesByResource.has(resourceCode)) codesByResource.set(resourceCode, new Set());
      codesByResource.get(resourceCode)!.add(action.code);
    }

    if (codesByResource.size === 0) {
      // Nothing is actually granted any more — remove the managed Policy entirely (deny-by-default), rather than
      // leave a zero-statement Policy behind: the Policy engine's own CreatePolicyDto/UpdatePolicyDto never allow
      // one, and an empty Policy left attached would be a dead row implying a grant that isn't there.
      if (existing?.policy) {
        await statementRepo.delete({ policyId: existing.policy.id });
        await rolePolicyRepo.delete({ id: existing.id });
        await policyRepo.softRemove(existing.policy);
        await this.audit.record(
          { moduleName: AUDIT_MODULE.POLICIES, entityId: existing.policy.id, action: AUDIT_ACTION.DELETE, oldValue: { roleId: role.id, roleName: role.roleName }, performedBy: actorId },
          manager,
        );
      }
      return;
    }

    const statementsInput = [...codesByResource.entries()].map(([resourceCode, codes]) => ({ resourceCode, actionCodes: [...codes] }));
    // Re-validates against the real Resource/Action catalog (unknown codes, administration resources, cross-resource
    // mismatches) — the exact same check every other Policy write in the system goes through, never trusted as
    // already-safe just because it came from this editor's own tree.
    const resolved = await this.iamService.validateStatements(statementsInput);

    try {
      if (existing?.policy) {
        existing.policy.name = managedPolicyName(role.roleName);
        existing.policy.description = managedPolicyDescription(role.roleName);
        await policyRepo.save(existing.policy);

        await statementRepo.delete({ policyId: existing.policy.id });
        await statementRepo.save(
          resolved.map((s) => statementRepo.create({ policyId: existing.policy!.id, resourceId: s.resourceId, effect: POLICY_EFFECT.ALLOW, actions: s.actions })),
        );

        await this.audit.record(
          { moduleName: AUDIT_MODULE.POLICIES, entityId: existing.policy.id, action: AUDIT_ACTION.UPDATE, newValue: { roleId: role.id, roleName: role.roleName, statements: statementsInput }, performedBy: actorId },
          manager,
        );
      } else {
        const policy = await policyRepo.save(
          policyRepo.create({ name: managedPolicyName(role.roleName), description: managedPolicyDescription(role.roleName), isSystem: false }),
        );
        await statementRepo.save(
          resolved.map((s) => statementRepo.create({ policyId: policy.id, resourceId: s.resourceId, effect: POLICY_EFFECT.ALLOW, actions: s.actions })),
        );
        await rolePolicyRepo.save(rolePolicyRepo.create({ roleId: role.id, policyId: policy.id }));

        await this.audit.record(
          { moduleName: AUDIT_MODULE.POLICIES, entityId: policy.id, action: AUDIT_ACTION.CREATE, newValue: { roleId: role.id, roleName: role.roleName, statements: statementsInput }, performedBy: actorId },
          manager,
        );
      }
    } catch (err) {
      if (isDuplicateKeyError(err)) {
        throw new ConflictException(
          `Could not save this role's permissions — a Policy named "${managedPolicyName(role.roleName)}" already exists. Rename or remove the conflicting Policy in the IAM console and try again.`,
        );
      }
      throw err;
    }
  }

  /** The legacy permission-tree editor (RolePermissionsController) is the BUSINESS administrator's — it edits the business's roles. The platform role (SUPER_ADMIN) is not found through
   *  it: nobody edits it here (404, like every other lookup of it that a viewer may not make). Takes nothing for a missing role (callers already 404 on that). */
  private async assertNotPlatformRole(role: Pick<Role, 'id' | 'roleName'> | null | undefined): Promise<void> {
    if (!role) return;
    // ...any platform role: SUPER_ADMIN by its exact name, every other one by the scope registry (docs/PLATFORM_RBAC.md).
    if (isAdministratorRoleName(role.roleName) || (this.rbacScope && (await this.rbacScope.isSystemScopeRoleId(role.id)))) throw new NotFoundException(ERROR_MESSAGES.ROLE_NOT_FOUND);
  }

  async create(dto: CreateRolePermissionDto) {
    const role = await this.roleRepository.findOne({
      where: { id: dto.roleId },
    });

    if (!role) {
      throw new NotFoundException(
        ERROR_MESSAGES.ROLE_NOT_FOUND,
      );
    }
    await this.assertNotPlatformRole(role);

    const subModule =
      await this.subModuleRepository.findOne({
        where: {
          id: dto.subModuleId,
        },
      });

    if (!subModule) {
      throw new NotFoundException(
        ERROR_MESSAGES.SUB_MODULE_NOT_FOUND,
      );
    }

    const action =
      await this.actionRepository.findOne({
        where: {
          id: dto.actionId,
        },
      });

    if (!action) {
      throw new NotFoundException(
        ERROR_MESSAGES.ACTION_NOT_FOUND,
      );
    }

    await this.assertNoAdministrationGrants(role, [{ subModuleId: dto.subModuleId, screenId: undefined, actionId: dto.actionId }]);

    const exists =
      await this.rolePermissionRepository.findOne({
        where: {
          roleId: dto.roleId,
          subModuleId: dto.subModuleId,
          actionId: dto.actionId,
        },
      });

    if (exists) {
      throw new ConflictException(
        'Permission already exists',
      );
    }

    const permission =
      this.rolePermissionRepository.create(dto);

    return this.rolePermissionRepository.save(
      permission,
    );
  }

  async savePermissions(
    dto: SaveRoleWithPermissionsDto,
    actorId?: number,
  ) {
    // Before any write: the same homoglyph-resistant reserved-name check RoleService.create enforces on the
    // primary Roles screen — this editor creates a Role row directly (see the transaction below), rather than
    // calling RoleService.create itself (its DTO has no canBeFieldInspector field yet, and its own transaction
    // would nest awkwardly with this one), so it must apply the identical guard itself rather than skip it.
    this.assertNotReservedRoleName(dto.roleName);

    return this.dataSource.transaction(async (manager) => {
    const roleRepo = manager.getRepository(Role);
    const rolePermissionRepo = manager.getRepository(RolePermission);

    const existingRole =
      await roleRepo.findOne({
        where: {
          roleName: dto.roleName,
        },
      });

    if (existingRole) {
      throw new ConflictException(
        ERROR_MESSAGES.ROLE_ALREADY_EXISTS,
      );
    }

    const role =
      await roleRepo.save(
        roleRepo.create({
          roleName: dto.roleName,
          roleDescription:
            dto.roleDescription,
          userCategoryId:
            dto.userCategoryId,
          canBeReportingManager:
            dto.canBeReportingManager ??
            false,
          canBeFieldInspector:
            dto.canBeFieldInspector ??
            false,
        }),
      );

    await rolePermissionRepo.delete({
      roleId: role.id,
    });

    const permissions: RolePermission[] =
      [];

    for (const module of dto.screenPermissionList ?? []) {
      const hasSubModules = module.subModule && module.subModule.length > 0;
      const hasDirectScreens = module.screens && module.screens.length > 0;

      if (module.hasAccess && !hasSubModules && !hasDirectScreens) {
        permissions.push(
          rolePermissionRepo.create({ roleId: role.id, moduleId: module.moduleId }),
        );
      }

      for (const subModule of module.subModule ?? []) {
        if (subModule.hasAccess && (!subModule.screens || subModule.screens.length === 0)) {
          permissions.push(
            rolePermissionRepo.create({
              roleId: role.id,
              moduleId: module.moduleId,
              subModuleId: subModule.subModuleId,
            }),
          );
        }

        for (const screen of subModule.screens ?? []) {
          if (screen.hasAccess && (!screen.actions || screen.actions.length === 0)) {
            permissions.push(
              rolePermissionRepo.create({
                roleId: role.id,
                moduleId: module.moduleId,
                subModuleId: subModule.subModuleId,
                screenId: screen.screenId,
              }),
            );
          }

          for (const action of screen.actions ?? []) {
            if (action.hasAccess) {
              permissions.push(
                rolePermissionRepo.create({
                  roleId: role.id,
                  moduleId: module.moduleId,
                  subModuleId: subModule.subModuleId,
                  screenId: screen.screenId,
                  actionId: action.actionId,
                }),
              );
            }

            for (const child of action.children ?? []) {
              if (!child.hasAccess) continue;
              permissions.push(
                rolePermissionRepo.create({
                  roleId: role.id,
                  moduleId: module.moduleId,
                  subModuleId: subModule.subModuleId,
                  screenId: screen.screenId,
                  actionId: child.actionId,
                }),
              );
            }
          }
        }
      }

      for (const screen of module.screens ?? []) {
        if (screen.hasAccess && (!screen.actions || screen.actions.length === 0)) {
          permissions.push(
            rolePermissionRepo.create({
              roleId: role.id,
              moduleId: module.moduleId,
              screenId: screen.screenId,
            }),
          );
        }

        for (const action of screen.actions ?? []) {
          if (action.hasAccess) {
            permissions.push(
              rolePermissionRepo.create({
                roleId: role.id,
                moduleId: module.moduleId,
                screenId: screen.screenId,
                actionId: action.actionId,
              }),
            );
          }

          for (const child of action.children ?? []) {
            if (!child.hasAccess) continue;
            permissions.push(
              rolePermissionRepo.create({
                roleId: role.id,
                moduleId: module.moduleId,
                screenId: screen.screenId,
                actionId: child.actionId,
              }),
            );
          }
        }
      }
    }

    await this.assertNoAdministrationGrants(role, permissions);

    if (permissions.length > 0) {
      await rolePermissionRepo.save(
        permissions,
      );
    }

    // THE REAL GRANT: translates the same selection just written above (for the read-only tree/menu display) into
    // actual access through the live authorization engine — a Policy this method owns, attached to the role via
    // RolePolicy. Same transaction as the legacy rows above, so the two can never go out of sync with each other.
    await this.syncManagedPolicyForRole(
      manager,
      role,
      permissions.filter((p): p is RolePermission & { actionId: number } => p.actionId != null).map((p) => p.actionId),
      actorId,
    );

    // Audited inside the SAME transaction as the role + permission rows above — a thrown error
    // anywhere before this point rolls back the whole transaction, so this call only ever runs
    // after the role/permissions are actually committed-pending (never a misleading success log for
    // a save that didn't happen). oldValue is omitted: this is a brand-new role, so there is no
    // prior permission state to record.
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.ROLE_PERMISSIONS,
        entityId: role.id,
        action: AUDIT_ACTION.CREATE,
        newValue: { roleId: role.id, roleName: role.roleName, grantedCount: permissions.length },
        performedBy: actorId,
      },
      manager,
    );

    return {
      message:
        'Role and permissions saved successfully',
      roleId: role.id,
      count:
        permissions.length,
    };
    });
  }

  async getUserPermissions(roleId: number) {
    const tree = await this.getPermissionTree(roleId);

    const pruned = tree.screenPermissionList
      .filter((module) => module.hasAccess)
      .map((module) => ({
        ...module,

        subModule: module.subModule
          .filter((sub) => sub.hasAccess)
          .map((sub) => ({
            ...sub,
            screens: sub.screens
              .filter((screen) => screen.hasAccess)
              .map((screen) => ({
                ...screen,
                actions: screen.actions
                  .filter((action) => action.hasAccess)
                  .map((action) => ({
                    ...action,
                    children: (action.children ?? []).filter((c) => c.hasAccess),
                  })),
              })),
          })),

        screens: module.screens
          .filter((screen) => screen.hasAccess)
          .map((screen) => ({
            ...screen,
            actions: screen.actions
              .filter((action) => action.hasAccess)
              .map((action) => ({
                ...action,
                children: (action.children ?? []).filter((c) => c.hasAccess),
              })),
          })),
      }));

    return pruned;
  }

  async getAllMenus() {
    const tree = await this.getPermissionTree();

    const grantAll = (screen: { hasAccess: boolean; actions: { hasAccess: boolean }[] }) => ({
      ...screen,
      hasAccess: true,
      actions: screen.actions.map((action) => ({ ...action, hasAccess: true })),
    });

    return tree.screenPermissionList.map((module) => ({
      ...module,
      hasAccess: true,

      subModule: module.subModule.map((sub) => ({
        ...sub,
        hasAccess: true,
        screens: sub.screens.map(grantAll),
      })),

      screens: module.screens.map(grantAll),
    }));
  }

  /**
   * IAM migration (Role -> Policy -> Resource -> Action) — FULL CUTOVER (post AddIamPolicyBackfill).
   * This is now the ONLY authorization source: every role's access is resolved exclusively through
   * its attached Policies' Allow statements. Legacy `role_permissions` rows are never consulted here
   * again, for ANY role, including a role with zero attached Policies — zero Policies resolves to
   * zero granted actions (deny-by-default), never a fallback read of the old table. This is
   * deliberate: an OR/fallback to legacy grants would let a stale RolePermission row silently
   * override a Policy revocation, which is exactly the "one clear source of truth" requirement this
   * migration exists to satisfy. `role_permissions` rows are kept in the table as historical/rollback
   * data only (see AddIamPolicyBackfill's down()) — they are inert for every live authorization check
   * (this method, rolesHaveAction and PermissionGuard) from this point on. The three roles that had
   * zero actionable legacy grants to begin with (Technical: no rows at all; user01/user02: a single
   * bare module-level row with a null actionId, which this method's old legacy branch could never
   * have matched anyway since it always joined on a non-null actionId) needed no backfill — zero
   * attached Policies is already their exact equivalent. Their module-level nav-visibility flag is
   * unaffected: getPermissionTree() reads role_permissions directly and is a wholly separate code
   * path from this method, untouched by this cutover.
   */
  async roleHasAction(roleId: number, actionCode: string): Promise<boolean> {
    return this.iamService.roleHasActionViaPolicy(roleId, actionCode);
  }

  /** True iff ANY of `roleIds` — or the user's own inline policies, when `userId` is given — grants
   *  `actionCode`: the check for a USER, who may hold several roles: PermissionGuard and every
   *  service-level permission check pass the user's LIVE role set (principal.roleIds, resolved per
   *  request by JwtStrategy), never a single role, plus the authenticated user's id. Same Policy-only
   *  resolution as roleHasAction; see IamService.getActionCodesGrantedByPoliciesForRoles for the
   *  exact additive-union semantics. roleHasAction stays for ROLE-keyed questions (e.g. "does this
   *  configured approver role hold the approve code"), never for authorizing a user's own request. */
  async rolesHaveAction(roleIds: number[], actionCode: string, userId?: number): Promise<boolean> {
    return this.iamService.rolesHaveActionViaPolicy(roleIds, actionCode, userId);
  }

  /** True iff ANY of `roleIds` (or the user's own inline policies) grants ANY of `actionCodes` — the
   *  whole set resolved once, not once per code, so a route listing several codes costs the same three
   *  queries as one listing a single code. Nothing is cached across requests: a revoked grant stops
   *  counting on the very next call. */
  async rolesHaveAnyAction(roleIds: number[], actionCodes: string[], userId?: number): Promise<boolean> {
    const granted = await this.iamService.getActionCodesGrantedByPoliciesForRoles(roleIds, userId);
    return actionCodes.some((code) => granted.has(code));
  }

  /** The full set of Action codes a role actually holds via its attached Policies — same resolution
   *  path as roleHasAction/PermissionGuard (IamService.getActionCodesGrantedByPolicies), just
   *  returning every granted code at once instead of checking one. */
  async getMyActionCodes(roleId: number): Promise<string[]> {
    const codes = await this.iamService.getActionCodesGrantedByPolicies(roleId);
    return [...codes];
  }

  /** The UNION of Action codes granted across all of `roleIds` (plus the user's own inline policies,
   *  when `userId` is given) — what `GET /auth/me/actions` returns for the principal's live role set,
   *  so the frontend can drive Policy-based sidebar visibility from the exact same source of truth
   *  the backend's own authorization guard uses (never the legacy role_permissions tree). Empty for
   *  an empty role set with no user. */
  async getMyActionCodesForRoles(roleIds: number[], userId?: number): Promise<string[]> {
    const codes = await this.iamService.getActionCodesGrantedByPoliciesForRoles(roleIds, userId);
    return [...codes];
  }

  /** Ids of every role that may be configured as an approver of a workflow whose approve code(s) are `actionCodes`
   *  — the Policy-based eligibility predicate (IamService.getRoleIdsHoldingAnyAction), never the legacy
   *  `role_permissions` table. SUPER_ADMIN is never among them. */
  async getRoleIdsHoldingAnyAction(actionCodes: string[]): Promise<number[]> {
    return this.iamService.getRoleIdsHoldingAnyAction(actionCodes);
  }

  /** True iff ANY of `roleIds` is an administrator role — SUPER_ADMIN, the system-administration role that never
   *  acts as a business approver (see business-approval-actions.ts). */
  async anyRoleIsAdministrator(roleIds: number[]): Promise<boolean> {
    return this.iamService.holdsAdministratorRole(roleIds);
  }

  /** Keeps SUPER_ADMIN — the owner, the one cross-scope administrator — granted the active actions of its PERMITTED set in the legacy permission tree, on every
   *  boot (fresh install and every restart). Nothing else is touched: every other role is created and managed
   *  dynamically, so no other role name is looked up, assumed or auto-granted here. SUPER_ADMIN never
   *  receives a business-approval action (the same rule the Policy model applies in IamService.ensureAdminPolicyGrants).
   *  The tree decides no authorization any more (only Policies do); it still feeds the navigation tree. Idempotent: an
   *  existing grant row is never touched or duplicated. */
  async ensureAdminGrants(): Promise<void> {
    // The administrator role of this installation (SUPER_ADMIN); ensureGrantsFor returns at once when the role row does not exist.
    for (const roleName of ADMINISTRATOR_ROLES) {
      await this.ensureGrantsFor(roleName);
    }
  }

  /** The body of ensureAdminGrants for ONE administrator role. */
  private async ensureGrantsFor(roleName: AdministratorRole): Promise<void> {
    // Exact name only: the database also matches look-alikes ("SÜPER_ADMIN") case- and accent-insensitively.
    const superAdmin = (await this.roleRepository.find({ where: { roleName } })).find((role) => role.roleName === roleName);
    if (!superAdmin) return;

    const actions = await this.actionRepository.find({
      where: { isActive: true },
      relations: { screen: { subModule: true, pModule: true } },
    });

    for (const action of actions) {
      try {
        // SUPER_ADMIN administers both areas: it is granted the actions of its permitted set (administration-permissions.ts — every action but the business approvals), exactly as the Policy model
        // does in IamService.ensureAdminPolicyGrants.
        if (BUSINESS_APPROVAL_ACTION_CODES.has(action.code) || !isSuperAdminPermittedActionCode(action.code)) continue;

        const screen = action.screen;
        if (!screen) continue;

        const moduleId = screen.subModule?.pModuleId ?? screen.pModuleId;
        if (!moduleId) continue;

        const exists = await this.rolePermissionRepository.findOne({
          where: { roleId: superAdmin.id, actionId: action.id },
        });
        if (exists) continue;

        const grant = this.rolePermissionRepository.create({
          roleId: superAdmin.id,
          moduleId,
          subModuleId: screen.subModuleId ?? null,
          screenId: screen.id,
          actionId: action.id,
        });
        await this.rolePermissionRepository.save(grant);
      } catch (err) {
        this.logger.error(`Failed to grant action "${action.code}" to role "${superAdmin.roleName}" — skipping`, err as Error);
      }
    }

    await this.ensureLeafModuleGrants([superAdmin]);
  }

  private async ensureLeafModuleGrants(adminRoles: Role[]): Promise<void> {
    const modules = await this.pModuleRepository.find({ where: { isActive: true } });
    const subModules = await this.subModuleRepository.find({ where: { isActive: true } });
    const screens = await this.screenRepository.find({ where: { isActive: true } });

    const subModulesWithScreens = new Set(screens.map((s) => s.subModuleId).filter(Boolean));
    const modulesWithScreens = new Set(screens.map((s) => s.pModuleId).filter(Boolean));
    const modulesWithSubModules = new Set(subModules.map((s) => s.pModuleId));

    for (const role of adminRoles) {
      for (const module of modules) {
        try {
          if (modulesWithScreens.has(module.id) || modulesWithSubModules.has(module.id)) continue;

          const exists = await this.rolePermissionRepository.findOne({
            where: {
              roleId: role.id,
              moduleId: module.id,
              subModuleId: IsNull(),
              screenId: IsNull(),
            },
          });
          if (exists) continue;

          const grant = this.rolePermissionRepository.create({
            roleId: role.id,
            moduleId: module.id,
          });
          await this.rolePermissionRepository.save(grant);
        } catch (err) {
          this.logger.error(`Failed to grant leaf module "${module.code}" to role "${role.roleName}" — skipping`, err as Error);
        }
      }

      for (const subModule of subModules) {
        try {
          if (subModulesWithScreens.has(subModule.id)) continue;

          const exists = await this.rolePermissionRepository.findOne({
            where: {
              roleId: role.id,
              subModuleId: subModule.id,
              screenId: IsNull(),
            },
          });
          if (exists) continue;

          const grant = this.rolePermissionRepository.create({
            roleId: role.id,
            moduleId: subModule.pModuleId,
            subModuleId: subModule.id,
          });
          await this.rolePermissionRepository.save(grant);
        } catch (err) {
          this.logger.error(`Failed to grant leaf sub-module "${subModule.code}" to role "${role.roleName}" — skipping`, err as Error);
        }
      }
    }
  }

  /**
   * The module / sub-module / screen / action tree with `hasAccess` per row for `roleId` (none when omitted).
   *
   * `forEditing` is the tree the permission EDITOR shows (GET /role-permissions/tree and /role/:roleId): it leaves out the administration
   * console's pages and permissions (administration-permissions.ts) for every role but SUPER_ADMIN — and for a role still being created —
   * so they cannot be ticked. EVERY OTHER reader must get the whole structure: getAllMenus() is the static navigation catalog
   * (GET /auth/me/nav-catalog) that every staff session builds its menu, its breadcrumbs and its links from (the Users and Roles lists resolve their
   * detail and create routes through it), and getUserPermissions() a role's own legacy permissions. Neither decides authorization, and removing the
   * System Admin pages from them would remove those pages from every menu and break every link built from the catalog.
   */
  async getPermissionTree(roleId?: number, options: { forEditing?: boolean } = {}) {
    const role = roleId
      ? await this.roleRepository.findOne({ where: { id: roleId } })
      : null;
    // The EDITOR's read of a role is the business administrator's: the platform role (SUPER_ADMIN) is not found through it.
    if (options.forEditing) await this.assertNotPlatformRole(role);

    // isActive: false is how a module/sub-module/screen/action is retired from the Roles &
    // Permissions UI without breaking any already-granted role or any backend @Permission(...)
    // check still referencing it by code — roleHasAction() and the guard both key off actionId/
    // code alone, never isActive, so an existing grant keeps working exactly as before; it simply
    // stops being independently manageable/visible in this tree going forward.
    const modules = await this.pModuleRepository.find({
      where: { isActive: true },
      order: { displayOrder: SORT_ORDER.ASC },
    });
    // The EDITOR's tree (forEditing) leaves out the administration console's pages and permissions (administration-permissions.ts) for any
    // role but SUPER_ADMIN, and for a role still being created (no role yet), so they cannot be ticked at all. Every other reader gets everything.
    const showAdministration = !options.forEditing || isAdministratorRoleName(role?.roleName);
    const subModules = (await this.subModuleRepository.find({ where: { isActive: true } })).filter((subModule) => showAdministration || !ADMINISTRATION_SUB_MODULE_CODES.has(subModule.code));
    const screens = (await this.screenRepository.find({ where: { isActive: true } })).filter((screen) => showAdministration || !ADMINISTRATION_SCREEN_CODES.has(screen.code));
    const actions = (await this.actionRepository.find({ where: { isActive: true } })).filter((action) => showAdministration || !isAdministrationActionCode(action.code));

    const permissions = roleId
      ? await this.rolePermissionRepository.find({ where: { roleId } })
      : [];

    const buildActions = (screenId: number) =>
      actions
        .filter((a) => a.screenId === screenId && a.parentActionId == null)
        .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0))
        .map((a) => ({
          actionId: a.id,
          actionName: a.name,
          code: a.code,
          displayOrder: a.displayOrder,
          hasAccess: permissions.some((p) => p.actionId === a.id),
          children: actions
            .filter((c) => c.parentActionId === a.id)
            .sort((c1, c2) => (c1.displayOrder ?? 0) - (c2.displayOrder ?? 0))
            .map((c) => ({
              actionId: c.id,
              actionName: c.name,
              code: c.code,
              displayOrder: c.displayOrder,
              hasAccess: permissions.some((p) => p.actionId === c.id),
            })),
        }));

    const buildScreen = (screen: typeof screens[0]) => ({
      screenId: screen.id,
      code: screen.code,
      screenName: screen.name,
      url: screen.url,
      hasAccess: permissions.some((p) => p.screenId === screen.id),
      actions: buildActions(screen.id),
    });

    const result = {
      roleId: role?.id ?? null,
      roleName: role?.roleName ?? null,
      roleDescription: role?.roleDescription ?? null,
      userCategoryId: role?.userCategoryId ?? null,
      canBeReportingManager: role?.canBeReportingManager ?? false,
      canBeFieldInspector: role?.canBeFieldInspector ?? false,
      // The system-managed role can't be renamed (see updateRolePermissions) — the edit form locks the field from this.
      isSystem: isAdministratorRoleName(role?.roleName) || isSystemManagedRoleName(role?.roleName),
      userId: 0,

      screenPermissionList: modules.map((module) => ({
        moduleId: module.id,
        moduleName: module.moduleName,
        displayOrder: module.displayOrder,
        icon: module.icon,
        url: module.url,
        code: module.code,
        hasAccess: permissions.some((p) => p.moduleId === module.id),

        subModule: subModules
          .filter((s) => s.pModuleId === module.id)
          .map((subModule) => ({
            subModuleId: subModule.id,
            code: subModule.code,
            subModuleName: subModule.name,
            icon: subModule.icon,
            url: subModule.url,
            displayOrder: subModule.displayOrder,
            addFlag: false,
            hasAccess: permissions.some((p) => p.subModuleId === subModule.id),
            screens: screens
              .filter((s) => s.subModuleId === subModule.id)
              .map(buildScreen),
            fields: [],
          })),

        screens: screens
          .filter((s) => s.pModuleId === module.id)
          .map(buildScreen),
      })),
    };

    return result;
  }

  async updateRolePermissions(
    roleId: number,
    dto: SaveRoleWithPermissionsDto,
    actorId?: number,
  ) {
    return this.dataSource.transaction(async (manager) => {
    const roleRepo = manager.getRepository(Role);
    const rolePermissionRepo = manager.getRepository(RolePermission);

    const role =
      await roleRepo.findOne({
        where: { id: roleId },
      });

    if (!role) {
      throw new NotFoundException(
        ERROR_MESSAGES.ROLE_NOT_FOUND,
      );
    }
    // The tree editor is the business administrator's: a platform role is not edited through it by anyone.
    await this.assertNotPlatformRole(role);
    // The predefined, system-managed roles (BUSINESS_ADMIN here; SYSTEM_ADMIN is a platform role and was refused above) are provisioned from the catalogue on every start: their name, description and
    // permissions are not edited through the tree — RoleService.update refuses the same rename, and a renamed BUSINESS_ADMIN would stop matching every exact-name rule (and be provisioned a second time).
    if (isSystemManagedRoleName(role.roleName)) {
      throw new ConflictException(`${role.roleName} is a system-managed role: its name and permissions are maintained by the system and cannot be changed here.`);
    }

    // The SUPER_ADMIN role is matched by name by the system-policy reconciliation (ensureAdminPolicyGrants/ensureAdminGrants, iam.service.ts) — an
    // edit that renamed it away would silently strand the system with no role either mechanism
    // recognizes as root, on this role's very next grant-reconciliation pass or guard check.
    if (isAdministratorRoleName(role.roleName) && dto.roleName !== role.roleName) {
      throw new ConflictException(
        `${role.roleName}'s role name is relied on throughout the system and cannot be changed.`,
      );
    }

    // ...and the mirror image: an ORDINARY role (this one is not SUPER_ADMIN, or the branch above would already
    // have thrown) can never be renamed INTO SUPER_ADMIN or a Unicode look-alike of it — the same homoglyph-resistant
    // guard RoleService.update applies on the primary Roles screen, reused here (isReservedRoleName) rather than
    // skipped just because this write path creates/updates the Role row directly instead of calling RoleService.
    if (dto.roleName !== role.roleName) {
      this.assertNotReservedRoleName(dto.roleName);
    }

    // Captured BEFORE the delete below, as the audit's oldValue — action codes only (not full
    // RolePermission rows with their internal ids), so the audit log reads as "which actions this
    // role could do before" rather than opaque foreign-key numbers.
    const previousActionCodes = await rolePermissionRepo
      .createQueryBuilder('rp')
      .innerJoin(Action, 'a', 'a.id = rp.actionId')
      .where('rp.roleId = :roleId', { roleId })
      .select('a.code', 'code')
      .getRawMany<{ code: string }>()
      .then((rows) => rows.map((r) => r.code));

    Object.assign(role, {
      roleName: dto.roleName,
      roleDescription:
        dto.roleDescription,
      userCategoryId:
        dto.userCategoryId,
      canBeReportingManager:
        dto.canBeReportingManager,
      canBeFieldInspector:
        dto.canBeFieldInspector,
    });

    await roleRepo.save(role);

    await rolePermissionRepo.delete({
      roleId,
    });

    const permissions: RolePermission[] =
      [];

    for (const module of dto.screenPermissionList ?? []) {
      const hasSubModules = module.subModule && module.subModule.length > 0;
      const hasDirectScreens = module.screens && module.screens.length > 0;

      if (module.hasAccess && !hasSubModules && !hasDirectScreens) {
        permissions.push(
          rolePermissionRepo.create({ roleId, moduleId: module.moduleId }),
        );
      }

      for (const subModule of module.subModule ?? []) {
        if (subModule.hasAccess && (!subModule.screens || subModule.screens.length === 0)) {
          permissions.push(
            rolePermissionRepo.create({
              roleId,
              moduleId: module.moduleId,
              subModuleId: subModule.subModuleId,
            }),
          );
        }

        for (const screen of subModule.screens ?? []) {
          if (screen.hasAccess && (!screen.actions || screen.actions.length === 0)) {
            permissions.push(
              rolePermissionRepo.create({
                roleId,
                moduleId: module.moduleId,
                subModuleId: subModule.subModuleId,
                screenId: screen.screenId,
              }),
            );
          }

          for (const action of screen.actions ?? []) {
            if (action.hasAccess) {
              permissions.push(
                rolePermissionRepo.create({
                  roleId,
                  moduleId: module.moduleId,
                  subModuleId: subModule.subModuleId,
                  screenId: screen.screenId,
                  actionId: action.actionId,
                }),
              );
            }

            for (const child of action.children ?? []) {
              if (!child.hasAccess) continue;
              permissions.push(
                rolePermissionRepo.create({
                  roleId,
                  moduleId: module.moduleId,
                  subModuleId: subModule.subModuleId,
                  screenId: screen.screenId,
                  actionId: child.actionId,
                }),
              );
            }
          }
        }
      }

      for (const screen of module.screens ?? []) {
        if (screen.hasAccess && (!screen.actions || screen.actions.length === 0)) {
          permissions.push(
            rolePermissionRepo.create({
              roleId,
              moduleId: module.moduleId,
              screenId: screen.screenId,
            }),
          );
        }

        for (const action of screen.actions ?? []) {
          if (action.hasAccess) {
            permissions.push(
              rolePermissionRepo.create({
                roleId,
                moduleId: module.moduleId,
                screenId: screen.screenId,
                actionId: action.actionId,
              }),
            );
          }

          for (const child of action.children ?? []) {
            if (!child.hasAccess) continue;
            permissions.push(
              rolePermissionRepo.create({
                roleId,
                moduleId: module.moduleId,
                screenId: screen.screenId,
                actionId: child.actionId,
              }),
            );
          }
        }
      }
    }

    await this.assertNoAdministrationGrants(role, permissions);

    if (permissions.length > 0) {
      await rolePermissionRepo.save(
        permissions,
      );
    }

    const newActionCodes = await rolePermissionRepo
      .createQueryBuilder('rp')
      .innerJoin(Action, 'a', 'a.id = rp.actionId')
      .where('rp.roleId = :roleId', { roleId })
      .select('a.code', 'code')
      .getRawMany<{ code: string }>()
      .then((rows) => rows.map((r) => r.code));

    // THE REAL GRANT — see savePermissions' identical call for the full explanation. A re-save that deselects a
    // permission previously granted correctly REMOVES it here too: syncManagedPolicyForRole always replaces the
    // managed Policy's statements wholesale (or removes the Policy entirely once nothing is left), it never merges
    // onto whatever was there before.
    await this.syncManagedPolicyForRole(
      manager,
      role,
      permissions.filter((p): p is RolePermission & { actionId: number } => p.actionId != null).map((p) => p.actionId),
      actorId,
    );

    // Same in-transaction audit guarantee as savePermissions above — only runs after the delete +
    // re-insert above have actually succeeded within this same transaction, so a thrown error
    // anywhere in this method rolls back both the permission change AND this audit row together.
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.ROLE_PERMISSIONS,
        entityId: roleId,
        action: AUDIT_ACTION.UPDATE,
        oldValue: { actionCodes: previousActionCodes },
        newValue: { actionCodes: newActionCodes },
        performedBy: actorId,
      },
      manager,
    );

    return {
      message:
        "Role updated successfully",
      roleId,
      count: permissions.length,
    };
    });
  }
}