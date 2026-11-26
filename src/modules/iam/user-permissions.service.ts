import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { actorFrom, isSystemScopeActor, isSystemOnlyActor, isSuperAdminActor, withinActiveContext } from '../../common/security/actor';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { isAdministratorRoleName, isBusinessAdministratorRoleName, isSystemProtectedRoleName } from '../../common/security/administrator-roles';
import { matchesSearchTerm } from '../../common/utils/search-text.util';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { User } from '../user/entities/user.entity';
import { UserRole } from '../user-role/entities/user-role.entity';
import { UserInlinePolicy } from './entities/user-inline-policy.entity';
import { RbacScopeService } from './rbac-scope.service';
import {
  UserPermissionKind,
  UserPermissionSortColumn,
  UserPermissionsQueryDto,
} from './dto/user-permissions-query.dto';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { SORT_ORDER, SortOrder } from '../../common/constants/sort.constants';

const TYPE_LABEL: Record<UserPermissionKind, string> = { role: 'Role', inline: 'Inline policy' };
// CCB has no groups or inherited assignment: a role is always assigned directly to the user and an inline
// policy always lives on the user — so these are true labels, not invented metadata.
const ATTACHED_VIA: Record<UserPermissionKind, string> = { role: 'Direct assignment', inline: 'Inline' };

export interface UserPermissionRow {
  /** Unique across both kinds ("role:12" / "inline:5"). */
  key: string;
  kind: UserPermissionKind;
  id: number;
  name: string;
  typeLabel: string;
  attachedVia: string;
  /** Roles only. */
  userCategoryLabel: string | null;
}

const compareText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * "What grants this user access": the roles they hold and, for BUSINESS_ADMIN viewers only, the inline
 * policies attached to them, in ONE searchable / filterable / sortable / paged list (the User Details >
 * Permissions table). A user holds a handful of each, so both sets are read in two small queries and
 * shaped here; the web client sends only the query and renders the returned page.
 *
 * Inline policies are BUSINESS_ADMIN-only everywhere else (UserInlinePolicyController), so this endpoint
 * applies the identical boundary itself: for anyone else they are neither returned nor offered as a
 * type filter option.
 */
@Injectable()
export class UserPermissionsService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(UserRole) private readonly userRoles: Repository<UserRole>,
    @InjectRepository(UserInlinePolicy) private readonly inlinePolicies: Repository<UserInlinePolicy>,
    // The RBAC scope registry (global module, docs/PLATFORM_RBAC.md). Optional so a unit test can build the service without it — absent, only SUPER_ADMIN is a platform role (by its name).
    @Optional() private readonly rbacScope?: RbacScopeService,
  ) {}

  async list(userId: number, query: UserPermissionsQueryDto, actor: AuthenticatedUser) {
    if (!(await this.users.exist({ where: { id: userId } }))) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_FOUND);
    // The two scopes never see each other's accounts: a platform-only administrator sees the permissions of platform administrators only (a business user's account does not exist for it), and
    // everybody else never sees a platform administrator's (docs/PLATFORM_RBAC.md). The super administrator — the one cross-scope identity — sees either.
    const held = await this.userRoles.find({ where: { userId }, relations: { role: true } });
    const isPlatformAccount =
      held.some((row) => isSystemProtectedRoleName(row.role?.roleName)) ||
      (this.rbacScope ? await this.rbacScope.holdsSystemScopeRole(held.map((row) => row.roleId)) : false);
    const viewer = actorFrom(actor);
    if (isSystemOnlyActor(viewer) && !isPlatformAccount) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_FOUND);
    if (!isSystemScopeActor(viewer) && isPlatformAccount) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_FOUND);
    // The super administrator works in ONE area at a time: the permissions of an account of the other area are not shown to it.
    if (!withinActiveContext(viewer, isPlatformAccount ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS)) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_FOUND);
    // The owner's own account (it holds SUPER_ADMIN) exists for a super administrator alone — a SYSTEM_ADMIN is told it does not exist, exactly as UserService.findOne tells it.
    if (!isSuperAdminActor(viewer) && held.some((row) => isAdministratorRoleName(row.role?.roleName))) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_FOUND);

    // Inline policies are the business administrator's everywhere (BUSINESS_ADMIN) — and the super administrator's; a PLATFORM account has none to show (UserInlinePolicyController refuses it).
    const canSeeInline = !isPlatformAccount && (actor.roleNames ?? [actor.roleName]).some((name) => isBusinessAdministratorRoleName(name) || isAdministratorRoleName(name));
    const kinds: UserPermissionKind[] = canSeeInline ? ['role', 'inline'] : ['role'];
    // A type the caller can't see is simply an empty list, never an error that reveals it exists.
    const wanted = query.type ? kinds.filter((kind) => kind === query.type) : kinds;

    const [roleRows, inlineRows] = await Promise.all([
      wanted.includes('role') ? this.loadRoleRows(userId) : Promise.resolve([]),
      wanted.includes('inline') ? this.loadInlineRows(userId) : Promise.resolve([]),
    ]);

    // the same matching as every list search: every word must be found, in any order, in the name, type, how it is attached or the user category
    const matching = [...roleRows, ...inlineRows].filter((row) =>
      matchesSearchTerm(query.search, row.name, row.typeLabel, row.attachedVia, row.userCategoryLabel),
    );

    const sorted = this.sort(matching, query.sortBy, query.sortOrder);
    const { page, limit } = query;
    const totalPages = Math.max(1, Math.ceil(sorted.length / limit));
    const current = Math.min(page, totalPages);

    return {
      items: sorted.slice((current - 1) * limit, current * limit),
      pagination: { page: current, limit, total: sorted.length, totalPages },
      // The "Filter by Type" options come from here, so the client never hardcodes which kinds exist.
      meta: { typeOptions: kinds.map((kind) => ({ value: kind, label: TYPE_LABEL[kind] })) },
    };
  }

  private async loadRoleRows(userId: number): Promise<UserPermissionRow[]> {
    const rows = await this.userRoles.find({
      where: { userId },
      order: { id: SORT_ORDER.ASC },
      relations: { role: { userCategory: true } },
    });
    // A role soft-deleted after it was assigned joins to null and grants nothing — skipped.
    return rows
      .filter((row) => !!row.role)
      .map((row) => ({
        key: `role:${row.role.id}`,
        kind: 'role' as const,
        id: row.role.id,
        name: row.role.roleName,
        typeLabel: TYPE_LABEL.role,
        attachedVia: ATTACHED_VIA.role,
        userCategoryLabel: row.role.userCategory?.label ?? null,
      }));
  }

  private async loadInlineRows(userId: number): Promise<UserPermissionRow[]> {
    const policies = await this.inlinePolicies.find({ where: { userId }, order: { id: SORT_ORDER.ASC } });
    return policies.map((policy) => ({
      key: `inline:${policy.id}`,
      kind: 'inline' as const,
      id: policy.id,
      name: policy.name,
      typeLabel: TYPE_LABEL.inline,
      attachedVia: ATTACHED_VIA.inline,
      userCategoryLabel: null,
    }));
  }

  private sort(rows: UserPermissionRow[], column: UserPermissionSortColumn, order: SortOrder) {
    const sign = order === SORT_ORDER.DESC ? -1 : 1;
    const valueOf = (row: UserPermissionRow) =>
      column === 'type' ? row.typeLabel : column === 'attachedVia' ? row.attachedVia : row.name;
    // Ties fall back to the name (then the key) so the order never jumps between requests.
    return [...rows].sort(
      (a, b) => sign * compareText(valueOf(a), valueOf(b)) || compareText(a.name, b.name) || compareText(a.key, b.key),
    );
  }
}
