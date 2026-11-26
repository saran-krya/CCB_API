import { ACTIONS, SCREENS, SUB_MODULES } from '../../bootstrap/seed-data';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import {
  ADMINISTRATION_ACTION_CODES,
  ADMINISTRATION_RESOURCE_CODES,
  ADMINISTRATION_SCREEN_CODES,
  ADMINISTRATION_SUB_MODULE_CODES,
  COMMON_ACTION_CODES,
  COMMON_RESOURCE_CODES,
  SYSTEM_SCOPE_PERMITTED_ACTION_CODES,
  SYSTEM_SCOPE_ACTION_CODES,
  SUPER_ADMIN_SHARED_RESOURCE_CODES,
  administrationActionCodesIn,
  administrationGrantMessage,
  businessGrantMessage,
  codesOutsideScope,
  isAdministrationActionCode,
  isCodeAllowedInScope,
  isSystemScopeRolePermittedActionCode,
  isSuperAdminPermittedActionCode,
  scopeOfCodes,
  superAdminForbiddenActionCodesIn,
} from './administration-permissions';
import { BUSINESS_APPROVAL_ACTION_CODES } from './business-approval-actions';
import { NAV_ONLY_ACTION_CODES, RESOURCES } from './resource-catalog';

// The PLATFORM permissions belong to the PLATFORM scope: the platform administrators', audit, configuration and operations resources, the meter reading sources' CONNECTION, the
// platform e-mail and the system permission catalogue (VIEW_RESOURCE). A platform role (SUPER_ADMIN, or another one a platform administrator creates) may hold them; a business role may not. This file pins
// WHAT they are, so that a platform resource's new action is protected without anyone remembering to list it, and a business permission (Users, a source's business side, the business
// e-mail, the Business Activity Audit — delegated to the BUSINESS_ADMIN and the roles it creates) can never be swept in by mistake. ROLES and POLICIES are neither: they are COMMON — one set of codes
// for the roles of both administration areas, with NO platform twin (the former PLATFORM_ROLE_* / PLATFORM_POLICY_* are retired) — and the ACTOR's scope, not the code, decides which roles and policies a
// request reaches. It also pins the OTHER half of the model: the ONLY codes a platform role (SUPER_ADMIN included) may hold (an allow-list), and the partition into platform / common / business that makes
// the two scopes strictly isolated (docs/PLATFORM_RBAC.md).
// HOW they are enforced is tested where it happens (iam-business-approval.spec.ts: the resolver and the policy writes; role-permissions.service.spec.ts: the legacy tree; role / user specs: visibility).
describe('platform permissions (administration-permissions.ts)', () => {
  const ADMINISTRATION_RESOURCES = RESOURCES.filter((resource) => ADMINISTRATION_RESOURCE_CODES.has(resource.code));

  /** One named yes/no check: a failure's diff names the code it is about (Jest's expect takes no message argument). */
  const flag = (label: string, actual: boolean, expected: boolean) => expect({ [label]: actual }).toEqual({ [label]: expected });

  it("are exactly the nav-only permission-catalogue code, the platform resources (administrators, audit, configuration, operations), the reading sources' CONNECTION and the platform e-mail: the business's Users and a source's business side are not among them, and neither are Roles and Policies (common)", () => {
    expect([...ADMINISTRATION_ACTION_CODES].sort()).toEqual(
      [
        ACTION_CODES.VIEW_RESOURCE,
        // the connection of a meter reading source: address / URL, credentials, allow-list, webhook secret — it reaches other systems and holds secrets, so it is the platform's alone
        ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE,
        // ...and the tests of that connection
        ACTION_CODES.READING_SOURCE_TEST,
        // the system / authentication / account / security e-mail, the e-mail branding and the global defaults (the business e-mail, EMAIL_TEMPLATE_* / EMAIL_EVENT_*, is delegable)
        ACTION_CODES.EMAIL_PLATFORM_MANAGE,
        // the platform administrators' accounts
        ACTION_CODES.PLATFORM_ADMIN_VIEW,
        ACTION_CODES.PLATFORM_ADMIN_CREATE,
        ACTION_CODES.PLATFORM_ADMIN_EDIT,
        ACTION_CODES.PLATFORM_ADMIN_DELETE,
        ACTION_CODES.PLATFORM_ADMIN_RESET_PASSWORD,
        // the platform audit trail
        ACTION_CODES.PLATFORM_AUDIT_VIEW,
        ACTION_CODES.PLATFORM_AUDIT_EXPORT,
        // the deployment's configuration, and how the installation runs (+ the integration sources)
        ACTION_CODES.PLATFORM_CONFIG_VIEW,
        ACTION_CODES.PLATFORM_CONFIG_MANAGE,
        ACTION_CODES.PLATFORM_OPERATIONS_VIEW,
        ACTION_CODES.PLATFORM_INTEGRATION_MANAGE,
      ].sort(),
    );
  });

  it("leaves a reading source's business side delegable: register / settings / mapping (MANAGE), view, run (TRIGGER), the raw payloads and the provider meter master import / resolution", () => {
    for (const code of [
      ACTION_CODES.READING_SOURCE_VIEW,
      ACTION_CODES.READING_SOURCE_MANAGE,
      ACTION_CODES.READING_SOURCE_TRIGGER,
      ACTION_CODES.READING_SOURCE_RAW_VIEW,
      ACTION_CODES.READING_SOURCE_METER_IMPORT,
      ACTION_CODES.READING_SOURCE_METER_RESOLVE,
    ]) {
      flag(code, isAdministrationActionCode(code), false);
    }
    flag('READING_SOURCE', ADMINISTRATION_RESOURCE_CODES.has('READING_SOURCE'), false);
    flag('READING_SOURCE_CONNECTION', ADMINISTRATION_RESOURCE_CODES.has('READING_SOURCE_CONNECTION'), true);
  });

  it("leaves an integration source's business side delegable (view, manage, sync) and keeps its connection a platform code (docs/INTEGRATION_RESPONSIBILITIES.md)", () => {
    for (const code of [ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.INTEGRATION_SOURCE_SYNC]) {
      flag(code, isAdministrationActionCode(code), false);
    }
    flag('INTEGRATION_SOURCE', ADMINISTRATION_RESOURCE_CODES.has('INTEGRATION_SOURCE'), false);
    flag(ACTION_CODES.PLATFORM_INTEGRATION_MANAGE, isAdministrationActionCode(ACTION_CODES.PLATFORM_INTEGRATION_MANAGE), true);
  });

  it('are derived from the catalogue: every action of a platform resource is in, whatever is added to it later', () => {
    expect(ADMINISTRATION_RESOURCES.map((resource) => resource.code).sort()).toEqual([
      'EMAIL_PLATFORM',
      'PLATFORM_ADMIN',
      'PLATFORM_AUDIT',
      'PLATFORM_CONFIG',
      'PLATFORM_OPERATIONS',
      'READING_SOURCE_CONNECTION',
    ]);
    for (const resource of ADMINISTRATION_RESOURCES) {
      for (const code of resource.actionCodes) flag(`${resource.code}: ${code}`, ADMINISTRATION_ACTION_CODES.has(code), true);
    }
    for (const code of NAV_ONLY_ACTION_CODES) flag(code, ADMINISTRATION_ACTION_CODES.has(code), true);
  });

  it('are all real catalogue codes — a typo would protect nothing', () => {
    const known = new Set<string>(Object.values(ACTION_CODES));
    for (const code of ADMINISTRATION_ACTION_CODES) flag(code, known.has(code), true);
  });

  // Business access management: the BUSINESS_ADMIN creates and manages business users, roles and their permissions. This test fails if any of
  // those is ever swept back into the platform set.
  it('keep user, role and policy management out of the platform-only set — Users are the business accounts (the platform administrators\' accounts are PLATFORM_ADMIN), Roles and Policies are common to both areas', () => {
    const delegated = [
      ACTION_CODES.VIEW_USER,
      ACTION_CODES.CREATE_USER,
      ACTION_CODES.EDIT_USER,
      ACTION_CODES.DELETE_USER,
      ACTION_CODES.RESET_USER_PASSWORD,
      ACTION_CODES.VIEW_ROLE,
      ACTION_CODES.CREATE_ROLE,
      ACTION_CODES.EDIT_ROLE,
      ACTION_CODES.DELETE_ROLE,
      ACTION_CODES.VIEW_POLICY,
      ACTION_CODES.CREATE_POLICY,
      ACTION_CODES.EDIT_POLICY,
      ACTION_CODES.DELETE_POLICY,
    ];
    for (const code of delegated) flag(code, isAdministrationActionCode(code), false);
    for (const resourceCode of ['USER', 'ROLE', 'POLICY']) flag(resourceCode, ADMINISTRATION_RESOURCE_CODES.has(resourceCode), false);
  });

  // The platform twins of the Roles and Policies permissions are RETIRED (staged migration 1799300000000-RetirePlatformRolePolicyPermissions): nothing creates them any more, on a fresh install or a restart.
  it('have no platform twin of the Roles / Policies permissions: the retired PLATFORM_ROLE_* / PLATFORM_POLICY_* codes, resources, screens and sub-modules exist nowhere in the code or the seeds', () => {
    const retiredCodes = ['PLATFORM_ROLE_VIEW', 'PLATFORM_ROLE_CREATE', 'PLATFORM_ROLE_EDIT', 'PLATFORM_ROLE_DELETE', 'PLATFORM_POLICY_VIEW', 'PLATFORM_POLICY_CREATE', 'PLATFORM_POLICY_EDIT', 'PLATFORM_POLICY_DELETE'];
    const knownCodes = new Set<string>(Object.values(ACTION_CODES));
    const catalogueCodes = new Set(RESOURCES.flatMap((resource) => resource.actionCodes));
    for (const code of retiredCodes) {
      flag(`${code} in ACTION_CODES`, knownCodes.has(code), false);
      flag(`${code} in the catalogue`, catalogueCodes.has(code), false);
      flag(`${code} seeded`, ACTIONS.some((action) => action.code === code), false);
      flag(`${code} is a platform code`, ADMINISTRATION_ACTION_CODES.has(code), false);
    }
    const resourceCodes = new Set(RESOURCES.map((resource) => resource.code));
    for (const code of ['PLATFORM_ROLE', 'PLATFORM_POLICY']) {
      flag(`resource ${code}`, resourceCodes.has(code), false);
      flag(`resource ${code} is platform-only`, ADMINISTRATION_RESOURCE_CODES.has(code), false);
    }
    for (const code of ['PLATFORM_ROLES', 'PLATFORM_POLICIES']) {
      flag(`sub-module ${code} seeded`, SUB_MODULES.some((subModule) => subModule.code === code), false);
      flag(`screen ${code} seeded`, SCREENS.some((screen) => screen.code === code), false);
      flag(`sub-module ${code} protected`, ADMINISTRATION_SUB_MODULE_CODES.has(code), false);
      flag(`screen ${code} protected`, ADMINISTRATION_SCREEN_CODES.has(code), false);
    }
  });

  // Decided 2026-11-12: System Attributes (ATTRIBUTE) and Lookup Values (LOV) stay assignable to authorized business roles — business modules
  // depend on them. This test fails if either is ever added to the protected set.
  it('leave every business resource, the personal Account settings, workflows, attributes and lookup values delegable', () => {
    const businessActions = RESOURCES.filter((resource) => !ADMINISTRATION_RESOURCE_CODES.has(resource.code)).flatMap((resource) => resource.actionCodes);
    expect(businessActions.length).toBeGreaterThan(0);
    for (const code of businessActions) flag(code, isAdministrationActionCode(code), false);

    for (const resourceCode of ['ACCOUNT', 'WORKFLOW', 'ATTRIBUTE', 'LOV', 'CUSTOMER', 'COMMUNITY', 'METER', 'TARIFF', 'BILL_RUN', 'SFTP_MONITOR', 'EMAIL_TEMPLATE', 'BUSINESS_AUDIT']) {
      flag(resourceCode, ADMINISTRATION_RESOURCE_CODES.has(resourceCode), false);
    }
  });

  it('name real sidebar pages: every protected sub-module and screen exists in the seed data, so the legacy tree cannot drift from them', () => {
    const subModuleCodes = new Set(SUB_MODULES.map((subModule) => subModule.code));
    const screenCodes = new Set(SCREENS.map((screen) => screen.code));
    for (const code of ADMINISTRATION_SUB_MODULE_CODES) flag(code, subModuleCodes.has(code), true);
    for (const code of ADMINISTRATION_SCREEN_CODES) flag(code, screenCodes.has(code), true);
  });

  it('seed an Action row for every platform code, so the boot-time grant sync can give SUPER_ADMIN each of them (it grants only codes that have an Action row)', () => {
    const seededCodes = new Set(ACTIONS.map((action) => action.code));
    for (const code of ADMINISTRATION_ACTION_CODES) flag(code, seededCodes.has(code), true);
  });

  it('do not reach into the sibling System Admin pages that are business configuration or business access management', () => {
    for (const code of ['USER_MANAGEMENT', 'ROLE_MANAGEMENT', 'POLICY_MANAGEMENT', 'ATTRIBUTES', 'LFM', 'DOCUMENT_SET_DEFINITION']) {
      flag(code, ADMINISTRATION_SUB_MODULE_CODES.has(code), false);
    }
  });

  it('administrationActionCodesIn picks the protected codes out of a list, once each and sorted', () => {
    expect(administrationActionCodesIn(['VIEW_CUSTOMER', 'VIEW_RESOURCE', 'EDIT_USER', 'VIEW_RESOURCE', 'TARIFF_VIEW'])).toEqual(['VIEW_RESOURCE']);
    expect(administrationActionCodesIn(['PLATFORM_ADMIN_EDIT', 'EDIT_ROLE'])).toEqual(['PLATFORM_ADMIN_EDIT']);
    expect(administrationActionCodesIn([])).toEqual([]);
    expect(administrationActionCodesIn(new Set(['VIEW_CUSTOMER']))).toEqual([]);
  });

  it('words a refusal in the singular and the plural', () => {
    expect(administrationGrantMessage(['VIEW_RESOURCE'])).toMatch(/^VIEW_RESOURCE is a platform permission: .*platform administrator \(SUPER_ADMIN\) alone/);
    expect(administrationGrantMessage(['PLATFORM_ADMIN_EDIT', 'PLATFORM_ADMIN_VIEW'])).toMatch(/^PLATFORM_ADMIN_EDIT, PLATFORM_ADMIN_VIEW are platform permissions: /);
    expect(businessGrantMessage(['TARIFF_VIEW'])).toMatch(/^TARIFF_VIEW is a business permission: a platform role or policy can list platform permissions only/);
    expect(businessGrantMessage(['TARIFF_VIEW', 'METER_VIEW'])).toMatch(/^TARIFF_VIEW, METER_VIEW are business permissions: /);
    // the refusal names what a platform policy MAY list — Roles and Policies included
    expect(businessGrantMessage(['TARIFF_VIEW'])).toMatch(/Roles and Policies/);
  });
});

// The other half of the model: a platform-ONLY role (SYSTEM_ADMIN, or one a platform administrator creates) is the PLATFORM administrator and has NO access to business data or business operations — no
// business route is open to it, by role or by permission. The codes it may hold are an ALLOW-LIST (the platform codes + the common ones: Account, System Attributes, Lookup Values, Roles, Policies — SYSTEM_SCOPE_PERMITTED_ACTION_CODES), so a
// code added to ANY other resource is the business's and a platform-only role never receives it. The one identity that holds more is the SUPER_ADMIN (cross-scope: every code but the business approvals —
// pinned in the last two tests of this block). IamService.getActionCodesGrantedByPoliciesForRoles applies both on every authorization read (iam-business-approval.spec.ts).
describe('the permissions a platform-only role may hold (SYSTEM_SCOPE_PERMITTED_ACTION_CODES — an allow-list) and the SUPER_ADMIN exception', () => {
  const flag = (label: string, actual: boolean, expected: boolean) => expect({ [label]: actual }).toEqual({ [label]: expected });
  const codesOf = (...resourceCodes: string[]) => RESOURCES.filter((resource) => resourceCodes.includes(resource.code)).flatMap((resource) => resource.actionCodes);

  it('the common resources are Account, System Attributes, Lookup Values and the Roles and Policies of the area the holder administers — nothing else (and the old alias says the same)', () => {
    expect([...COMMON_RESOURCE_CODES].sort()).toEqual(['ACCOUNT', 'ATTRIBUTE', 'LOV', 'POLICY', 'ROLE']);
    expect([...SUPER_ADMIN_SHARED_RESOURCE_CODES].sort()).toEqual(['ACCOUNT', 'ATTRIBUTE', 'LOV', 'POLICY', 'ROLE']);
  });

  it('are exactly the platform codes plus the codes of the common resources — and nothing of the business, Users included', () => {
    const expected = new Set<string>([...ADMINISTRATION_ACTION_CODES, ...codesOf('ACCOUNT', 'ATTRIBUTE', 'LOV', 'ROLE', 'POLICY')]);

    expect([...SYSTEM_SCOPE_PERMITTED_ACTION_CODES].sort()).toEqual([...expected].sort());
    expect([...SYSTEM_SCOPE_ACTION_CODES].sort()).toEqual([...expected].sort());
    expect([...COMMON_ACTION_CODES].sort()).toEqual(codesOf('ACCOUNT', 'ATTRIBUTE', 'LOV', 'ROLE', 'POLICY').sort());
  });

  it('include every platform code: the permission catalogue, the platform administrators / audit / configuration / operations, the reading-source connection and tests, the platform e-mail', () => {
    for (const code of [
      ACTION_CODES.VIEW_RESOURCE,
      ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE,
      ACTION_CODES.READING_SOURCE_TEST,
      ACTION_CODES.EMAIL_PLATFORM_MANAGE,
      ACTION_CODES.PLATFORM_ADMIN_CREATE,
      ACTION_CODES.PLATFORM_AUDIT_EXPORT,
      ACTION_CODES.PLATFORM_CONFIG_MANAGE,
      ACTION_CODES.PLATFORM_OPERATIONS_VIEW,
      ACTION_CODES.PLATFORM_INTEGRATION_MANAGE,
    ]) {
      flag(code, isSystemScopeRolePermittedActionCode(code), true);
    }
  });

  it("include the signed-in person's Account settings", () => {
    flag(ACTION_CODES.SETTINGS_PROFILE_VIEW, isSystemScopeRolePermittedActionCode(ACTION_CODES.SETTINGS_PROFILE_VIEW), true);
  });

  it("exclude the business's Users: a platform administrator's accounts are PLATFORM_ADMIN_*, and the business's users are the BUSINESS_ADMIN's", () => {
    for (const code of [ACTION_CODES.VIEW_USER, ACTION_CODES.CREATE_USER, ACTION_CODES.EDIT_USER, ACTION_CODES.DELETE_USER, ACTION_CODES.RESET_USER_PASSWORD]) {
      flag(code, isSystemScopeRolePermittedActionCode(code), false);
    }
  });

  it('include System Attributes and Lookup Values — the system configuration data, not business data', () => {
    for (const code of [ACTION_CODES.VIEW_ATTRIBUTE, ACTION_CODES.EDIT_ATTRIBUTE, ACTION_CODES.LOV_VIEW, ACTION_CODES.LOV_CREATE, ACTION_CODES.LOV_EDIT, ACTION_CODES.LOV_DELETE]) {
      flag(code, isSystemScopeRolePermittedActionCode(code), true);
    }
  });

  it("include the Roles and Policies codes — the SAME codes the business holds: a System role manages the System roles and policies with them (the ACTOR's scope, never the code, confines it)", () => {
    for (const code of [...codesOf('ROLE'), ...codesOf('POLICY')]) flag(code, isSystemScopeRolePermittedActionCode(code), true);
    for (const code of [ACTION_CODES.VIEW_ROLE, ACTION_CODES.CREATE_ROLE, ACTION_CODES.EDIT_ROLE, ACTION_CODES.DELETE_ROLE, ACTION_CODES.VIEW_POLICY, ACTION_CODES.CREATE_POLICY, ACTION_CODES.EDIT_POLICY, ACTION_CODES.DELETE_POLICY]) {
      flag(code, isSystemScopeRolePermittedActionCode(code), true);
    }
  });

  it("exclude a reading source's business side, the business e-mail and the Business Activity Audit", () => {
    for (const code of [
      ACTION_CODES.READING_SOURCE_VIEW,
      ACTION_CODES.READING_SOURCE_MANAGE,
      ACTION_CODES.READING_SOURCE_TRIGGER,
      ACTION_CODES.READING_SOURCE_RAW_VIEW,
      ACTION_CODES.READING_SOURCE_METER_IMPORT,
      ACTION_CODES.READING_SOURCE_METER_RESOLVE,
      // an integration source's business side: a SYSTEM_ADMIN (platform-only role) registers, maps, schedules and syncs nothing
      ACTION_CODES.INTEGRATION_SOURCE_VIEW,
      ACTION_CODES.INTEGRATION_SOURCE_MANAGE,
      ACTION_CODES.INTEGRATION_SOURCE_SYNC,
      ACTION_CODES.EMAIL_TEMPLATE_VIEW,
      ACTION_CODES.EMAIL_TEMPLATE_MANAGE,
      ACTION_CODES.EMAIL_EVENT_VIEW,
      ACTION_CODES.EMAIL_EVENT_ASSIGN,
      ACTION_CODES.BUSINESS_AUDIT_VIEW,
    ]) {
      flag(code, isSystemScopeRolePermittedActionCode(code), false);
    }
  });

  it('exclude every business resource, so a code added to one later is never a platform code (a business resource is any resource that is neither platform-only nor common)', () => {
    const business = RESOURCES.filter((resource) => !ADMINISTRATION_RESOURCE_CODES.has(resource.code) && !COMMON_RESOURCE_CODES.has(resource.code));

    expect(business.length).toBeGreaterThan(0);
    for (const resource of business) {
      for (const code of resource.actionCodes) flag(`${resource.code}: ${code}`, isSystemScopeRolePermittedActionCode(code), false);
    }
    for (const code of [ACTION_CODES.METER_VIEW, ACTION_CODES.TARIFF_VIEW, ACTION_CODES.TARIFF_APPROVE, ACTION_CODES.BILLING_VIEW, ACTION_CODES.BILLING_CANCEL]) {
      flag(code, isSystemScopeRolePermittedActionCode(code), false);
    }
  });

  it('are all real catalogue codes — a typo would permit nothing', () => {
    const known = new Set<string>(Object.values(ACTION_CODES));
    for (const code of SYSTEM_SCOPE_PERMITTED_ACTION_CODES) flag(code, known.has(code), true);
  });

  // The ONE identity that holds more: the SUPER_ADMIN is cross-scope — System Administration AND Business Administration — so it holds every code except the business approvals (separation of duties).
  it('the SUPER_ADMIN may hold every code except the business approvals: platform, common and business alike', () => {
    for (const code of Object.values(ACTION_CODES)) flag(code, isSuperAdminPermittedActionCode(code), !BUSINESS_APPROVAL_ACTION_CODES.has(code));
    for (const code of [ACTION_CODES.VIEW_USER, ACTION_CODES.METER_VIEW, ACTION_CODES.TARIFF_VIEW, ACTION_CODES.BILLING_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.BUSINESS_AUDIT_VIEW, ACTION_CODES.PLATFORM_ADMIN_CREATE]) {
      flag(code, isSuperAdminPermittedActionCode(code), true);
    }
    for (const code of [ACTION_CODES.TARIFF_APPROVE]) flag(code, isSuperAdminPermittedActionCode(code), false);
  });

  it('superAdminForbiddenActionCodesIn picks the business-approval codes out of a list, once each and sorted — nothing else', () => {
    expect(superAdminForbiddenActionCodesIn(['PLATFORM_ADMIN_VIEW', 'VIEW_ROLE', 'TARIFF_APPROVE', 'TARIFF_APPROVE', 'VIEW_RESOURCE'])).toEqual(['TARIFF_APPROVE']);
    expect(superAdminForbiddenActionCodesIn(['VIEW_USER'])).toEqual([]);
    expect(superAdminForbiddenActionCodesIn([])).toEqual([]);
    expect(superAdminForbiddenActionCodesIn(new Set(['PLATFORM_ADMIN_VIEW', 'LOV_VIEW']))).toEqual([]);
  });
});

// STRICT ISOLATION: every code is exactly one of platform / common / business, a platform role or policy may list platform + common, a business one business + common — so neither scope's roles can ever
// reach the other's APIs, whatever policy is attached (IamService.validateStatements / attachPolicyToRole and the resolver enforce it — their specs — this pins the partition they rely on).
describe('the permission partition (platform / common / business)', () => {
  const flag = (label: string, actual: boolean, expected: boolean) => expect({ [label]: actual }).toEqual({ [label]: expected });
  const everyCode = [...new Set<string>(Object.values(ACTION_CODES))];

  it('puts every code in exactly one bucket — platform, common or business', () => {
    for (const code of everyCode) {
      const buckets = [ADMINISTRATION_ACTION_CODES.has(code), COMMON_ACTION_CODES.has(code), !ADMINISTRATION_ACTION_CODES.has(code) && !COMMON_ACTION_CODES.has(code)].filter(Boolean).length;
      flag(code, buckets === 1, true);
    }
  });

  it('lets a PLATFORM role or policy list platform and common codes only, and a BUSINESS one business and common codes only', () => {
    for (const code of everyCode) {
      flag(`${code} @PLATFORM`, isCodeAllowedInScope(code, RBAC_SCOPE.SYSTEM), ADMINISTRATION_ACTION_CODES.has(code) || COMMON_ACTION_CODES.has(code));
      flag(`${code} @BUSINESS`, isCodeAllowedInScope(code, RBAC_SCOPE.BUSINESS), !ADMINISTRATION_ACTION_CODES.has(code));
    }
    // the two scopes only share the common codes
    for (const code of everyCode) {
      if (isCodeAllowedInScope(code, RBAC_SCOPE.SYSTEM) && isCodeAllowedInScope(code, RBAC_SCOPE.BUSINESS)) flag(`${code} is common`, COMMON_ACTION_CODES.has(code), true);
    }
  });

  it('keeps the named examples apart: a platform role cannot hold a business permission, a business role cannot hold a platform one', () => {
    for (const code of [ACTION_CODES.VIEW_USER, ACTION_CODES.TARIFF_APPROVE, ACTION_CODES.METER_VIEW, ACTION_CODES.BUSINESS_AUDIT_VIEW]) flag(code, isCodeAllowedInScope(code, RBAC_SCOPE.SYSTEM), false);
    for (const code of [ACTION_CODES.PLATFORM_ADMIN_EDIT, ACTION_CODES.PLATFORM_AUDIT_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE, ACTION_CODES.EMAIL_PLATFORM_MANAGE, ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE]) {
      flag(code, isCodeAllowedInScope(code, RBAC_SCOPE.BUSINESS), false);
    }
    // Roles and Policies are common: both scopes' roles and policies may list them
    for (const code of [ACTION_CODES.SETTINGS_PROFILE_VIEW, ACTION_CODES.LOV_VIEW, ACTION_CODES.VIEW_ATTRIBUTE, ACTION_CODES.VIEW_ROLE, ACTION_CODES.EDIT_ROLE, ACTION_CODES.VIEW_POLICY, ACTION_CODES.DELETE_POLICY]) {
      flag(`${code} (common) @PLATFORM`, isCodeAllowedInScope(code, RBAC_SCOPE.SYSTEM), true);
      flag(`${code} (common) @BUSINESS`, isCodeAllowedInScope(code, RBAC_SCOPE.BUSINESS), true);
    }
  });

  it('codesOutsideScope names the offenders once each and sorted', () => {
    expect(codesOutsideScope(['VIEW_USER', 'PLATFORM_ADMIN_VIEW', 'LOV_VIEW', 'VIEW_USER', 'TARIFF_VIEW', 'VIEW_ROLE'], RBAC_SCOPE.SYSTEM)).toEqual(['TARIFF_VIEW', 'VIEW_USER']);
    expect(codesOutsideScope(['VIEW_ROLE', 'PLATFORM_ADMIN_VIEW', 'LOV_VIEW', 'PLATFORM_AUDIT_VIEW'], RBAC_SCOPE.BUSINESS)).toEqual(['PLATFORM_ADMIN_VIEW', 'PLATFORM_AUDIT_VIEW']);
    expect(codesOutsideScope([], RBAC_SCOPE.SYSTEM)).toEqual([]);
    expect(codesOutsideScope(new Set(['LOV_VIEW']), RBAC_SCOPE.BUSINESS)).toEqual([]);
  });

  it('scopeOfCodes tells which scope a set of codes belongs to, and when it mixes both', () => {
    expect(scopeOfCodes(['PLATFORM_ADMIN_VIEW', 'LOV_VIEW'])).toEqual({ scope: RBAC_SCOPE.SYSTEM, mixed: false });
    expect(scopeOfCodes(['VIEW_USER', 'LOV_VIEW'])).toEqual({ scope: RBAC_SCOPE.BUSINESS, mixed: false });
    expect(scopeOfCodes(['LOV_VIEW', 'SETTINGS_PROFILE_VIEW'])).toEqual({ scope: null, mixed: false });
    // Roles and Policies are common: a set made of them belongs to neither scope by its codes — the scope is the owner's
    expect(scopeOfCodes(['VIEW_ROLE', 'EDIT_POLICY'])).toEqual({ scope: null, mixed: false });
    expect(scopeOfCodes([])).toEqual({ scope: null, mixed: false });
    expect(scopeOfCodes(['VIEW_USER', 'PLATFORM_ADMIN_VIEW'])).toEqual({ scope: RBAC_SCOPE.SYSTEM, mixed: true });
  });
});
