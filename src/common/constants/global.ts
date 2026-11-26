/**
 * The predefined (static) roles of the system. CCB is on-premises software: every customer runs its OWN installation with its OWN
 * database, so the predefined roles are exactly THREE, one per responsibility level: the installation's owner, the platform's
 * administrator and the business's administrator. Every other role (a billing manager, a meter operator, a platform auditor, ...) is
 * created and managed dynamically through the application and lives only in the database — never add another role name here, and never
 * branch on, reserve, seed or auto-grant one by name. Authorization for everything else is permission-based: the attached Policies of
 * the roles a user currently holds.
 *
 *  - SUPER_ADMIN    — the OWNER of the installation and the ONLY cross-scope role: System Administration AND Business Administration (every
 *                     permission of the catalogue except the business-approval actions, which no administrator ever performs — segregation
 *                     of duties). It creates the initial BUSINESS_ADMIN, the additional business administrators and the SYSTEM_ADMINs, and
 *                     is the one role that may hand out or take over the SUPER_ADMIN role itself. It is primarily a master account, not the
 *                     routine operator of the business. It is NOT a CCB (vendor) account: CCB holds no account in a customer's installation.
 *                     Its cross-scope access is explicit and bound to this exact, protected name — no other platform role inherits it.
 *  - SYSTEM_ADMIN   — SYSTEM (platform) administration ONLY: platform overview, system administrators, platform roles and policies, global
 *                     configuration, security and authentication, SMTP and the system e-mail, the connection side of the integrations,
 *                     health, background jobs and the platform audit. Its permissions come from ONE system-managed policy synced from the
 *                     permission catalogue at boot (modules/iam/system-admin-provisioning.service.ts); it holds platform and common
 *                     permissions only and never a business one. It can neither be renamed nor deleted, and it never creates a SUPER_ADMIN.
 *  - BUSINESS_ADMIN — BUSINESS administration ONLY: communities, properties, customers, meters, readings, tariffs, agreements, billing,
 *                     approvals, business users, business roles and their permissions, business policies, business e-mail templates and
 *                     notifications. Its permissions come from ONE system-managed policy synced from the permission catalogue at boot
 *                     (modules/iam/business-admin-provisioning.service.ts) — never from a list in the web app — and it never holds a
 *                     platform permission. It can neither be renamed nor deleted.
 *
 * A delegated administrator ("ADMIN") is NOT a predefined role and has no special code path: it is an ordinary dynamic role whose
 * Policies grant administrative permissions, and it can never receive SUPER_ADMIN privileges by being an administrator.
 */
export const ROLES = {
  SUPER_ADMIN: 'SUPER_ADMIN',
  SYSTEM_ADMIN: 'SYSTEM_ADMIN',
  BUSINESS_ADMIN: 'BUSINESS_ADMIN',
} as const;
