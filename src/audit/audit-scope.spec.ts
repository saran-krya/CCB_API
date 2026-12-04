import { ROLES } from '../common/constants/global';
import { SMTP_SETTINGS_AUDIT_MODULE } from '../mail/smtp-settings.constants';
import { INVITATION_AUDIT_MODULE } from '../modules/account-invitation/account-invitation.constants';
import { APP_BRANDING_AUDIT_MODULE } from '../modules/app-branding/app-branding.constants';
import { BILLING_CYCLE_AUDIT_MODULE_NAME } from '../modules/billing-cycle/billing-cycle.constants';
import { EMAIL_EVENT_AUDIT_MODULE } from '../modules/email-template/email-event.constants';
import { EMAIL_TEMPLATE_AUDIT_MODULE } from '../modules/email-template/email-template.constants';
import { FIELD_INSPECTION_AUDIT_MODULE_NAME } from '../modules/field-inspection/field-inspection.constants';
import { TARIFF_AUDIT_MODULE_NAME } from '../modules/tariff/tariff.constants';
import { AUDIT_MODULE } from './audit.constants';
import {
  AUDIT_AUDIENCE,
  AUDIT_MODULE_AUDIENCE,
  AUDIT_SCOPE,
  auditModulesOf,
  auditScopeCondition,
  isAuditModuleInScope,
} from './audit-scope';

// Pure checks on the audit-trail split (no database): which module's rows belong to the PLATFORM trail (SUPER_ADMIN's `GET /audit-logs`), which to the BUSINESS trail
// (Business Activity Audit, `GET /business-audit-logs`), which follow the subject or the actor of the row, and that a module nobody classified is in NEITHER trail.
// The point of the second block is that a module added to the application cannot silently appear — or silently stay unread — in the wrong trail: this spec fails until
// the new module is classified in audit-scope.ts.
describe('audit-scope — which trail a module\'s rows belong to', () => {
  describe('every module name the application writes is classified', () => {
    it.each(Object.entries(AUDIT_MODULE))('AUDIT_MODULE.%s (%s) is classified', (_key, moduleName) => {
      expect(AUDIT_MODULE_AUDIENCE[moduleName]).toBeDefined();
    });

    it('the module names a feature writes through its OWN constant (not through AUDIT_MODULE) are classified too', () => {
      const featureOwned = [
        SMTP_SETTINGS_AUDIT_MODULE,
        INVITATION_AUDIT_MODULE,
        APP_BRANDING_AUDIT_MODULE,
        EMAIL_EVENT_AUDIT_MODULE,
        EMAIL_TEMPLATE_AUDIT_MODULE,
        BILLING_CYCLE_AUDIT_MODULE_NAME,
        FIELD_INSPECTION_AUDIT_MODULE_NAME,
        TARIFF_AUDIT_MODULE_NAME,
      ];

      for (const moduleName of featureOwned) {
        expect(AUDIT_MODULE_AUDIENCE[moduleName]).toBeDefined();
      }
    });

    it('the modules written as a string literal (security policy, attributes) are classified', () => {
      expect(AUDIT_MODULE_AUDIENCE['security_policy']).toBe(AUDIT_AUDIENCE.PLATFORM);
      expect(AUDIT_MODULE_AUDIENCE['attributes']).toBe(AUDIT_AUDIENCE.ACTOR);
    });

    it('the rows of the retired Development / Phase / Provider / Cooling Service Agreement modules stay in the trail as business history', () => {
      for (const retired of ['developments', 'phases', 'providers', 'cooling_service_agreements']) {
        expect(AUDIT_MODULE_AUDIENCE[retired]).toBe(AUDIT_AUDIENCE.BUSINESS);
      }
    });

    it('nothing classified is unknown to AUDIT_MODULE except the retired modules (no stale entry for a module that never existed)', () => {
      const known = new Set<string>([...Object.values(AUDIT_MODULE), 'developments', 'phases', 'providers', 'cooling_service_agreements']);

      for (const moduleName of Object.keys(AUDIT_MODULE_AUDIENCE)) {
        expect(known.has(moduleName)).toBe(true);
      }
    });

    it('the classification cannot be changed at run time', () => {
      expect(Object.isFrozen(AUDIT_MODULE_AUDIENCE)).toBe(true);
    });
  });

  describe('the platform trail holds platform modules only, the business trail business modules only', () => {
    const platformModules = ['security', 'setup', 'security_policy', 'smtp_settings', 'app_branding', 'module_catalog', 'actions'];
    const businessModules = [
      'communities',
      'properties',
      'units',
      'customers',
      'registration-requests',
      'registration-document-rules',
      'Meter',
      'MeterAssetMapping',
      'MeterReading',
      'sftp',
      'FieldInspection',
      'Tariff',
      'billing_cycles',
      'BillRun',
      'BILLING_MANAGEMENT',
      'role_inline_policies',
      'user_inline_policies',
      'role_permissions',
    ];

    it('lists exactly the platform modules for the platform trail', () => {
      expect(auditModulesOf(AUDIT_AUDIENCE.PLATFORM)).toEqual([...platformModules].sort());
    });

    it('lists the business modules (and the retired ones) for the business trail', () => {
      expect(auditModulesOf(AUDIT_AUDIENCE.BUSINESS)).toEqual([...businessModules, 'developments', 'phases', 'providers', 'cooling_service_agreements'].sort());
    });

    it.each(platformModules)('%s is readable in the platform trail and NOT in the business trail', (moduleName) => {
      expect(isAuditModuleInScope(moduleName, AUDIT_SCOPE.PLATFORM)).toBe(true);
      expect(isAuditModuleInScope(moduleName, AUDIT_SCOPE.BUSINESS)).toBe(false);
    });

    it.each(businessModules)('%s is readable in the business trail and NOT in the platform trail', (moduleName) => {
      expect(isAuditModuleInScope(moduleName, AUDIT_SCOPE.BUSINESS)).toBe(true);
      expect(isAuditModuleInScope(moduleName, AUDIT_SCOPE.PLATFORM)).toBe(false);
    });

    it('the business trail holds no security event, no setup, no SMTP, branding or security-policy change — none of what only the platform may read', () => {
      for (const platformOnly of ['security', 'setup', 'smtp_settings', 'app_branding', 'security_policy']) {
        expect(isAuditModuleInScope(platformOnly, AUDIT_SCOPE.BUSINESS)).toBe(false);
      }
    });

    it('the platform trail holds no customer, billing, meter or tariff row — a SUPER_ADMIN has no access to business data', () => {
      for (const businessOnly of ['customers', 'BillRun', 'billing_cycles', 'Meter', 'MeterReading', 'Tariff', 'units', 'properties', 'communities']) {
        expect(isAuditModuleInScope(businessOnly, AUDIT_SCOPE.PLATFORM)).toBe(false);
      }
    });
  });

  describe('modules that both sides write follow the subject or the actor of the row', () => {
    it('rows about an account follow that account: users and user_roles', () => {
      expect(auditModulesOf(AUDIT_AUDIENCE.SUBJECT_USER)).toEqual(['user_roles', 'users']);
    });

    it('rows about a role follow that role — the role itself and what is attached to it: roles and role_policies', () => {
      expect(auditModulesOf(AUDIT_AUDIENCE.SUBJECT_ROLE)).toEqual(['role_policies', 'roles']);
    });

    it('rows about a policy follow that policy: policies', () => {
      expect(auditModulesOf(AUDIT_AUDIENCE.SUBJECT_POLICY)).toEqual(['policies']);
    });

    it('shared configuration follows who changed it: attributes, lookup values, e-mail templates and bindings, reading sources, integration sources, invitations', () => {
      expect(auditModulesOf(AUDIT_AUDIENCE.ACTOR)).toEqual(
        ['account_invitations', 'attributes', 'email_event_bindings', 'email_templates', 'integration_sources', 'lov', 'reading_sources'].sort(),
      );
    });

    it('such a module has rows in BOTH trails (which ones is decided per row)', () => {
      for (const moduleName of ['users', 'user_roles', 'roles', 'role_policies', 'policies', 'attributes', 'lov', 'email_templates', 'reading_sources', 'integration_sources', 'account_invitations']) {
        expect(isAuditModuleInScope(moduleName, AUDIT_SCOPE.PLATFORM)).toBe(true);
        expect(isAuditModuleInScope(moduleName, AUDIT_SCOPE.BUSINESS)).toBe(true);
      }
    });
  });

  describe('it fails closed', () => {
    it('a module nobody classified is in NEITHER trail', () => {
      expect(isAuditModuleInScope('some_future_module', AUDIT_SCOPE.PLATFORM)).toBe(false);
      expect(isAuditModuleInScope('some_future_module', AUDIT_SCOPE.BUSINESS)).toBe(false);
      expect(isAuditModuleInScope('', AUDIT_SCOPE.PLATFORM)).toBe(false);
    });

    it('a name that only LOOKS like a classified module (case, whitespace) is not it either', () => {
      expect(isAuditModuleInScope('Security', AUDIT_SCOPE.PLATFORM)).toBe(false);
      expect(isAuditModuleInScope('customers ', AUDIT_SCOPE.BUSINESS)).toBe(false);
      expect(isAuditModuleInScope('billrun', AUDIT_SCOPE.BUSINESS)).toBe(false);
    });

    it('an object prototype key is not a classified module (no inherited property is read as an audience)', () => {
      expect(isAuditModuleInScope('constructor', AUDIT_SCOPE.PLATFORM)).toBe(false);
      expect(isAuditModuleInScope('toString', AUDIT_SCOPE.BUSINESS)).toBe(false);
    });
  });

  describe('auditScopeCondition', () => {
    it('is written with bound parameters only: the module lists and the platform role are parameters, nothing is interpolated', () => {
      for (const scope of [AUDIT_SCOPE.PLATFORM, AUDIT_SCOPE.BUSINESS]) {
        const { sql, params } = auditScopeCondition(scope);

        expect(Object.keys(params).sort()).toEqual(
          ['auditActorModules', 'auditOwnModules', 'auditPlatformPolicies', 'auditPlatformRoles', 'auditSubjectPolicyModules', 'auditSubjectRoleModules', 'auditSubjectUserModules'].sort(),
        );
        expect(sql).toContain(':...auditOwnModules');
        expect(sql).toContain(':...auditSubjectUserModules');
        expect(sql).toContain(':...auditSubjectRoleModules');
        expect(sql).toContain(':...auditSubjectPolicyModules');
        expect(sql).toContain(':...auditActorModules');
        expect(sql).toContain(':...auditPlatformRoles');
        expect(sql).toContain(':...auditPlatformPolicies');
        expect(sql).not.toMatch(/'[a-z_]+'/); // no module name or role name is written into the SQL text
      }
    });

    it('the platform roles it looks for are SUPER_ADMIN and SYSTEM_ADMIN, and the platform policies their system-managed "<role> Policy"', () => {
      expect(auditScopeCondition(AUDIT_SCOPE.PLATFORM).params.auditPlatformRoles).toEqual([ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN]);
      expect(auditScopeCondition(AUDIT_SCOPE.BUSINESS).params.auditPlatformRoles).toEqual([ROLES.SUPER_ADMIN, ROLES.SYSTEM_ADMIN]);
      expect(auditScopeCondition(AUDIT_SCOPE.PLATFORM).params.auditPlatformPolicies).toEqual([`${ROLES.SUPER_ADMIN} Policy`, `${ROLES.SYSTEM_ADMIN} Policy`]);
    });

    it('the platform trail takes the platform modules as its own and keeps a subject / actor row only when it concerns a PLATFORM account, role or policy', () => {
      const { sql, params } = auditScopeCondition(AUDIT_SCOPE.PLATFORM);

      expect(params.auditOwnModules).toEqual(auditModulesOf(AUDIT_AUDIENCE.PLATFORM));
      expect(sql).not.toContain('NOT EXISTS');
      expect(sql.match(/EXISTS \(/g)).toHaveLength(4); // the subject user, the subject role, the subject policy and the actor
    });

    it('the business trail takes the business modules as its own and keeps a subject / actor row only when it does NOT concern a PLATFORM account, role or policy', () => {
      const { sql, params } = auditScopeCondition(AUDIT_SCOPE.BUSINESS);

      expect(params.auditOwnModules).toEqual(auditModulesOf(AUDIT_AUDIENCE.BUSINESS));
      expect(sql.match(/NOT EXISTS \(/g)).toHaveLength(4);
    });

    it('both trails use the same subject and actor module lists', () => {
      const platform = auditScopeCondition(AUDIT_SCOPE.PLATFORM).params;
      const business = auditScopeCondition(AUDIT_SCOPE.BUSINESS).params;

      expect(platform.auditSubjectUserModules).toEqual(business.auditSubjectUserModules);
      expect(platform.auditSubjectRoleModules).toEqual(business.auditSubjectRoleModules);
      expect(platform.auditSubjectPolicyModules).toEqual(business.auditSubjectPolicyModules);
      expect(platform.auditActorModules).toEqual(business.auditActorModules);
    });

    // A platform ROLE other than SUPER_ADMIN (a Platform Auditor, ...) is recorded in the scope registry; without this the rows about it, its policies and the accounts that hold it would fall into the
    // BUSINESS trail — and the business administrator would read the platform's administration. The registry is part of the SQL only once its (staged) table exists.
    it('without the scope registry the SQL never touches rbac_scopes (a database the staged migration has not reached still answers every audit read)', () => {
      for (const scope of [AUDIT_SCOPE.PLATFORM, AUDIT_SCOPE.BUSINESS]) {
        const { sql, params } = auditScopeCondition(scope);

        expect(sql).not.toContain('rbac_scopes');
        expect(params).not.toHaveProperty('auditRoleKind');
        expect(params).not.toHaveProperty('auditPolicyKind');
        expect(params).not.toHaveProperty('auditSystemScopes');
      }
    });

    it('with the scope registry, a role / policy recorded as PLATFORM counts as platform in every subject / actor clause — as bound parameters only', () => {
      for (const scope of [AUDIT_SCOPE.PLATFORM, AUDIT_SCOPE.BUSINESS]) {
        const { sql, params } = auditScopeCondition(scope, true);

        expect(sql).toContain('FROM rbac_scopes');
        expect(sql.match(/FROM rbac_scopes/g)).toHaveLength(4); // the account's roles (subject), the role (subject), the policy (subject) and the account's roles (actor)
        expect(sql).toContain(':auditRoleKind');
        expect(sql).toContain(':auditPolicyKind');
        expect(sql).toContain(':...auditSystemScopes');
        expect(sql).not.toMatch(/'[a-zA-Z_]+'/);
        expect(params.auditRoleKind).toBe('ROLE');
        expect(params.auditPolicyKind).toBe('POLICY');
        // the System scope's current value AND the one stored before the rename (2026-11-25): a legacy row still classifies as System
        expect(params.auditSystemScopes).toEqual(['SYSTEM', 'PLATFORM']);
      }
    });

    it('with the registry the trail split is still exclusive: the platform trail has no NOT EXISTS, the business trail negates every subject / actor clause', () => {
      expect(auditScopeCondition(AUDIT_SCOPE.PLATFORM, true).sql).not.toContain('NOT EXISTS');
      expect(auditScopeCondition(AUDIT_SCOPE.BUSINESS, true).sql.match(/NOT EXISTS \(/g)).toHaveLength(4);
    });

    it('no module is an "own" module of both trails, and no unclassified module is in either list', () => {
      const platformOwn = auditScopeCondition(AUDIT_SCOPE.PLATFORM).params.auditOwnModules as string[];
      const businessOwn = auditScopeCondition(AUDIT_SCOPE.BUSINESS).params.auditOwnModules as string[];

      expect(platformOwn.filter((moduleName) => businessOwn.includes(moduleName))).toEqual([]);
      for (const moduleName of [...platformOwn, ...businessOwn]) {
        expect(AUDIT_MODULE_AUDIENCE[moduleName]).toBeDefined();
      }
    });
  });
});
