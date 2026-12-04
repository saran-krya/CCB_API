import { ROLES } from '../common/constants/global';
import { RBAC_ENTITY_KIND, SYSTEM_SCOPE_STORED_VALUES } from '../common/constants/rbac-scope.constants';
import { AUDIT_MODULE } from './audit.constants';

/**
 * TWO audit trails, one table. `audit_logs` is append-only and written by every module; what differs is who may READ which rows:
 *
 *   - the PLATFORM trail (`GET /audit-logs`, PLATFORM_AUDIT_VIEW — platform administrators only) — sign-ins, lock-outs and other security events, the first-launch setup, the global
 *     security policy, the mail server, branding, the module catalog, the permission catalogue, the accounts of the platform administrators, the platform roles and
 *     policies, and what a platform administrator changed in the shared configuration (system attributes, platform e-mail, the connection of a meter reading source or of an integration
 *     source). A platform administrator has no access to business data, so no business row is in it;
 *   - the BUSINESS trail ("Business Activity Audit", `GET /business-audit-logs`, BUSINESS_ADMIN and the roles it delegates BUSINESS_AUDIT_VIEW to) — what the customer
 *     organisation's people did to customers, communities, properties, units, meters and readings, tariffs, billing, agreements, registrations, its own users, roles and policies,
 *     business e-mail, reading sources and integration sources (registration, mapping, schedule, sync runs). No platform row is in it: no security event, no setup, no SMTP, no platform administrator.
 *
 * Which trail a row belongs to is decided by its MODULE (audit_logs.module_name), and for the few modules that both sides write, by WHO or WHAT it is about:
 *   - PLATFORM / BUSINESS — the module's rows belong to that trail only;
 *   - SUBJECT_USER — a row about a user account (`entity_id` = the user): the platform trail when that account holds a PLATFORM role, the business trail otherwise;
 *   - SUBJECT_ROLE — a row about a role (`entity_id` = the role — the role itself, and what is attached to it): the platform trail for a PLATFORM role, the business trail for every other role;
 *   - SUBJECT_POLICY — a row about a policy (`entity_id` = the policy): the platform trail for a PLATFORM policy, the business trail for every other policy;
 *   - ACTOR — shared configuration both administrators may change (system attributes, lookup values, e-mail templates, reading sources, invitations): the platform trail when the
 *     account that did it (`performed_by`) holds a PLATFORM role, the business trail otherwise (a row with no account — the system — goes to the business trail).
 *
 * A PLATFORM role is SUPER_ADMIN or SYSTEM_ADMIN (by their exact names) or a role recorded as platform in the scope registry (`rbac_scopes`, docs/PLATFORM_RBAC.md); a PLATFORM policy is the system-managed
 * "SUPER_ADMIN Policy" / "SYSTEM_ADMIN Policy" or one recorded there. The registry is part of the SQL only once its table exists (the migration is staged): until then the two predefined roles count.
 * A deleted platform role / policy keeps its registry row, so the rows about it stay in the platform trail.
 *
 * The SUPER_ADMIN — the one cross-scope identity — READS both trails (it holds PLATFORM_AUDIT_VIEW and BUSINESS_AUDIT_VIEW); the SYSTEM_ADMIN reads the platform trail only and the BUSINESS_ADMIN the
 * business trail only. What the SUPER_ADMIN DOES is classified by the rows' own rules above: a row of a business module is in the business trail whoever wrote it; for the shared (actor) modules the
 * trail follows whether the account that did it holds a platform role, so the super administrator's changes to shared configuration are in the platform trail — a documented limit (docs/AUDIT_SEPARATION.md).
 *
 * It FAILS CLOSED: a module that is not listed below is in neither trail (a new module's rows stay unread until it is classified here — audit-scope.spec.ts fails until it is).
 * Rows are never rewritten: the split is a read-side filter, so nothing already stored is changed.
 */
export const AUDIT_SCOPE = {
  PLATFORM: 'platform',
  BUSINESS: 'business',
} as const;
export type AuditScope = (typeof AUDIT_SCOPE)[keyof typeof AUDIT_SCOPE];

export const AUDIT_AUDIENCE = {
  PLATFORM: 'platform',
  BUSINESS: 'business',
  SUBJECT_USER: 'subject_user',
  SUBJECT_ROLE: 'subject_role',
  SUBJECT_POLICY: 'subject_policy',
  ACTOR: 'actor',
} as const;
export type AuditAudience = (typeof AUDIT_AUDIENCE)[keyof typeof AUDIT_AUDIENCE];

/** Every module name the application writes to `audit_logs.module_name` (the stored values — see AUDIT_MODULE) and the trail(s) its rows belong to. */
export const AUDIT_MODULE_AUDIENCE: Readonly<Record<string, AuditAudience>> = Object.freeze({
  // ── The platform's alone ──────────────────────────────────────────────────────────────────────────────────────
  [AUDIT_MODULE.SECURITY]: AUDIT_AUDIENCE.PLATFORM,
  [AUDIT_MODULE.SETUP]: AUDIT_AUDIENCE.PLATFORM,
  [AUDIT_MODULE.SECURITY_POLICY]: AUDIT_AUDIENCE.PLATFORM,
  [AUDIT_MODULE.SMTP_SETTINGS]: AUDIT_AUDIENCE.PLATFORM,
  [AUDIT_MODULE.APP_BRANDING]: AUDIT_AUDIENCE.PLATFORM,
  [AUDIT_MODULE.MODULE_CATALOG]: AUDIT_AUDIENCE.PLATFORM,
  [AUDIT_MODULE.ACTIONS]: AUDIT_AUDIENCE.PLATFORM,

  // ── The business's alone ──────────────────────────────────────────────────────────────────────────────────────
  [AUDIT_MODULE.COMMUNITIES]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.PROPERTIES]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.UNITS]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.CUSTOMERS]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.REGISTRATION_REQUESTS]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.REGISTRATION_DOCUMENT_RULES]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.METER]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.METER_ASSET_MAPPING]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.METER_READING]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.SFTP]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.FIELD_INSPECTION]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.TARIFF]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.BILLING_CYCLES]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.BILL_RUN]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.BILLING_MANAGEMENT]: AUDIT_AUDIENCE.BUSINESS,
  // Inline policies and the legacy permission tree are the business administrator's alone (a platform role / account is not found through them).
  [AUDIT_MODULE.ROLE_INLINE_POLICIES]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.USER_INLINE_POLICIES]: AUDIT_AUDIENCE.BUSINESS,
  [AUDIT_MODULE.ROLE_PERMISSIONS]: AUDIT_AUDIENCE.BUSINESS,
  // Retired modules (Development, Phase, Provider Management, Cooling Service Agreements): nothing writes them any more, but the rows they wrote while they existed stay in the append-only trail — business history.
  developments: AUDIT_AUDIENCE.BUSINESS,
  phases: AUDIT_AUDIENCE.BUSINESS,
  providers: AUDIT_AUDIENCE.BUSINESS,
  cooling_service_agreements: AUDIT_AUDIENCE.BUSINESS,

  // ── Rows about an account or a role: the trail follows the subject ────────────────────────────────────────────
  [AUDIT_MODULE.USERS]: AUDIT_AUDIENCE.SUBJECT_USER,
  [AUDIT_MODULE.USER_ROLES]: AUDIT_AUDIENCE.SUBJECT_USER,
  [AUDIT_MODULE.ROLES]: AUDIT_AUDIENCE.SUBJECT_ROLE,
  // A policy attached to / detached from a role: the row is about the ROLE (entity_id = the role).
  [AUDIT_MODULE.ROLE_POLICIES]: AUDIT_AUDIENCE.SUBJECT_ROLE,
  // Managed policies, business and platform (entity_id = the policy).
  [AUDIT_MODULE.POLICIES]: AUDIT_AUDIENCE.SUBJECT_POLICY,

  // ── Shared configuration: the trail follows who did it ────────────────────────────────────────────────────────
  [AUDIT_MODULE.ATTRIBUTES]: AUDIT_AUDIENCE.ACTOR,
  [AUDIT_MODULE.LOV]: AUDIT_AUDIENCE.ACTOR,
  [AUDIT_MODULE.EMAIL_TEMPLATES]: AUDIT_AUDIENCE.ACTOR,
  [AUDIT_MODULE.EMAIL_EVENT_BINDINGS]: AUDIT_AUDIENCE.ACTOR,
  [AUDIT_MODULE.READING_SOURCE]: AUDIT_AUDIENCE.ACTOR,
  // Integration sources: the connection (credentials, webhook secret) is changed by a platform administrator and lands in the platform trail; registration, mapping, schedule, enabling, sync runs and
  // conflict resolution are the business's and land in the business trail. Rows written before the split were all a super administrator's, so they stay in the platform trail.
  [AUDIT_MODULE.INTEGRATION_SOURCES]: AUDIT_AUDIENCE.ACTOR,
  [AUDIT_MODULE.ACCOUNT_INVITATIONS]: AUDIT_AUDIENCE.ACTOR,
});

/** The module names classified `audience`, in a stable order. */
export const auditModulesOf = (audience: AuditAudience): string[] =>
  Object.entries(AUDIT_MODULE_AUDIENCE)
    .filter(([, value]) => value === audience)
    .map(([moduleName]) => moduleName)
    .sort();

/** Whether the module's rows can be read at all in `scope` (a module that is not classified is in neither trail). */
export const isAuditModuleInScope = (moduleName: string, scope: AuditScope): boolean => {
  // Own keys only: a name such as "constructor" or "toString" must never be read as an inherited (and so "defined") audience.
  if (!Object.prototype.hasOwnProperty.call(AUDIT_MODULE_AUDIENCE, moduleName)) return false;
  const audience = AUDIT_MODULE_AUDIENCE[moduleName];
  if (audience === AUDIT_AUDIENCE.PLATFORM) return scope === AUDIT_SCOPE.PLATFORM;
  if (audience === AUDIT_AUDIENCE.BUSINESS) return scope === AUDIT_SCOPE.BUSINESS;
  return true; // a subject / actor module has rows in both trails; which ones is decided per row (auditScopeCondition)
};

/** A WHERE fragment for the `audit` alias of AuditLogQueryService and the bound parameters it uses. */
export interface AuditScopeCondition {
  sql: string;
  params: Record<string, unknown>;
}

/** The role `roleId` (a SQL expression) named `roleName` (a SQL expression) is a PLATFORM role: SUPER_ADMIN or SYSTEM_ADMIN by its exact name or, once the scope registry exists, a role recorded in it. */
const roleIsPlatform = (roleId: string, roleName: string, alias: string, registry: boolean): string =>
  `(BINARY ${roleName} IN (:...auditPlatformRoles)${
    registry
      ? ` OR EXISTS (SELECT 1 FROM rbac_scopes sr_${alias} WHERE sr_${alias}.entity_kind = :auditRoleKind AND sr_${alias}.entity_id = ${roleId} AND sr_${alias}.scope IN (:...auditSystemScopes))`
      : ''
  })`;

/** `EXISTS (...)`: the account in `accountColumn` currently holds a PLATFORM role. `alias` keeps the sub-query's table aliases apart. */
const holdsSystemScopeRole = (accountColumn: string, alias: string, registry: boolean): string =>
  `EXISTS (
    SELECT 1
    FROM user_roles ur_${alias}
    INNER JOIN roles r_${alias} ON r_${alias}.id = ur_${alias}.role_id AND r_${alias}.deleted_at IS NULL
    WHERE ur_${alias}.user_id = ${accountColumn}
      AND ur_${alias}.deleted_at IS NULL
      AND ${roleIsPlatform(`r_${alias}.id`, `r_${alias}.role_name`, alias, registry)}
  )`;

/** `EXISTS (...)`: the role in `audit.entity_id` is a PLATFORM role (a deleted one included: its row stays, so does its classification). */
const isSystemScopeRole = (registry: boolean): string =>
  `EXISTS (
    SELECT 1
    FROM roles r_subject_role
    WHERE r_subject_role.id = audit.entity_id
      AND ${roleIsPlatform('r_subject_role.id', 'r_subject_role.role_name', 'subject_role', registry)}
  )`;

/** `EXISTS (...)`: the policy in `audit.entity_id` is a PLATFORM policy — the system-managed "SUPER_ADMIN Policy" or "SYSTEM_ADMIN Policy", or once the scope registry exists one recorded in it. */
const isPlatformPolicy = (registry: boolean): string =>
  `EXISTS (
    SELECT 1
    FROM policies p_subject_policy
    WHERE p_subject_policy.id = audit.entity_id
      AND ((BINARY p_subject_policy.name IN (:...auditPlatformPolicies) AND p_subject_policy.is_system = 1)${
        registry
          ? ` OR EXISTS (SELECT 1 FROM rbac_scopes sp_policy WHERE sp_policy.entity_kind = :auditPolicyKind AND sp_policy.entity_id = p_subject_policy.id AND sp_policy.scope IN (:...auditSystemScopes))`
          : ''
      })
  )`;

/**
 * The condition that limits a query of `audit_logs` (alias `audit`) to ONE trail. Written against the real column names (`audit.module_name`, `audit.entity_id`,
 * `audit.performed_by`) and bound parameters only — nothing from a request reaches the SQL. The platform trail keeps the platform modules plus the subject / actor rows that
 * concern a platform administrator, role or policy; the business trail keeps the business modules plus the subject / actor rows that do not (NOT EXISTS).
 *
 * `registry` says the scope registry table (`rbac_scopes`) exists: only then does "platform role / policy" include the roles and policies recorded there (docs/PLATFORM_RBAC.md); without it
 * the SQL names SUPER_ADMIN and its system policy alone and never touches the table, so a database the staged migration has not reached still answers every audit read.
 */
export function auditScopeCondition(scope: AuditScope, registry = false): AuditScopeCondition {
  const platform = scope === AUDIT_SCOPE.PLATFORM;
  const not = platform ? '' : 'NOT ';
  const sql = `(
    audit.module_name IN (:...auditOwnModules)
    OR (audit.module_name IN (:...auditSubjectUserModules) AND ${not}${holdsSystemScopeRole('audit.entity_id', 'subject', registry)})
    OR (audit.module_name IN (:...auditSubjectRoleModules) AND ${not}${isSystemScopeRole(registry)})
    OR (audit.module_name IN (:...auditSubjectPolicyModules) AND ${not}${isPlatformPolicy(registry)})
    OR (audit.module_name IN (:...auditActorModules) AND ${not}${holdsSystemScopeRole('audit.performed_by', 'actor', registry)})
  )`;
  return {
    sql,
    params: {
      auditOwnModules: auditModulesOf(platform ? AUDIT_AUDIENCE.PLATFORM : AUDIT_AUDIENCE.BUSINESS),
      auditSubjectUserModules: auditModulesOf(AUDIT_AUDIENCE.SUBJECT_USER),
      auditSubjectRoleModules: auditModulesOf(AUDIT_AUDIENCE.SUBJECT_ROLE),
      auditSubjectPolicyModules: auditModulesOf(AUDIT_AUDIENCE.SUBJECT_POLICY),
      auditActorModules: auditModulesOf(AUDIT_AUDIENCE.ACTOR),
      auditPlatformRoles: [ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN],
      auditPlatformPolicies: [`${ROLES.SUPER_ADMIN} Policy`, `${ROLES.SYSTEM_ADMIN} Policy`],
      ...(registry ? { auditRoleKind: RBAC_ENTITY_KIND.ROLE, auditPolicyKind: RBAC_ENTITY_KIND.POLICY, auditSystemScopes: [...SYSTEM_SCOPE_STORED_VALUES] } : {}),
    },
  };
}
