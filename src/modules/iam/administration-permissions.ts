import { RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { BUSINESS_APPROVAL_ACTION_CODES } from './business-approval-actions';
import { NAV_ONLY_ACTION_CODES, RESOURCES } from './resource-catalog';

/**
 * PERMISSION SCOPES — which kind of role may hold which permission code (docs/PLATFORM_RBAC.md).
 *
 * CCB has ONE application and TWO RBAC scopes on one installation, administered at THREE levels (common/constants/global.ts):
 *   - the PLATFORM scope (shown to people as "System"): SYSTEM_ADMIN and the other platform roles (Platform Configuration Admin, Infrastructure Admin, Platform Auditor, ... — created by a
 *     platform administrator) administer the PLATFORM: platform overview, system administrators, the system roles and policies, global security, SMTP / infrastructure, system e-mail templates,
 *     system health, platform audit, the permission catalogue, the connection of the integrations and of the meter reading sources;
 *   - the BUSINESS scope: BUSINESS_ADMIN and the business roles it creates (Billing Manager, Finance Officer, ...) administer the BUSINESS: communities, customers, meters, billing,
 *     approvals, business users, business roles and their permissions, business e-mail, reading-source registration and mapping, the business audit trail;
 *   - SUPER_ADMIN — the OWNER of the installation — is the ONE cross-scope role: it is explicitly authorised for the platform, the business and the common permissions (see below).
 * Every permission code belongs to exactly one of three buckets, derived from the resource catalogue (never kept in a second list):
 *   1. PLATFORM codes (ADMINISTRATION_*): the catalogue resources in ADMINISTRATION_RESOURCE_CODES plus the nav-only catalogue code (VIEW_RESOURCE). Only a PLATFORM role or policy may list them;
 *   2. COMMON codes (COMMON_RESOURCE_CODES): the signed-in person's own Account settings, System Attributes, Lookup Values — self-service and system configuration data that neither scope's
 *      roles can do without — and the ROLES and POLICIES of the area the holder administers. Either scope's role or policy may list them. Roles and Policies have no platform twin: the same
 *      codes (VIEW_ROLE, EDIT_POLICY, ...) serve both administration areas and the ACTOR'S scope decides which roles and policies a request reaches (workingScope — SYSTEM_ADMIN: the System
 *      ones, BUSINESS_ADMIN: the Business ones, SUPER_ADMIN: either), never the code;
 *   3. BUSINESS codes: every other code. Only a BUSINESS role or policy may list them.
 * So a platform role (SYSTEM_ADMIN included) can contain only platform and common codes and a business role (BUSINESS_ADMIN included) only business and common codes — which is what makes a platform
 * role grant no access to business APIs or business data, and a business role none to platform APIs or configuration. The ONE exception is SUPER_ADMIN, and it is an exception of IDENTITY, not of
 * scope: the permission resolver recognises the exact, protected SUPER_ADMIN role (never "a platform role", never a name that merely looks like it) and lets it keep every code its system policy
 * lists — the platform, common AND business codes — except the business-approval actions (BUSINESS_APPROVAL_ACTION_CODES), which no administrator performs. SYSTEM_ADMIN and every other platform
 * role stay platform ∪ common; BUSINESS_ADMIN and every other business role stay business ∪ common.
 *
 * How the partition is enforced (all on the server — the web app only hides what the server would refuse):
 *   - IamService.validateStatements — a managed, role-inline or user-inline policy can list only the codes of its own scope (400);
 *   - IamService.attachPolicyToRole / RolePermissionsService (the legacy tree) — a policy / tree row reaches only a role of the scope it belongs to (400);
 *   - IamService.getActionCodesGrantedByPoliciesForRoles — the one place every authorization read passes through — drops from the union of a principal that holds a platform role (SUPER_ADMIN
 *     apart) every code outside the platform and common buckets, and from every other principal every platform code, whichever policy, inline policy or role lists it;
 *   - UserRoleService — one account holds the roles of ONE scope: platform administrators hold platform roles, internal users business roles (SUPER_ADMIN holds SUPER_ADMIN, which is both);
 *   - RoleService / IamService / PolicyAccessService / UserService — a platform-only administrator's lists, reads and writes concern platform accounts, roles and policies only, and a business
 *     administrator's never reach a platform one (a read is a 404, a write a 403); the super administrator works in the scope each request names.
 *
 * The system policies of the three predefined roles are synced directly from the catalogue and never go through those write guards: SUPER_ADMIN's (everything but the approvals), SYSTEM_ADMIN's
 * (platform ∪ common) and BUSINESS_ADMIN's (business ∪ common). Users, Roles and Policies of the business are ordinary delegable BUSINESS permissions that the BUSINESS_ADMIN holds and hands out,
 * bounded by the assignment boundary and the policy scope rule.
 */

/** The catalogue resources that are PLATFORM-only (their every action is a platform permission): the platform administrators, audit trail, configuration and operations; the meter
 *  reading sources' CONNECTIONS (address, credentials, network allow-list, webhook secret, connection tests); and PLATFORM E-MAIL (the system / authentication / account / security templates and
 *  events, the branding and the global defaults). A source's BUSINESS side (READING_SOURCE) and the business e-mail (EMAIL_TEMPLATE) are not here — and neither are Roles and Policies: they are
 *  COMMON (below), one set of codes for both administration areas. */
export const ADMINISTRATION_RESOURCE_CODES: ReadonlySet<string> = new Set<string>([
  'READING_SOURCE_CONNECTION',
  'EMAIL_PLATFORM',
  'PLATFORM_ADMIN',
  'PLATFORM_AUDIT',
  'PLATFORM_CONFIG',
  'PLATFORM_OPERATIONS',
]);

/** Every action code only a PLATFORM role may hold: all of the platform resources' actions, plus the nav-only catalogue code (no resource, because the permission catalogue read is
 *  `@Roles(SUPER_ADMIN)`). */
export const ADMINISTRATION_ACTION_CODES: ReadonlySet<string> = new Set([
  ...RESOURCES.filter((resource) => ADMINISTRATION_RESOURCE_CODES.has(resource.code)).flatMap((resource) => resource.actionCodes),
  ...NAV_ONLY_ACTION_CODES,
]);

/** The COMMON catalogue resources — held by roles of either scope: the signed-in person's OWN account settings (Account — they act only on the caller's own account), the system's
 *  CONFIGURATION DATA (System Attributes, Lookup Values) and the ROLES and POLICIES of the administration area the holder works in (ROLE, POLICY — one set of codes for System and Business
 *  administration, never a platform twin). Roles and Policies grant no reach of their own: every route behind them is confined to the ACTOR'S scope in the service layer (RoleService,
 *  PolicyAccessService, PolicyQueryService, IamService — a role or policy of the other scope is a 404, a write a 403) and bounded by what the author holds itself. */
export const COMMON_RESOURCE_CODES: ReadonlySet<string> = new Set<string>(['ACCOUNT', 'ATTRIBUTE', 'LOV', 'ROLE', 'POLICY']);

/** Kept under its earlier name: the resources, besides the platform-only ones, that a PLATFORM role holds — exactly the common ones (the accounts of the platform administrators are the platform
 *  resource PLATFORM_ADMIN, not the business's Users resource; its roles and policies are the common ROLE / POLICY resources). */
export const SUPER_ADMIN_SHARED_RESOURCE_CODES: ReadonlySet<string> = COMMON_RESOURCE_CODES;

/** Every COMMON action code. */
export const COMMON_ACTION_CODES: ReadonlySet<string> = new Set(RESOURCES.filter((resource) => COMMON_RESOURCE_CODES.has(resource.code)).flatMap((resource) => resource.actionCodes));

/** THE codes a PLATFORM role may hold — SYSTEM_ADMIN and every other platform role: the platform codes plus the common ones. An allow-list derived from the catalogue — a code added to any other
 *  resource is the business's, and no platform role ever receives it. (SUPER_ADMIN is the one identity that holds more: see isSuperAdminPermittedActionCode.) */
export const SYSTEM_SCOPE_PERMITTED_ACTION_CODES: ReadonlySet<string> = new Set([...ADMINISTRATION_ACTION_CODES, ...COMMON_ACTION_CODES]);

/** Same set, under the name of the scope it belongs to. */
export const SYSTEM_SCOPE_ACTION_CODES: ReadonlySet<string> = SYSTEM_SCOPE_PERMITTED_ACTION_CODES;

/** Whether a PLATFORM role (SYSTEM_ADMIN or any other, never SUPER_ADMIN) may hold `code`: a platform or a common code. */
export const isSystemScopeRolePermittedActionCode = (code: string): boolean => SYSTEM_SCOPE_PERMITTED_ACTION_CODES.has(code);

/**
 * What the protected SUPER_ADMIN identity may hold: EVERY code — platform, common and business — except the business-approval actions (BUSINESS_APPROVAL_ACTION_CODES). SUPER_ADMIN is the owner and the
 * only cross-scope administrator, but it decides no business record: nobody who administers the installation approves a tariff, a bill run, a billing cycle, a registration or a meter reading
 * (segregation of duties — the workflow engine never lists SUPER_ADMIN as an approver either). Deliberately a denial of the approvals and not an allow-list: a code added later to any resource
 * reaches SUPER_ADMIN's system policy on the next start, exactly as it reaches BUSINESS_ADMIN's.
 */
export const isSuperAdminPermittedActionCode = (code: string): boolean => !BUSINESS_APPROVAL_ACTION_CODES.has(code);

/** The codes among `codes` that SUPER_ADMIN may not hold (the business approvals), each once, sorted. */
export const superAdminForbiddenActionCodesIn = (codes: Iterable<string>): string[] => [...new Set([...codes].filter((code) => !isSuperAdminPermittedActionCode(code)))].sort();

export const isAdministrationActionCode = (code: string): boolean => ADMINISTRATION_ACTION_CODES.has(code);

/** Whether a role / policy of `scope` may list `code`: PLATFORM — a platform or common code; BUSINESS — a business or common code (anything that is not a platform code). */
export const isCodeAllowedInScope = (code: string, scope: RbacScope): boolean =>
  scope === RBAC_SCOPE.SYSTEM ? SYSTEM_SCOPE_PERMITTED_ACTION_CODES.has(code) : !ADMINISTRATION_ACTION_CODES.has(code);

/** The codes among `codes` that a role / policy of `scope` may not list, each once, sorted. */
export const codesOutsideScope = (codes: Iterable<string>, scope: RbacScope): string[] => [...new Set([...codes].filter((code) => !isCodeAllowedInScope(code, scope)))].sort();

/** The scope a set of codes belongs to by what it lists: PLATFORM when it lists a platform code, BUSINESS when it lists a business code, null when it lists only common codes (or nothing) —
 *  `mixed` when it lists both kinds, which no policy may. */
export function scopeOfCodes(codes: Iterable<string>): { scope: RbacScope | null; mixed: boolean } {
  let platform = false;
  let business = false;
  for (const code of codes) {
    if (ADMINISTRATION_ACTION_CODES.has(code)) platform = true;
    else if (!COMMON_ACTION_CODES.has(code)) business = true;
  }
  return { scope: platform ? RBAC_SCOPE.SYSTEM : business ? RBAC_SCOPE.BUSINESS : null, mixed: platform && business };
}

/** The sidebar sub-modules and screens of the legacy permission tree that stand for the platform pages (bootstrap/seed-data.ts — System Admin > Resource Catalog and the Platform sub-modules).
 *  Their siblings (User Management, Role Management, Policy Management, Attributes, Lookup Field Master, Document Set Definition, and Integration Management > Reading Sources, whose platform
 *  ACTIONS — connection, test — are filtered one by one) are business-delegable screens and are not listed. */
export const ADMINISTRATION_SUB_MODULE_CODES: ReadonlySet<string> = new Set([
  'RESOURCE_CATALOG',
  'PLATFORM_ADMINISTRATORS',
  'PLATFORM_AUDIT',
  'PLATFORM_CONFIGURATION',
  'PLATFORM_OPERATIONS',
]);
export const ADMINISTRATION_SCREEN_CODES: ReadonlySet<string> = new Set([
  'RESOURCE',
  'PLATFORM_ADMINISTRATORS',
  'PLATFORM_AUDIT',
  'PLATFORM_CONFIGURATION',
  'PLATFORM_OPERATIONS',
]);

/** The platform codes among `codes`, each once, sorted — what a refusal names. */
export const administrationActionCodesIn = (codes: Iterable<string>): string[] => [...new Set([...codes].filter(isAdministrationActionCode))].sort();

/** The 400 message when a grant would hand platform permissions to anyone but a platform role. `codes` are the offending action codes. */
export const administrationGrantMessage = (codes: readonly string[]): string =>
  `${codes.join(', ')} ${codes.length === 1 ? 'is a platform permission' : 'are platform permissions'}: they belong to the platform administrator (SUPER_ADMIN) ` +
  'alone and cannot be granted to any other role or user. Give the role business permissions only.';

/** The 400 message when a platform role / policy would list business permissions. */
export const businessGrantMessage = (codes: readonly string[]): string =>
  `${codes.join(', ')} ${codes.length === 1 ? 'is a business permission' : 'are business permissions'}: a platform role or policy can list platform permissions only ` +
  '(and the common Account, System Attributes, Lookup Values, Roles and Policies permissions). Business permissions belong to business roles.';
