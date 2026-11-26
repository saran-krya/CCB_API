/**
 * The two RBAC scopes of one CCB installation (docs/PLATFORM_RBAC.md).
 *
 *   SYSTEM   — System Administration: SYSTEM_ADMIN and the other system roles (SUPER_ADMIN is cross-scope by its exact name): the installation's own administration (system administrators, system
 *              roles and policies, global configuration, infrastructure, system audit). Named PLATFORM until 2026-11-25 — see LEGACY_SYSTEM_SCOPE_VALUE.
 *   BUSINESS — BUSINESS_ADMIN and the business roles: the customer organisation's operations (customers, meters, billing, approvals, internal users, business roles and policies, business audit).
 *
 * A role and a policy belong to exactly one scope; a role or policy of one scope can hold only the permission codes of that scope (modules/iam/administration-permissions.ts partitions the codes),
 * and an account holds the roles of one scope only. There is no tenant, no tenant_id and no second application: the scope is a property of the role / policy / account, stored once.
 *
 * ONE identity is cross-scope: SUPER_ADMIN, the owner of the installation — explicitly authorised for both scopes through its protected, exact role name (never through "being a system role").
 * It therefore also WORKS in a scope per request (`?scope=system|business` on a list or a create; see RequestedScope): every other administrator works in its own scope and the request cannot
 * change that.
 */
export const RBAC_SCOPE = {
  SYSTEM: 'SYSTEM',
  BUSINESS: 'BUSINESS',
} as const;
export type RbacScope = (typeof RBAC_SCOPE)[keyof typeof RBAC_SCOPE];

/**
 * COMPATIBILITY ONLY — not a third scope. Until 2026-11-25 the System scope was named PLATFORM: a row of `rbac_scopes` read `scope = 'PLATFORM'` and a request said `?scope=platform`. Everything that WRITES
 * the scope now writes SYSTEM. This value is only RECOGNISED, and always means SYSTEM:
 *   - on READ of `rbac_scopes` (SYSTEM_SCOPE_STORED_VALUES): a database that already holds legacy rows — the table can exist before its migration, created by TypeORM `synchronize` on a development
 *     machine — keeps behaving exactly as before until the staged migration (1799200000000-AddRbacScopes) rewrites them to SYSTEM;
 *   - in the `?scope=` query parameter (parseRequestedScope, RequestedScope): a cached client or a bookmark that still says `platform` keeps working.
 * Nothing ever stores or returns it. Delete it once no database holds a legacy row.
 */
export const LEGACY_SYSTEM_SCOPE_VALUE = 'PLATFORM';
/** Every value a stored `rbac_scopes.scope` may hold for the System scope: the current one and the legacy one (read-compatibility, see LEGACY_SYSTEM_SCOPE_VALUE). */
export const SYSTEM_SCOPE_STORED_VALUES: readonly string[] = [RBAC_SCOPE.SYSTEM, LEGACY_SYSTEM_SCOPE_VALUE];

/** What a stored scope row is about. Only SYSTEM entities have a row (rbac_scopes): everything else is, by absence, BUSINESS — the state of every role and policy that existed before the scopes. */
export const RBAC_ENTITY_KIND = {
  ROLE: 'ROLE',
  POLICY: 'POLICY',
} as const;
export type RbacEntityKind = (typeof RBAC_ENTITY_KIND)[keyof typeof RBAC_ENTITY_KIND];

/** The 403 when a write reaches for an account, role or policy of the other scope. */
export const RBAC_SCOPE_MESSAGE = {
  /** A platform administrator reaching for something that belongs to the business. */
  SYSTEM_ACTOR_BUSINESS_TARGET:
    'Platform administrators manage platform administrator accounts, platform roles and platform policies only. Business users, business roles and business policies belong to the business administrator (BUSINESS_ADMIN).',
  /** A business administrator (or a business role) reaching for something that belongs to the platform. */
  BUSINESS_ACTOR_SYSTEM_TARGET:
    'This belongs to the platform: platform administrator accounts, platform roles and platform policies are managed by platform administrators only.',
  /** One account holding roles of both scopes. */
  MIXED_SCOPES:
    'An account holds the roles of one scope only: platform roles for a platform administrator, business roles for an internal user. Platform and business roles cannot be combined on one account.',
  /** A business administrator's account is the business's own after it is activated: the super administrator creates it and handles its invitation, nothing more. */
  BUSINESS_ADMIN_ACCOUNT_OWNED_BY_BUSINESS:
    "A business administrator's account belongs to the business once it is activated. The super administrator creates it and manages its invitation; it is administered by a business administrator.",
  /** The super administrator reaching for a record of the OTHER area than the one its request works in (its ACTIVE CONTEXT). */
  OUTSIDE_ACTIVE_CONTEXT:
    'This belongs to the other administration area. The super administrator works in one area at a time: switch to it to manage this record.',
  /** The scope storage has not been installed (the migration is staged, not applied). */
  NOT_INSTALLED:
    'Platform roles and policies are not available yet: the platform RBAC scope table has not been installed on this database. Apply the staged migration (src/migrations-pending/1799200000000-AddRbacScopes.ts) and restart.',
} as const;
