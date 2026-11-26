import { SetMetadata } from '@nestjs/common';

export const BUSINESS_ONLY_KEY = 'businessOnly';

/**
 * Marks a route that is open to every signed-in STAFF session (`@Authenticated()`) but returns BUSINESS data — the business dashboard's figures, a business
 * record's approval progress. A PLATFORM-ONLY administrator (a SYSTEM_ADMIN, or any other platform role that is not SUPER_ADMIN) is not a business user and has no access to business data or business
 * operations, so PermissionGuard refuses it on such a route (403) whatever else it may hold; everyone else is admitted exactly as `@Authenticated()` admits them — the SUPER_ADMIN included: the owner
 * of the installation is the one cross-scope identity, explicitly authorised for Business Administration as well as System Administration (docs/PLATFORM_RBAC.md).
 *
 * Use it on any `@Authenticated()` route that exposes business data. A route that returns only the caller's OWN account data, shared reference data
 * (lookup values, system attributes) or navigation structure does not need it. A route guarded by `@Permission(...)` does not need it either: a platform-only
 * administrator's permission set holds no business code (administration-permissions.ts).
 */
export const BusinessOnly = () => SetMetadata(BUSINESS_ONLY_KEY, true);
