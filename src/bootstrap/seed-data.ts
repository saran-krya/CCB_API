import { ACTION_CODES } from '../common/constants/action-codes.constants'
import { ROLES as ROLE_NAMES } from '../common/constants/global'

export interface SeedPModule {
  moduleName: string
  code: string
  type: 'MENU' | 'PAGE'
  icon?: string
  url?: string
  displayOrder: number
}

export interface SeedSubModule {
  pModuleCode: string
  name: string
  code: string
  icon?: string
  url?: string
  displayOrder: number
}

export interface SeedScreen {
  subModuleCode?: string
  pModuleCode?: string
  name: string
  code: string
  url?: string
  displayOrder: number
}

export interface SeedAction {
  screenCode: string
  name: string
  code: string
  description?: string
  parentActionCode?: string 
  displayOrder?: number 
}

export interface SeedRole {
  roleName: string
  roleDescription: string
  userCategoryName: string
  canBeReportingManager: boolean
}

export interface SeedRegistrationDocumentRule {
  documentType: string
  level: 'Identity' | 'Account' | 'Unit' | 'Payment'
  appliesToResident: 'Owner' | 'Tenant' | 'Both'
  appliesToAccount: 'Individual' | 'Corporate' | 'Both'
  appliesToContactType: 'Self' | 'Authorized Representative' | 'Manager on License' | 'Any'
  requirement: 'Mandatory' | 'Optional' | 'Not Applicable'
  displayOrder: number
}


export const PMODULES: SeedPModule[] = [
  {
    moduleName: 'Dashboard',
    code: 'DASHBOARD',
    type: 'PAGE',
    icon: 'LayoutDashboard',
    url: '/business/dashboard',
    displayOrder: 1,
  },
  {
    // No url of its own any more — Community, Property and Unit are
    // independent, peer business-configuration modules (confirmed requirement), not a single page
    // with nested drill-down. This now groups them the same way SYSTEM_ADMIN/METER_MANAGEMENT group
    // their own independent children: each child SubModule below carries its own url, including
    // Community's own ('COMMUNITY' -> '/communities', already seeded further down this file).
    moduleName: 'Community Management',
    code: 'COMMUNITY_MANAGEMENT',
    type: 'MENU',
    icon: 'Building2',
    displayOrder: 2,
  },
  {
    moduleName: 'Customer Management',
    code: 'CUSTOMER_MANAGEMENT',
    type: 'MENU',
    icon: 'Users',
    displayOrder: 3,
  },
  {
    moduleName: 'Meter Management',
    code: 'METER_MANAGEMENT',
    type: 'MENU',
    icon: 'Activity',
    displayOrder: 4,
  },
  {
    moduleName: 'Billing Management',
    code: 'BILLING_MANAGEMENT',
    type: 'MENU',
    icon: 'Receipt',
    displayOrder: 5,
  },
  {
    moduleName: 'System Admin',
    code: 'SYSTEM_ADMIN',
    type: 'MENU',
    icon: 'Server',
    displayOrder: 99,
  },
  {
    moduleName: 'Business Admin',
    code: 'BUSINESS_ADMIN',
    type: 'MENU',
    icon: 'Briefcase',
    displayOrder: 100,
  },
  {
    moduleName: 'Finance',
    code: 'FINANCE',
    type: 'MENU',
    icon: 'DollarSign',
    displayOrder: 101,
  },
  // Personal Settings and Security host the Settings pages every user can reach from the header (/settings/...). They are in
  // the catalogue ONLY so each page's VIEW/UPDATE grant can be managed like any other permission (Policy editor, Role
  // permissions); the web app never lists them in the sidebar — Settings has its own navigation, which always shows these
  // links (a page without its VIEW grant answers with an access-denied panel). System Settings is not here: it is the
  // platform's (PLATFORM_CONFIG_VIEW / _MANAGE) and no business role can hold it.
  {
    moduleName: 'Personal Settings',
    code: 'PERSONAL_SETTINGS',
    type: 'MENU',
    icon: 'UserCog',
    displayOrder: 102,
  },
  {
    moduleName: 'Security',
    code: 'SECURITY_SETTINGS',
    type: 'MENU',
    icon: 'ShieldCheck',
    displayOrder: 103,
  },
]


export const SUB_MODULES: SeedSubModule[] = [
  {
    pModuleCode: 'CUSTOMER_MANAGEMENT',
    name: 'Customer List',
    code: 'CUSTOMER_LIST',
    icon: 'Users',
    url: '/business/customers',
    displayOrder: 1,
  },
  {
    pModuleCode: 'CUSTOMER_MANAGEMENT',
    name: 'Registration Requests',
    code: 'REGISTRATION_REQUESTS',
    icon: 'UserPlus',
    url: '/business/customers/registration-requests',
    displayOrder: 2,
  },
  {
    pModuleCode: 'CUSTOMER_MANAGEMENT',
    name: 'Service Requests & Tickets',
    code: 'SERVICE_REQUESTS_TICKETS',
    icon: 'Ticket',
    url: '/business/customers/tickets',
    displayOrder: 3,
  },
  {
    pModuleCode: 'CUSTOMER_MANAGEMENT',
    name: 'Registration Approval',
    code: 'REGISTRATION_APPROVAL',
    icon: 'ShieldCheck',
    url: '/business/customers/registration-approvals',
    displayOrder: 4,
  },

  {
    pModuleCode: 'METER_MANAGEMENT',
    name: 'Meter Information',
    code: 'METER_LIST',
    icon: 'Activity',
    url: '/business/meters',
    displayOrder: 1,
  },
  {
    pModuleCode: 'METER_MANAGEMENT',
    name: 'Meter Reading Operations',
    code: 'SFTP_MONITOR',
    icon: 'FolderSync',
    url: '/business/meter-readings',
    displayOrder: 3,
  },
  {
    pModuleCode: 'METER_MANAGEMENT',
    name: 'Daily Meter Readings',
    code: 'DAILY_METER_READINGS',
    icon: 'BarChart2',
    url: '/business/meter-readings/daily',
    displayOrder: 4,
  },
  {
    pModuleCode: 'METER_MANAGEMENT',
    name: 'Billing Readiness',
    code: 'BILLING_READINESS',
    icon: 'BadgeCheck',
    url: '/business/meter-readings/billing-readiness',
    displayOrder: 5,
  },
  {
    pModuleCode: 'METER_MANAGEMENT',
    name: 'Meter Inventory',
    code: 'METER_INVENTORY',
    icon: 'Gauge',
    url: '/business/meters/inventory',
    displayOrder: 6,
  },

  {
    pModuleCode: 'BILLING_MANAGEMENT',
    name: 'Billing Dashboard',
    code: 'BILLING_DASHBOARD',
    icon: 'TrendingUp',
    url: '/business/billing',
    displayOrder: 1,
  },
  {
    pModuleCode: 'BILLING_MANAGEMENT',
    name: 'Generate Bills',
    code: 'GENERATE_BILLS',
    icon: 'FileText',
    url: '/business/billing/generate',
    displayOrder: 2,
  },
  {
    pModuleCode: 'BILLING_MANAGEMENT',
    name: 'Bill Register',
    code: 'BILL_REGISTER',
    icon: 'CheckCircle2',
    url: '/business/billing/register',
    displayOrder: 3,
  },
  {
    pModuleCode: 'BILLING_MANAGEMENT',
    name: 'Manage Invoices',
    code: 'MANAGE_INVOICES',
    icon: 'Paperclip',
    url: '/business/billing/invoices',
    displayOrder: 4,
  },
  {
    pModuleCode: 'BILLING_MANAGEMENT',
    name: 'Payments',
    code: 'PAYMENTS',
    icon: 'DollarSign',
    url: '/business/billing/payments',
    displayOrder: 5,
  },
  // Added when Finance review of Bill Run Requests was relocated here from Meter Management →
  // Billing Readiness (which stays view-only — see BILLING_READINESS_BILL_RUN's own comment).
  // Reuses the SAME screen/actions (BILLING_READINESS_BILL_RUN / BILL_RUN_VIEW/SUBMIT/APPROVE) —
  // an Action belongs to exactly one Screen (see action.entity.ts's single screenId FK), so this is
  // a genuine re-home of the existing screen's subModuleCode, not a duplicate RBAC tree. No new
  // action/permission codes were introduced for this move.
  {
    pModuleCode: 'BILLING_MANAGEMENT',
    name: 'Bill Run Register',
    code: 'BILL_RUN_REGISTER',
    icon: 'ClipboardCheck',
    url: '/business/billing/bill-runs',
    displayOrder: 6,
  },

  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'User Management',
    code: 'USER_MANAGEMENT',
    icon: 'UserCog',
    displayOrder: 1,
  },
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Role Management',
    code: 'ROLE_MANAGEMENT',
    icon: 'KeyRound',
    url: '/system/roles',
    displayOrder: 2,
  },
  // Policy Management and Resource Catalog — IAM administration, siblings of Role Management under
  // the existing System Admin module rather than new top-level sidebar modules (per the explicit
  // navigation-architecture instruction: reuse PModule->SubModule->Screen->Action, don't bypass it).
  // Both are permission-guarded at the backend (@Permission on PolicyController/
  // ResourceController/RolePolicyController: the ONE set of common POLICY / ROLE codes, for both administration areas) — these SubModule/Screen/
  // Action rows control sidebar VISIBILITY only, never the real authorization boundary.
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Policy Management',
    code: 'POLICY_MANAGEMENT',
    icon: 'ShieldCheck',
    url: '/system/policies',
    displayOrder: 3,
  },
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Resource Catalog',
    code: 'RESOURCE_CATALOG',
    icon: 'Boxes',
    url: '/system/resources',
    displayOrder: 4,
  },
  // E-mail templates and the events that send them — the BUSINESS side (customer, billing, workflow and operations mail), administered by the BUSINESS_ADMIN. The platform's own
  // (system / authentication) templates stay in the SUPER_ADMIN console (/platform/settings/email-templates). Sidebar visibility only: the boundary is @Permission on the routes.
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'E-mail Templates',
    code: 'EMAIL_TEMPLATES',
    icon: 'Mail',
    url: '/business/email-templates',
    displayOrder: 10,
  },
  // Business Activity Audit — the BUSINESS audit trail (src/audit/business-audit-log.controller.ts), the BUSINESS_ADMIN's and delegable. The platform's own audit trail is the SUPER_ADMIN
  // console's (/platform/audit/logs). Sidebar VISIBILITY only: the boundary is @Permission(BUSINESS_AUDIT_VIEW) on the routes.
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Business Activity Audit',
    code: 'BUSINESS_AUDIT',
    icon: 'ClipboardCheck',
    url: '/business/audit-log',
    displayOrder: 11,
  },
  // ── PLATFORM RBAC (docs/PLATFORM_RBAC.md) ─────────────────────────────────────────────────────────────────────────────────────────────
  // The sub-modules / screens that host the PLATFORM permissions (administration-permissions.ts ADMINISTRATION_SUB_MODULE_CODES / _SCREEN_CODES): they exist so the permission codes have a
  // place in the catalogue (an Action needs a Screen) and are hidden from the business permission tree editor. Sidebar VISIBILITY only; the boundary is @Permission on the routes. A platform
  // administrator's navigation is the platform console's (CCB_Web admin-console-nav.ts), not these rows.
  { pModuleCode: 'SYSTEM_ADMIN', name: 'Platform Administrators', code: 'PLATFORM_ADMINISTRATORS', icon: 'UserCog', url: '/system/users', displayOrder: 12 },
  { pModuleCode: 'SYSTEM_ADMIN', name: 'Platform Audit', code: 'PLATFORM_AUDIT', icon: 'ScrollText', url: '/system/audit-log', displayOrder: 15 },
  { pModuleCode: 'SYSTEM_ADMIN', name: 'Platform Configuration', code: 'PLATFORM_CONFIGURATION', icon: 'Settings', url: '/system/settings/smtp', displayOrder: 16 },
  { pModuleCode: 'SYSTEM_ADMIN', name: 'Platform Operations', code: 'PLATFORM_OPERATIONS', icon: 'Activity', url: '/system/operations/health', displayOrder: 17 },
  // Meter Reading Sources — split by responsibility (see modules/iam/administration-permissions.ts): the business side (register, settings, mapping, run, monitor) is delegable; the
  // platform side (connection and tests) is filtered action by action. Sidebar VISIBILITY only; the boundary is @Permission on the routes.
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Meter Reading Sources',
    code: 'READING_SOURCES',
    icon: 'Plug',
    url: '/business/integrations/meter-reading-sources',
    displayOrder: 9,
  },
  // Integrations (EPMS / PMS / ERP / CRM master-data feeds) — split by responsibility (docs/INTEGRATION_RESPONSIBILITIES.md): the business side (register, mapping, schedule, run, monitor) is delegable;
  // the connection (base URL, credentials, webhook secret) is the platform permission PLATFORM_INTEGRATION_MANAGE and lives in the platform console. The stored address is the console's list (as
  // for the reading sources); the business menu maps this entry to its own page (web route-map.ts). Sidebar VISIBILITY only; the boundary is @Permission on the routes.
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Integrations',
    code: 'INTEGRATION_SOURCES',
    icon: 'Cable',
    url: '/business/integrations/sources',
    displayOrder: 8,
  },
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Attributes',
    code: 'ATTRIBUTES',
    icon: 'SlidersHorizontal',
    url: '/system/business-parameters',
    displayOrder: 5,
  },
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Lookup Field Master',
    code: 'LFM',
    icon: 'ListChecks',
    url: '/system/lookup-values',
    displayOrder: 6,
  },
  {
    pModuleCode: 'SYSTEM_ADMIN',
    name: 'Document Set Definition',
    code: 'DOCUMENT_SET_DEFINITION',
    icon: 'FileCheck2',
    displayOrder: 7,
  },

  {
    pModuleCode: 'BUSINESS_ADMIN',
    name: 'Tariff Configuration',
    code: 'TARIFF_CONFIG',
    icon: 'Tag',
    url: '/business/billing-configuration/tariffs',
    displayOrder: 1,
  },
  {
    pModuleCode: 'BUSINESS_ADMIN',
    name: 'Billing Cycle Configuration',
    code: 'BILLING_CYCLE_CONFIG',
    icon: 'CalendarRange',
    displayOrder: 2,
  },
  // Centralized, READ-ONLY approval visibility/queue over Tariff + Bill Run (Billing Cycle
  // deliberately excluded this phase — it keeps its own existing Finance approval screen,
  // untouched). Workflow performs no approve/reject/return mutation of its own — every item links
  // back to its real, authoritative domain screen (Tariff Approval / Bill Run Register) to act.
  {
    pModuleCode: 'BUSINESS_ADMIN',
    name: 'Workflow',
    code: 'WORKFLOW',
    icon: 'GitBranch',
    displayOrder: 3,
  },
  {
    pModuleCode: 'FINANCE',
    name: 'Tariff Approval',
    code: 'TARIFF_APPROVAL',
    icon: 'BadgeCheck',
    displayOrder: 1,
  },
  {
    pModuleCode: 'FINANCE',
    name: 'Billing Cycle Approval',
    code: 'BILLING_CYCLE_APPROVAL',
    icon: 'CalendarCheck',
    displayOrder: 2,
  },

  // Personal Settings and Security — one sub-module and one screen per Settings page (see the PERSONAL_SETTINGS module above).
  {
    pModuleCode: 'PERSONAL_SETTINGS',
    name: 'Profile',
    code: 'SETTINGS_PROFILE',
    icon: 'UserRound',
    url: '/settings/profile',
    displayOrder: 1,
  },
  {
    pModuleCode: 'PERSONAL_SETTINGS',
    name: 'Appearance',
    code: 'SETTINGS_APPEARANCE',
    icon: 'Palette',
    url: '/settings/appearance',
    displayOrder: 2,
  },
  {
    pModuleCode: 'PERSONAL_SETTINGS',
    name: 'Regional Preferences',
    code: 'SETTINGS_REGIONAL',
    icon: 'Globe',
    url: '/settings/regional',
    displayOrder: 3,
  },
  {
    pModuleCode: 'PERSONAL_SETTINGS',
    name: 'Display Preferences',
    code: 'SETTINGS_DISPLAY',
    icon: 'LayoutTemplate',
    url: '/settings/display',
    displayOrder: 4,
  },
  {
    pModuleCode: 'PERSONAL_SETTINGS',
    name: 'Notifications',
    code: 'SETTINGS_NOTIFICATIONS',
    icon: 'Bell',
    url: '/settings/notifications',
    displayOrder: 5,
  },
  {
    pModuleCode: 'SECURITY_SETTINGS',
    name: 'Change Password',
    code: 'SETTINGS_PASSWORD',
    icon: 'KeyRound',
    url: '/settings/security/password',
    displayOrder: 1,
  },
  {
    pModuleCode: 'SECURITY_SETTINGS',
    name: 'Active Sessions',
    code: 'SETTINGS_SESSIONS',
    icon: 'Monitor',
    url: '/settings/security/sessions',
    displayOrder: 2,
  },
  {
    pModuleCode: 'SECURITY_SETTINGS',
    name: 'Login History',
    code: 'SETTINGS_LOGIN_HISTORY',
    icon: 'History',
    url: '/settings/security/history',
    displayOrder: 3,
  },
]


export const SCREENS: SeedScreen[] = [
  {
    subModuleCode: 'USER_MANAGEMENT',
    name: 'Userslist',
    code: 'USER_LIST',
    url: '/system/users',
    displayOrder: 1,
  },
  {
    subModuleCode: 'ROLE_MANAGEMENT',
    name: 'Roles',
    code: 'ROLE',
    url: '/system/roles',
    displayOrder: 1,
  },
  {
    subModuleCode: 'POLICY_MANAGEMENT',
    name: 'Policies',
    code: 'POLICY',
    url: '/system/policies',
    displayOrder: 1,
  },
  {
    subModuleCode: 'RESOURCE_CATALOG',
    name: 'Resources',
    code: 'RESOURCE',
    url: '/system/resources',
    displayOrder: 1,
  },
  {
    subModuleCode: 'READING_SOURCES',
    name: 'Meter Reading Sources',
    code: 'READING_SOURCES',
    url: '/business/integrations/meter-reading-sources',
    displayOrder: 1,
  },
  {
    subModuleCode: 'INTEGRATION_SOURCES',
    name: 'Integrations',
    code: 'INTEGRATION_SOURCES',
    url: '/business/integrations/sources',
    displayOrder: 1,
  },
  {
    subModuleCode: 'EMAIL_TEMPLATES',
    name: 'E-mail Templates',
    code: 'EMAIL_TEMPLATES',
    url: '/business/email-templates',
    displayOrder: 1,
  },
  {
    subModuleCode: 'BUSINESS_AUDIT',
    name: 'Business Activity Audit',
    code: 'BUSINESS_AUDIT',
    url: '/business/audit-log',
    displayOrder: 1,
  },
  // Platform RBAC screens — one per platform sub-module (see the SUB_MODULES note above).
  { subModuleCode: 'PLATFORM_ADMINISTRATORS', name: 'Platform Administrators', code: 'PLATFORM_ADMINISTRATORS', url: '/system/users', displayOrder: 1 },
  { subModuleCode: 'PLATFORM_AUDIT', name: 'Platform Audit', code: 'PLATFORM_AUDIT', url: '/system/audit-log', displayOrder: 1 },
  { subModuleCode: 'PLATFORM_CONFIGURATION', name: 'Platform Configuration', code: 'PLATFORM_CONFIGURATION', url: '/system/settings/smtp', displayOrder: 1 },
  { subModuleCode: 'PLATFORM_OPERATIONS', name: 'Platform Operations', code: 'PLATFORM_OPERATIONS', url: '/system/operations/health', displayOrder: 1 },
  {
    subModuleCode: 'ATTRIBUTES',
    name: 'Attributes',
    code: 'ATTRIBUTES',
    url: '/system/business-parameters',
    displayOrder: 1,
  },
  {
    subModuleCode: 'LFM',
    name: 'Lookup Field Master',
    code: 'LFM',
    url: '/system/lookup-values',
    displayOrder: 1,
  },
  {
    subModuleCode: 'DOCUMENT_SET_DEFINITION',
    name: 'Document Set Definition',
    code: 'DOCUMENT_SET_DEFINITION',
    url: '/system/document-set-definition',
    displayOrder: 1,
  },

  {
    subModuleCode: 'TARIFF_CONFIG',
    name: 'Tariff Configuration',
    code: 'TARIFF_CONFIG',
    url: '/business/billing-configuration/tariffs',
    displayOrder: 1,
  },
  {
    subModuleCode: 'WORKFLOW',
    name: 'Workflow',
    code: 'WORKFLOW',
    url: '/business/billing-configuration/workflows',
    displayOrder: 1,
  },
  {
    subModuleCode: 'TARIFF_APPROVAL',
    name: 'Tariff Approval',
    code: 'TARIFF_APPROVAL',
    url: '/business/finance/tariff-approvals',
    displayOrder: 1,
  },
  {
    subModuleCode: 'BILLING_CYCLE_APPROVAL',
    name: 'Billing Cycle Approval',
    code: 'BILLING_CYCLE_APPROVAL',
    url: '/business/finance/billing-cycle-approvals',
    displayOrder: 1,
  },
  {
    subModuleCode: 'BILLING_CYCLE_CONFIG',
    name: 'Billing Cycle Configuration',
    code: 'BILLING_CYCLE',
    url: '/business/billing-configuration/cycles',
    displayOrder: 1,
  },

  {
    pModuleCode: 'COMMUNITY_MANAGEMENT',
    name: 'Community',
    code: 'COMMUNITY',
    url: '/business/communities',
    displayOrder: 1,
  },
  {
    // Independent top-level sidebar entry (own url), same as Community's row above — these five
    // sub-modules are peer business-configuration modules, not a drill-down tree rooted at Community
    // (confirmed business requirement: each must be independently reachable from the sidebar, with
    // Community/Property relationships preserved via contextual links instead of nested URLs).
    pModuleCode: 'COMMUNITY_MANAGEMENT',
    name: 'Property',
    code: 'PROPERTY',
    url: '/business/properties',
    displayOrder: 2,
  },
  {
    pModuleCode: 'COMMUNITY_MANAGEMENT',
    name: 'Unit',
    code: 'UNIT',
    url: '/business/units',
    displayOrder: 3,
  },
  {
    subModuleCode: 'CUSTOMER_LIST',
    name: 'Customer',
    code: 'CUSTOMER',
    url: '/business/customers',
    displayOrder: 1,
  },
  {
    subModuleCode: 'REGISTRATION_REQUESTS',
    name: 'Registration Requests',
    code: 'REGISTRATION_REQUESTS',
    url: '/business/customers/registration-requests',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SERVICE_REQUESTS_TICKETS',
    name: 'Service Requests & Tickets',
    code: 'SERVICE_REQUESTS_TICKETS',
    url: '/business/customers/tickets',
    displayOrder: 1,
  },
  {
    subModuleCode: 'REGISTRATION_APPROVAL',
    name: 'Registration Approval',
    code: 'REGISTRATION_APPROVAL',
    url: '/business/customers/registration-approvals',
    displayOrder: 1,
  },

  {
    subModuleCode: 'METER_LIST',
    name: 'Meter Information',
    code: 'METER_LIST',
    url: '/business/meters',
    displayOrder: 1,
  },
  // Added because METER_READING_APPROVE's own seed entry below references this exact screenCode
  // ("Deliberately on the DAILY_METER_READINGS screen, not METER_LIST") but no Screen row with this
  // code ever existed — confirmed via the Policy editor/sidebar mismatch audit: ensureCriticalDefaults
  // silently skips an Action whose screenCode doesn't resolve ("Screen ... not found"), so
  // METER_READING_APPROVE was never actually created in the actions table despite being a real,
  // backend-enforced @Permission code on the Daily Meter Readings approve/revoke routes. This also
  // explains why SUPER_ADMIN never held it: ensureAdminPolicyGrants only grants codes present in the
  // (isActive) actions table.
  {
    subModuleCode: 'DAILY_METER_READINGS',
    name: 'Daily Meter Readings',
    code: 'DAILY_METER_READINGS',
    url: '/business/meter-readings/daily',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SFTP_MONITOR',
    name: 'Meter Reading Operations',
    code: 'SFTP_MONITOR',
    url: '/business/meter-readings',
    displayOrder: 1,
  },
  // Billing Readiness's 4 product TABS (Dashboard, Property Billing Readiness, Anomaly Review,
  // Readings List) are UI navigation only — the RBAC boundary is this ONE screen, matching the
  // sub-module 1:1 exactly like Meter Information (METER_LIST screen == METER_LIST sub-module).
  // The screen holds exactly ONE action, BILLING_READINESS_VIEW (see that action's own comment) —
  // holding it grants every tab; none of the 4 tabs has, or should have, its own permission. A prior
  // version of this file gave each tab its own bare Screen row "for visibility" (including two with
  // zero actions — a real structural landmine, see git history), then a later version split viewing
  // into two separate actions (Dashboard vs. Property) before merging back to one on explicit
  // request. Tab visibility is derived from this single action grant in
  // useBillingReadinessTabAccess.ts, never from a per-tab screen or a per-tab permission.
  {
    subModuleCode: 'BILLING_READINESS',
    name: 'Billing Readiness',
    code: 'BILLING_READINESS',
    url: '/business/meter-readings/billing-readiness',
    displayOrder: 1,
  },
  // Finance's actual review/approve/reject/return workflow for this screen now lives at
  // /billing/bill-run-register (Billing Management → Bill Run Register — see the BILL_RUN_REGISTER
  // sub-module above). This screen row is re-homed there (real move — see the migration that
  // updates the already-live screen's sub_module_id, since ensureCriticalDefaults() only backfills
  // screens that don't exist yet and never retroactively moves an existing one).
  // /meters/billing-readiness/bill-run stays a real, visible tab (gated on the same BILL_RUN_VIEW
  // action), but is intentionally VIEW ONLY there — no Approve/Reject/Return/Resubmit UI renders on
  // that tab regardless of the viewer's BILL_RUN_APPROVE grant. This is a UI-only simplification,
  // not a security boundary: the backend enforces via the same @Permission('BILL_RUN_APPROVE')
  // guard wherever it's called from, so nothing here weakens backend authorization.
  {
    subModuleCode: 'BILL_RUN_REGISTER',
    name: 'Bill Run Register',
    code: 'BILLING_READINESS_BILL_RUN',
    url: '/business/billing/bill-runs',
    displayOrder: 1,
  },
  {
    subModuleCode: 'METER_INVENTORY',
    name: 'Meter Inventory',
    code: 'METER_INVENTORY',
    url: '/business/meters/inventory',
    displayOrder: 1,
  },
  // BILL_REGISTER is one of 5 sub-modules already reserved under the BILLING_MANAGEMENT module
  // (pmodule + these 5 sub-modules existed in this seed data before any Billing Management
  // implementation — real, pre-planned RBAC scaffolding, not newly invented here). Only this one
  // screen is populated for Phase 1-2 (the real Bills list) — GENERATE_BILLS/BILLING_DASHBOARD/
  // MANAGE_INVOICES/PAYMENTS stay bare (zero screens) until a later phase actually needs them; see
  // this feature's own design doc for why "Generate Bills" as a manual-trigger screen was
  // deliberately NOT built (generation is a consequence of Bill Run approval, never a standalone
  // user action).
  {
    subModuleCode: 'BILL_REGISTER',
    name: 'Bill Register',
    code: 'BILL_REGISTER_SCREEN',
    url: '/business/billing/register',
    displayOrder: 1,
  },

  // Personal Settings and Security pages. Each screen holds a VIEW action and, where the page changes anything, an UPDATE
  // action — independent of each other (neither is the other's parent).
  {
    subModuleCode: 'SETTINGS_PROFILE',
    name: 'Profile',
    code: 'SETTINGS_PROFILE',
    url: '/settings/profile',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_APPEARANCE',
    name: 'Appearance',
    code: 'SETTINGS_APPEARANCE',
    url: '/settings/appearance',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_REGIONAL',
    name: 'Regional Preferences',
    code: 'SETTINGS_REGIONAL',
    url: '/settings/regional',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_DISPLAY',
    name: 'Display Preferences',
    code: 'SETTINGS_DISPLAY',
    url: '/settings/display',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_NOTIFICATIONS',
    name: 'Notifications',
    code: 'SETTINGS_NOTIFICATIONS',
    url: '/settings/notifications',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_PASSWORD',
    name: 'Change Password',
    code: 'SETTINGS_PASSWORD',
    url: '/settings/security/password',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_SESSIONS',
    name: 'Active Sessions',
    code: 'SETTINGS_SESSIONS',
    url: '/settings/security/sessions',
    displayOrder: 1,
  },
  {
    subModuleCode: 'SETTINGS_LOGIN_HISTORY',
    name: 'Login History',
    code: 'SETTINGS_LOGIN_HISTORY',
    url: '/settings/security/history',
    displayOrder: 1,
  },
]


export const ACTIONS: SeedAction[] = [
  // USER_OVERVIEW retired — it was the live code (VIEW_USER was dead at the time), but its own name
  // was itself tab-specific ("Overview" names a screen, not the Users resource's View capability).
  // 1792900000000-RenameUserOverviewToViewUser.ts swapped the two rows' isActive flags instead, so
  // VIEW_USER (restored below, name unchanged — "View Users", already matching every other
  // resource's own View-action naming) is now the one, correctly-named survivor. Not re-added here.
  {
    screenCode: 'USER_LIST',
    name: 'View Users',
    code: ACTION_CODES.VIEW_USER,
    description: 'View the user list and user detail pages',
  },
  {
    screenCode: 'USER_LIST',
    name: 'Create User',
    code: ACTION_CODES.CREATE_USER,
    description: 'Access the create-user form',
  },
  {
    screenCode: 'USER_LIST',
    name: 'Edit User',
    code: ACTION_CODES.EDIT_USER,
    description: 'Access the edit-user form',
  },
  {
    screenCode: 'USER_LIST',
    name: 'Delete User',
    code: ACTION_CODES.DELETE_USER,
    description: 'Delete a user',
  },
  // Separate from EDIT_USER deliberately — editing a user's profile fields (name, email, role) and
  // controlling their sign-in credentials (reset/disable password, revoke sessions) are different
  // levels of sensitivity; an org can grant one without the other. Backs the "Manage sign-in access"
  // actions on the User Details page's Security Credentials tab.
  {
    screenCode: 'USER_LIST',
    name: 'Reset User Password',
    code: ACTION_CODES.RESET_USER_PASSWORD,
    description: "Reset or disable another user's sign-in password, and revoke their active sessions",
    parentActionCode: ACTION_CODES.EDIT_USER,
  },

  {
    screenCode: 'ROLE',
    name: 'View Roles',
    code: ACTION_CODES.VIEW_ROLE,
    description: 'View the role list',
  },
  {
    screenCode: 'ROLE',
    name: 'Create Role',
    code: ACTION_CODES.CREATE_ROLE,
    description: 'Access the create-role form',
  },
  {
    screenCode: 'ROLE',
    name: 'Edit Role',
    code: ACTION_CODES.EDIT_ROLE,
    description: 'Access the edit-role and permissions form',
  },
  {
    screenCode: 'ROLE',
    name: 'Delete Role',
    code: ACTION_CODES.DELETE_ROLE,
    description: 'Delete a role',
  },

  // The POLICY codes (VIEW/CREATE/EDIT/DELETE_POLICY) are the real permissions of the Policy routes (PolicyController is @Permission-guarded), held by
  // the BUSINESS_ADMIN through its system policy and by any role the BUSINESS_ADMIN lets manage policies — always within what the author holds itself
  // (PolicyAccessService) — and, being COMMON codes (administration-permissions.ts), by the SYSTEM_ADMIN and any system role it lets manage policies: the actor's own scope decides whether a
  // request reaches System or Business roles and policies. VIEW_RESOURCE is the one exception: the system permission catalogue is System Administration's (IamService.findAllResources) and
  // this code only makes its sidebar link reachable (nav-only, no policy can list it).
  {
    screenCode: 'POLICY',
    name: 'View Policies',
    code: ACTION_CODES.VIEW_POLICY,
    description: 'View the policy list and policy details',
  },
  {
    screenCode: 'POLICY',
    name: 'Create Policy',
    code: ACTION_CODES.CREATE_POLICY,
    description: 'Access the create-policy form',
  },
  {
    screenCode: 'POLICY',
    name: 'Edit Policy',
    code: ACTION_CODES.EDIT_POLICY,
    description: 'Access the edit-policy form',
  },
  {
    screenCode: 'POLICY',
    name: 'Delete Policy',
    code: ACTION_CODES.DELETE_POLICY,
    description: 'Delete a policy',
  },
  {
    screenCode: 'RESOURCE',
    name: 'View Resources',
    code: ACTION_CODES.VIEW_RESOURCE,
    description: 'View the read-only resource and action catalog',
  },

  // Business Activity Audit: the business audit trail, read-only. A business permission (the BUSINESS_ADMIN's, delegable); never the platform administrator's.
  { screenCode: 'BUSINESS_AUDIT', name: 'View Business Activity Audit', code: ACTION_CODES.BUSINESS_AUDIT_VIEW, description: 'Read the audit trail of the business — who changed customers, meters, tariffs, billing, business users, roles and policies, business e-mail and reading sources, and when. Never the platform audit trail (sign-ins, security policy, SMTP, setup, platform administrators)', displayOrder: 1 },

  // ── PLATFORM RBAC (docs/PLATFORM_RBAC.md): the permissions of the platform scope. Held by platform roles only — a business role or policy can list none of them, and a platform role none of the business
  // codes (modules/iam/administration-permissions.ts). SUPER_ADMIN holds every one through its system policy; any other platform role holds what its platform policies list.
  { screenCode: 'PLATFORM_ADMINISTRATORS', name: 'View Platform Administrators', code: ACTION_CODES.PLATFORM_ADMIN_VIEW, description: 'See the accounts of the platform administrators and the platform roles each holds. Never a business user', displayOrder: 1 },
  { screenCode: 'PLATFORM_ADMINISTRATORS', name: 'Create Platform Administrators', code: ACTION_CODES.PLATFORM_ADMIN_CREATE, description: 'Create a platform administrator account and assign it platform roles (SUPER_ADMIN is assignable by a super administrator only)', displayOrder: 2 },
  { screenCode: 'PLATFORM_ADMINISTRATORS', name: 'Edit Platform Administrators', code: ACTION_CODES.PLATFORM_ADMIN_EDIT, description: 'Edit a platform administrator account, activate / deactivate it and change its platform roles', displayOrder: 3 },
  { screenCode: 'PLATFORM_ADMINISTRATORS', name: 'Delete Platform Administrators', code: ACTION_CODES.PLATFORM_ADMIN_DELETE, description: 'Delete a platform administrator account (never the last or the initial SUPER_ADMIN)', displayOrder: 4 },
  { screenCode: 'PLATFORM_ADMINISTRATORS', name: 'Reset Platform Administrator Sign-in', code: ACTION_CODES.PLATFORM_ADMIN_RESET_PASSWORD, description: 'Reset a platform administrator\'s password, send a sign-in link, disable sign-in access and end sessions (never the initial SUPER_ADMIN)', displayOrder: 5 },
  { screenCode: 'PLATFORM_AUDIT', name: 'View Platform Audit', code: ACTION_CODES.PLATFORM_AUDIT_VIEW, description: 'Read the platform audit trail — sign-ins, security events, setup, mail server, branding, platform administrators. Never a business entry', displayOrder: 1 },
  { screenCode: 'PLATFORM_AUDIT', name: 'Export Platform Audit', code: ACTION_CODES.PLATFORM_AUDIT_EXPORT, description: 'Export the platform audit trail as CSV (it carries client addresses)', displayOrder: 2 },
  { screenCode: 'PLATFORM_CONFIGURATION', name: 'View Platform Configuration', code: ACTION_CODES.PLATFORM_CONFIG_VIEW, description: 'See the mail server (masked), branding, authentication and security policy, the module catalogue and the system settings', displayOrder: 1 },
  { screenCode: 'PLATFORM_CONFIGURATION', name: 'Manage Platform Configuration', code: ACTION_CODES.PLATFORM_CONFIG_MANAGE, description: 'Change the mail server, branding, authentication and security policy, the module catalogue and the system settings', displayOrder: 2 },
  { screenCode: 'PLATFORM_OPERATIONS', name: 'View Platform Operations', code: ACTION_CODES.PLATFORM_OPERATIONS_VIEW, description: 'See live API / database / Redis health, the background-job history, the application information and the platform dashboard', displayOrder: 1 },
  { screenCode: 'PLATFORM_OPERATIONS', name: 'Manage Integration Sources', code: ACTION_CODES.PLATFORM_INTEGRATION_MANAGE, description: 'Platform permission: set or change an integration source\'s connection (base URL and credentials), generate its webhook secret, test the connection, see its connection health and the technical error text, and switch a source off. Never registration, mapping, schedule or sync runs — those are the business\'s Integration permissions', displayOrder: 2 },

  // Integration sources (EPMS / PMS / ERP / CRM). All three are the BUSINESS side and delegable; the connection is PLATFORM_INTEGRATION_MANAGE (above, on the platform operations screen).
  { screenCode: 'INTEGRATION_SOURCES', name: 'View Integrations', code: ACTION_CODES.INTEGRATION_SOURCE_VIEW, description: 'See the registered integrations, their supported entities, mapping and schedule, the sync history and the per-record results (never their credentials or technical connection errors)', displayOrder: 1 },
  { screenCode: 'INTEGRATION_SOURCES', name: 'Manage Integrations', code: ACTION_CODES.INTEGRATION_SOURCE_MANAGE, description: 'Register integrations and manage how they are used: name, type, supported entities, field mapping, ownership rules, direction and schedule; enable / disable and delete. Never the connection (base URL, credentials, webhook secret) — that is a platform permission', displayOrder: 2 },
  { screenCode: 'INTEGRATION_SOURCES', name: 'Run Integration Syncs', code: ACTION_CODES.INTEGRATION_SOURCE_SYNC, description: 'Sync now / full / incremental / selected entities, retry failed records and resolve a field-ownership conflict — a sync writes real master data', displayOrder: 3 },
  // Meter Reading Sources (Integration Management). The business side is delegable; the connection and its tests are platform permissions (modules/iam/administration-permissions.ts).
  { screenCode: 'READING_SOURCES', name: 'View Meter Reading Sources', code: ACTION_CODES.READING_SOURCE_VIEW, description: 'See the registered meter reading sources, their health, runs, batches and expected deliveries (never their credentials)', displayOrder: 1 },
  { screenCode: 'READING_SOURCES', name: 'Manage Meter Reading Sources', code: ACTION_CODES.READING_SOURCE_MANAGE, description: 'Register meter reading sources and manage their business settings: type, name, mapping, schedule, expected deliveries, retention, meter identifiers; enable / disable / pause / resume and delete. Never the connection (address, credentials, network allow-list) — that is Manage Source Connections', displayOrder: 2 },
  { screenCode: 'READING_SOURCES', name: 'Test Meter Reading Sources', code: ACTION_CODES.READING_SOURCE_TEST, description: 'Test a source connection and preview a mapping — reads only, nothing is ingested', displayOrder: 3 },
  { screenCode: 'READING_SOURCES', name: 'Run Meter Reading Sources', code: ACTION_CODES.READING_SOURCE_TRIGGER, description: 'Run a source now, pause and resume it — a run writes real readings', displayOrder: 4 },
  { screenCode: 'READING_SOURCES', name: 'View Raw Reading Payloads', code: ACTION_CODES.READING_SOURCE_RAW_VIEW, description: 'Download the raw bytes a source delivered (customer and meter data)', displayOrder: 5 },
  { screenCode: 'EMAIL_TEMPLATES', name: 'View E-mail Templates', code: ACTION_CODES.EMAIL_TEMPLATE_VIEW, description: 'See the business e-mail templates (customer, billing, workflow and operations mail), their versions and a preview', displayOrder: 1 },
  { screenCode: 'EMAIL_TEMPLATES', name: 'Manage E-mail Templates', code: ACTION_CODES.EMAIL_TEMPLATE_MANAGE, description: 'Create, edit, switch on / off, reset and restore the business e-mail templates, and send yourself a test. Required placeholders of a mandatory event are protected', displayOrder: 2 },
  { screenCode: 'EMAIL_TEMPLATES', name: 'View E-mail Events', code: ACTION_CODES.EMAIL_EVENT_VIEW, description: 'See the business e-mail events (when each is sent, what it supplies, which template it uses, last day\'s sent / failed counts)', displayOrder: 3 },
  { screenCode: 'EMAIL_TEMPLATES', name: 'Assign E-mail Event Templates', code: ACTION_CODES.EMAIL_EVENT_ASSIGN, description: 'Choose the template a business e-mail event sends and switch an optional event on or off', displayOrder: 4 },
  { screenCode: 'EMAIL_TEMPLATES', name: 'Manage Platform E-mail', code: ACTION_CODES.EMAIL_PLATFORM_MANAGE, description: 'Platform permission: the system, authentication, account and security e-mail templates and events, the e-mail branding and the global delivery defaults. Held by the platform administrator only', displayOrder: 5 },
  { screenCode: 'READING_SOURCES', name: 'Manage Source Connections', code: ACTION_CODES.READING_SOURCE_CONNECTION_MANAGE, description: 'Set or change a source\'s connection: server address / URL, credentials, certificates, network allow-list and webhook secret. Platform permission — held by the platform administrator only', displayOrder: 8 },
  { screenCode: 'READING_SOURCES', name: 'Import External Meter Master Data', code: ACTION_CODES.READING_SOURCE_METER_IMPORT, description: 'Import a provider\'s meter master file or records and let the engine map the provider\'s meter identifiers to CCB meters on verified evidence (never installs or moves a meter)', displayOrder: 6 },
  { screenCode: 'READING_SOURCES', name: 'Resolve Meter Mapping Exceptions', code: ACTION_CODES.READING_SOURCE_METER_RESOLVE, description: 'Decide by hand, with a reason, a provider meter the engine could not map; re-run matching', displayOrder: 7 },
  { screenCode: 'READING_SOURCES', name: 'View Integration Monitoring', code: ACTION_CODES.INTEGRATION_MONITOR_VIEW, description: 'View the Integration Monitoring dashboard: every source\'s health, runs, batches, alerts and the unified exception queue — read-only', displayOrder: 9 },
  { screenCode: 'READING_SOURCES', name: 'Manage Integration Alerts and Exceptions', code: ACTION_CODES.INTEGRATION_MONITOR_MANAGE, description: 'Acknowledge and resolve alerts; assign, retry, reprocess, resolve or dismiss (with a reason) the exceptions of the meter integration — never resolves an ambiguous mapping by itself', displayOrder: 10 },

  {
    screenCode: 'ATTRIBUTES',
    name: 'View Attribute',
    code: ACTION_CODES.VIEW_ATTRIBUTE,
    description: 'View system and module attributes',
  },
  {
    screenCode: 'ATTRIBUTES',
    name: 'Edit Attribute',
    code: ACTION_CODES.EDIT_ATTRIBUTE,
    description: 'Change an attribute value',
  },
  // CREATE_ATTRIBUTE/DELETE_ATTRIBUTE retired — attribute.controller.ts only ever exposed
  // GET/PATCH (no create/delete route or service method ever existed on either side); see
  // 1793100000000-RetireDeadActionCodes.ts.

  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Create Tariff',
    code: ACTION_CODES.TARIFF_CREATE,
    description: 'Access the create-tariff workflow',
    displayOrder: 1,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Submit Tariff',
    code: ACTION_CODES.TARIFF_SUBMIT,
    description: 'Submit or resubmit a tariff for approval',
    parentActionCode: ACTION_CODES.TARIFF_CREATE,
    displayOrder: 1,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Edit Tariff',
    code: ACTION_CODES.TARIFF_EDIT,
    description: 'Edit an editable tariff version',
    displayOrder: 2,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Deactivate Tariff',
    code: ACTION_CODES.TARIFF_DEACTIVATE,
    description: 'Deactivate an active tariff',
    parentActionCode: ACTION_CODES.TARIFF_EDIT,
    displayOrder: 1,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Reactivate Tariff',
    code: ACTION_CODES.TARIFF_REACTIVATE,
    description: 'Reactivate an inactive tariff',
    parentActionCode: ACTION_CODES.TARIFF_EDIT,
    displayOrder: 2,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Deprecate Tariff',
    code: ACTION_CODES.TARIFF_DEPRECATE,
    description: 'Permanently deprecate a tariff version',
    parentActionCode: ACTION_CODES.TARIFF_EDIT,
    displayOrder: 3,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Create New Tariff Version',
    code: ACTION_CODES.TARIFF_NEW_VERSION,
    description: 'Clone an active tariff into a new editable version',
    parentActionCode: ACTION_CODES.TARIFF_EDIT,
    displayOrder: 4,
  },
  {
    screenCode: 'WORKFLOW',
    name: 'View Workflow',
    code: ACTION_CODES.WORKFLOW_VIEW,
    description: 'View the centralized Workflow approval visibility/queue (Tariff + Bill Run) — read-only, no approve/reject/return action lives here',
    displayOrder: 1,
  },
  {
    screenCode: 'WORKFLOW',
    name: 'Manage Workflow Approvers',
    code: ACTION_CODES.WORKFLOW_MANAGE_APPROVERS,
    description: 'Choose which roles act at each level of a Tariff, Bill Run or Billing Cycle approval workflow — a system-configuration action (it chooses who approves; it approves nothing)',
    parentActionCode: ACTION_CODES.WORKFLOW_VIEW,
    displayOrder: 2,
  },
  // TARIFF_APPROVAL_QUEUE/_VIEW/_APPROVE/_REJECT retired — confirmed (via @Permission(...)
  // co-occurrence across tariff.controller.ts, and this file's own pre-existing descriptions below)
  // to be the Finance "Tariff Approval" screen's duplicate codes for the exact same View/Approve/
  // Reject capability TARIFF_VIEW/TARIFF_APPROVE/TARIFF_REJECT already provide. Folded onto those
  // three by 1792800000000-ConsolidateDuplicateActionCodes.ts, not re-added here.
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'View Tariff Detail',
    code: ACTION_CODES.TARIFF_VIEW,
    description: 'View a tariff version detail page, or the pending-approval queue',
    displayOrder: 3,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Approve Tariff',
    code: ACTION_CODES.TARIFF_APPROVE,
    description: 'Approve a pending tariff — only an approver configured at the current Workflow level may act (service-enforced regardless of this grant); never SUPER_ADMIN',
    parentActionCode: ACTION_CODES.TARIFF_VIEW,
    displayOrder: 2,
  },
  {
    screenCode: 'TARIFF_CONFIG',
    name: 'Reject Tariff',
    code: ACTION_CODES.TARIFF_REJECT,
    description: 'Reject a pending tariff — only an approver configured at the current Workflow level may act (service-enforced regardless of this grant); never SUPER_ADMIN',
    parentActionCode: ACTION_CODES.TARIFF_VIEW,
    displayOrder: 3,
  },

  {
    screenCode: 'BILLING_CYCLE',
    name: 'Create Billing Cycle',
    code: ACTION_CODES.CREATE_BILLING_CYCLE,
    description: 'Access the create-billing-cycle form',
    displayOrder: 1,
  },
  {
    screenCode: 'BILLING_CYCLE',
    name: 'Resubmit Billing Cycle',
    code: ACTION_CODES.BILLING_CYCLE_RESUBMIT,
    description: 'Resubmit a rejected billing cycle version for approval',
    parentActionCode: ACTION_CODES.CREATE_BILLING_CYCLE,
    displayOrder: 1,
  },
  {
    screenCode: 'BILLING_CYCLE',
    name: 'Create New Billing Cycle Version',
    code: ACTION_CODES.BILLING_CYCLE_NEW_VERSION,
    description: 'Clone the current governing billing cycle into a new pending version',
    displayOrder: 2,
  },
  {
    screenCode: 'BILLING_CYCLE',
    name: 'Deprecate Billing Cycle',
    code: ACTION_CODES.BILLING_CYCLE_DEPRECATE,
    description: 'Permanently deprecate a billing cycle version, immediately or on a future date',
    displayOrder: 3,
  },
  {
    screenCode: 'BILLING_CYCLE',
    name: 'View Billing Cycle',
    code: ACTION_CODES.VIEW_BILLING_CYCLE,
    description: 'View billing cycle list and detail pages, or the pending-approval queue',
    displayOrder: 4,
  },
  {
    screenCode: 'BILLING_CYCLE',
    name: 'Approve Billing Cycle',
    code: ACTION_CODES.BILLING_CYCLE_APPROVE,
    description: 'Approve a pending billing cycle version — only an approver configured at the current Workflow level may act (service-enforced regardless of this grant); never SUPER_ADMIN',
    parentActionCode: ACTION_CODES.VIEW_BILLING_CYCLE,
    displayOrder: 1,
  },
  {
    screenCode: 'BILLING_CYCLE',
    name: 'Reject Billing Cycle',
    code: ACTION_CODES.BILLING_CYCLE_REJECT,
    description: 'Reject a pending billing cycle version — only an approver configured at the current Workflow level may act (service-enforced regardless of this grant); never SUPER_ADMIN',
    parentActionCode: ACTION_CODES.VIEW_BILLING_CYCLE,
    displayOrder: 2,
  },
  // EXPORT_BILLING_CYCLE retired — billing-cycle.controller.ts never had an export route or
  // service method; no frontend caller ever existed either. See
  // 1793100000000-RetireDeadActionCodes.ts.

  // BILLING_CYCLE_APPROVAL_VIEW/APPROVE/REJECT retired — confirmed (via @Permission(...)
  // co-occurrence, and this file's own pre-existing descriptions above) to be the Finance "Billing
  // Cycle Approval" screen's duplicate codes for the exact same View/Approve/Reject capability
  // VIEW_BILLING_CYCLE/BILLING_CYCLE_APPROVE/BILLING_CYCLE_REJECT already provide. Folded onto those
  // three by 1792800000000-ConsolidateDuplicateActionCodes.ts, not re-added here.

  // BILL_RUN_VIEW/APPROVE live on BILLING_READINESS_BILL_RUN (nested under Billing Management's
  // BILL_RUN_REGISTER sub-module) — Finance's review/approve UI. BILL_RUN_SUBMIT ("Submit Bill
  // Run" — labeled "Run Billing" before an RBAC label-clarity pass)
  // is deliberately attached to the BILLING_READINESS screen instead, as a sibling of
  // BILLING_READINESS_VIEW (see that action's own comment) — explicit request that "Run Billing"
  // appear under Meter Management → Billing Readiness in the Roles UI, not under Billing
  // Management. No parentActionCode: it's a sibling of View, not nested under it (matching the
  // target Billing Readiness -> {View, Run Billing} sibling structure, not a parent/child pair —
  // ActionsService.assertValidParent requires a parent/child pair share one screen, and View/Run
  // Billing intentionally do NOT share a screen with BILL_RUN_VIEW/APPROVE).
  {
    screenCode: 'BILLING_READINESS_BILL_RUN',
    name: 'View Bill Run',
    code: ACTION_CODES.BILL_RUN_VIEW,
    description: 'View bill run requests, their pre-bill validation, and status history',
    displayOrder: 10,
  },
  {
    screenCode: 'BILLING_READINESS',
    name: 'Submit Bill Run',
    code: ACTION_CODES.BILL_RUN_SUBMIT,
    description: 'Submit an individual or batch bill run request, and correct/resubmit a returned one',
    displayOrder: 2,
  },
  {
    screenCode: 'BILLING_READINESS_BILL_RUN',
    name: 'Approve / Reject / Return Bill Run',
    code: ACTION_CODES.BILL_RUN_APPROVE,
    description: 'Approve, reject, or return a pending bill run request — grant only to roles that should review bill runs',
    parentActionCode: ACTION_CODES.BILL_RUN_VIEW,
    displayOrder: 2,
  },
  {
    screenCode: 'COMMUNITY',
    name: 'View Community',
    code: ACTION_CODES.VIEW_COMMUNITY,
    description: 'View community list and detail pages',
  },
  {
    screenCode: 'COMMUNITY',
    name: 'Create Community',
    code: ACTION_CODES.CREATE_COMMUNITY,
    description: 'Access the create-community form',
  },
  {
    screenCode: 'COMMUNITY',
    name: 'Bulk Import Communities',
    code: ACTION_CODES.IMPORT_COMMUNITY,
    description: 'Bulk-create communities from an uploaded Excel file',
  },

  {
    screenCode: 'PROPERTY',
    name: 'View Property',
    code: ACTION_CODES.VIEW_PROPERTY,
    description: 'View property detail within a community',
  },
  {
    screenCode: 'PROPERTY',
    name: 'Create Property',
    code: ACTION_CODES.CREATE_PROPERTY,
    description: 'Access the create-property form',
  },
  {
    screenCode: 'PROPERTY',
    name: 'Bulk Import Properties',
    code: ACTION_CODES.IMPORT_PROPERTY,
    description: 'Bulk-create properties from an uploaded Excel file',
  },

  {
    screenCode: 'UNIT',
    name: 'View Unit',
    code: ACTION_CODES.VIEW_UNIT,
    description: 'View unit detail within a property',
  },
  {
    screenCode: 'UNIT',
    name: 'Create Unit',
    code: ACTION_CODES.CREATE_UNIT,
    description: 'Access the create-unit form',
  },
  {
    screenCode: 'UNIT',
    name: 'Bulk Import Units',
    code: ACTION_CODES.IMPORT_UNIT,
    description: 'Bulk-create units from an uploaded Excel file',
  },
  {
    screenCode: 'UNIT',
    name: 'Confirm Unit Move-In',
    code: ACTION_CODES.UNIT_MOVE_IN,
    description: 'Confirm that a customer moved into a unit. This is the only way a unit becomes Occupied: registering a customer or mapping one to a unit never does',
  },
  {
    screenCode: 'UNIT',
    name: 'Confirm Unit Move-Out',
    code: ACTION_CODES.UNIT_MOVE_OUT,
    description: 'Confirm that the occupants moved out of a unit. This is the only way a unit becomes Vacant',
  },

  {
    screenCode: 'CUSTOMER',
    name: 'View Customer',
    code: ACTION_CODES.VIEW_CUSTOMER,
    description: 'View customer detail, profile, and meter readings',
  },
  {
    screenCode: 'CUSTOMER',
    name: 'Create Customer',
    code: ACTION_CODES.CREATE_CUSTOMER,
    description: 'Access the create-customer form',
  },
  {
    screenCode: 'CUSTOMER',
    name: 'Edit Customer',
    code: ACTION_CODES.EDIT_CUSTOMER,
    description: 'Access the edit-customer form',
  },
  {
    screenCode: 'CUSTOMER',
    name: 'Delete Customer',
    code: ACTION_CODES.DELETE_CUSTOMER,
    description: 'Delete a customer',
  },

  {
    screenCode: 'REGISTRATION_REQUESTS',
    name: 'View Registration Requests',
    code: ACTION_CODES.VIEW_REGISTRATION_REQUESTS,
    description: 'View customer registration requests, or the pending-approval queue',
  },
  {
    screenCode: 'REGISTRATION_REQUESTS',
    name: 'Create Registration Request',
    code: ACTION_CODES.CREATE_REGISTRATION_REQUEST,
    description: 'Create/save a registration draft, send it to the resident, and upload documents',
  },
  {
    screenCode: 'REGISTRATION_REQUESTS',
    name: 'Edit Registration Request',
    code: ACTION_CODES.EDIT_REGISTRATION_REQUEST,
    description: 'Return for correction, request/verify the security deposit, and submit for approval',
  },
  {
    screenCode: 'REGISTRATION_REQUESTS',
    name: 'Approve Registration Request',
    code: ACTION_CODES.APPROVE_REGISTRATION_REQUEST,
    description: 'Approve a registration request, creating the Customer record',
  },
  {
    screenCode: 'REGISTRATION_REQUESTS',
    name: 'Reject Registration Request',
    code: ACTION_CODES.REJECT_REGISTRATION_REQUEST,
    description: 'Reject a registration request',
  },

  {
    screenCode: 'SERVICE_REQUESTS_TICKETS',
    name: 'View Service Requests & Tickets',
    code: ACTION_CODES.VIEW_SERVICE_REQUESTS_TICKETS,
    description: 'View customer service requests and support tickets',
  },

  // REGISTRATION_APPROVAL_VIEW/APPROVE/REJECT retired — confirmed (via @Permission(...)
  // co-occurrence, and this file's own pre-existing descriptions above) to be the "Registration
  // Approval" screen's duplicate codes for the exact same View/Approve/Reject capability
  // VIEW_REGISTRATION_REQUESTS/APPROVE_REGISTRATION_REQUEST/REJECT_REGISTRATION_REQUEST already
  // provide. Folded onto those three by 1792800000000-ConsolidateDuplicateActionCodes.ts, not
  // re-added here. REGISTRATION_APPROVAL_DEPOSIT_MANAGE is NOT a duplicate (it's the genuinely
  // distinct deposit-handling capability carved out of the old APPROVE code, see its own description
  // below) — kept, with its parent repointed to the new consolidated VIEW_REGISTRATION_REQUESTS.
  {
    screenCode: 'REGISTRATION_APPROVAL',
    name: 'Manage Registration Deposit',
    code: ACTION_CODES.REGISTRATION_APPROVAL_DEPOSIT_MANAGE,
    description: 'Request a security deposit, record a deposit payment, verify a paid deposit, or return a payment receipt for correction — split out from the old REGISTRATION_APPROVAL_APPROVE (RBAC security-assessment remediation) so holding approve rights no longer silently also grants deposit-handling capability. This is now the sole deposit-route code besides EDIT_REGISTRATION_REQUEST.',
    parentActionCode: ACTION_CODES.VIEW_REGISTRATION_REQUESTS,
    displayOrder: 4,
  },

  {
    screenCode: 'DOCUMENT_SET_DEFINITION',
    name: 'View Document Set Definition',
    code: ACTION_CODES.VIEW_REGISTRATION_DOCUMENT_RULES,
    description: 'View which documents the registration wizard requires per resident/account/contact-type combination',
  },
  {
    screenCode: 'DOCUMENT_SET_DEFINITION',
    name: 'Edit Document Set Definition',
    code: ACTION_CODES.EDIT_REGISTRATION_DOCUMENT_RULES,
    description: 'Add, edit, or deactivate a registration document rule',
  },

  {
    screenCode: 'LFM',
    name: 'View LOV',
    code: ACTION_CODES.LOV_VIEW,
    description: 'View lookup categories and values',
  },
  {
    screenCode: 'LFM',
    name: 'Create LOV Value',
    code: ACTION_CODES.LOV_CREATE,
    description: 'Add a new lookup value',
  },
  {
    screenCode: 'LFM',
    name: 'Edit LOV Value',
    code: ACTION_CODES.LOV_EDIT,
    description: 'Edit an existing lookup value',
  },
  {
    screenCode: 'LFM',
    name: 'Delete LOV Value',
    code: ACTION_CODES.LOV_DELETE,
    description: 'Delete a lookup value',
  },
  {
    screenCode: 'LFM',
    name: 'Assign LOV Category Module',
    code: ACTION_CODES.LOV_MODULE_ASSIGN,
    description: 'Reassign which module a lookup category belongs to',
  },

  {
    screenCode: 'METER_LIST',
    name: 'View Meter Information',
    code: ACTION_CODES.METER_VIEW,
    description: 'View the meter dashboard, community/property/unit drill-down, master and sub meter lists',
    displayOrder: 1,
  },
  // Deliberately on the DAILY_METER_READINGS screen (not METER_LIST, and not parented under
  // METER_VIEW — parent/child actions must share one screen, see ActionsService.assertValidParent)
  // — same precedent as SFTP_MONITOR_TRIGGER's own standalone-sibling-action pattern below: a
  // reading's approval_status directly feeds Billing Readiness/Field Inspection's real eligibility
  // checks, so holding METER_VIEW (read-only, reused across both screens) must never be enough to
  // mutate it.
  {
    screenCode: 'DAILY_METER_READINGS',
    name: 'Approve Meter Readings',
    code: ACTION_CODES.METER_READING_APPROVE,
    description: 'Approve or revoke approval of individual or bulk meter readings on the Daily Meter Readings list — a real, persisted write distinct from read-only viewing',
    displayOrder: 1,
  },
  {
    screenCode: 'DAILY_METER_READINGS',
    name: 'Reprocess Stored Readings',
    code: ACTION_CODES.METER_READING_REPROCESS,
    description: 'Re-evaluate stored readings that could not be linked to a meter or a unit (one, a selection or a date range) after a mapping or an assignment was corrected — only pending readings are touched, nothing is overwritten, a reason is required and every change is audited',
    displayOrder: 3,
  },
  {
    screenCode: 'DAILY_METER_READINGS',
    name: 'Approve High-Risk Meter Readings',
    code: ACTION_CODES.METER_READING_APPROVE_HIGH_RISK,
    description: 'Approve a reading the automatic checks scored HIGH or CRITICAL risk (on top of Approve Meter Readings) — a note is required; the system never approves such a reading by itself',
    displayOrder: 4,
  },
  {
    screenCode: 'METER_LIST',
    name: 'Export Meters',
    code: ACTION_CODES.METER_EXPORT,
    description: 'Export master or sub meters to Excel',
    parentActionCode: ACTION_CODES.METER_VIEW,
    displayOrder: 1,
  },
  {
    screenCode: 'METER_LIST',
    name: 'Map Sub Meter',
    code: ACTION_CODES.METER_MAPPING,
    description: 'Map, unmap, or change which unit a sub meter is mapped to',
    parentActionCode: ACTION_CODES.METER_VIEW,
    displayOrder: 2,
  },
  {
    screenCode: 'METER_LIST',
    name: 'Register Meter',
    code: ACTION_CODES.METER_CREATE,
    description: 'Register a new master or sub meter',
    displayOrder: 2,
  },

  {
    screenCode: 'METER_INVENTORY',
    name: 'View Meter Inventory',
    code: ACTION_CODES.METER_INVENTORY_VIEW,
    description: 'View the Meter Inventory screen (Master Meter and Sub Meter lists)',
    displayOrder: 1,
  },
  {
    screenCode: 'METER_INVENTORY',
    name: 'Export Meter Inventory',
    code: ACTION_CODES.METER_INVENTORY_EXPORT,
    description: 'Export Master or Sub Meters to Excel from the Meter Inventory screen',
    parentActionCode: ACTION_CODES.METER_INVENTORY_VIEW,
    displayOrder: 1,
  },
  {
    screenCode: 'METER_INVENTORY',
    name: 'Register Meter (Inventory)',
    code: ACTION_CODES.METER_INVENTORY_CREATE,
    description: 'Register a new Master or Sub Meter from the Meter Inventory screen',
    displayOrder: 2,
  },
  {
    screenCode: 'METER_INVENTORY',
    name: 'Edit Meter (Inventory)',
    code: ACTION_CODES.METER_INVENTORY_EDIT,
    description: 'Edit a Master or Sub Meter, including status, from the Meter Inventory screen',
    displayOrder: 3,
  },
  {
    screenCode: 'METER_INVENTORY',
    name: 'Delete Meter (Inventory)',
    code: ACTION_CODES.METER_INVENTORY_DELETE,
    description: 'Delete a Master or Sub Meter from the Meter Inventory screen (reserved — no hard-delete capability exists yet; not wired to any UI action)',
    displayOrder: 4,
  },

  // Deliberately its own code, not METER_MAPPING / METER_INVENTORY_EDIT: the figure it fills in (the final reading of a replaced meter, the opening reading of its
  // successor) is what a replaced unit is BILLED by, so being allowed to map or edit a meter must never be enough to supply it. Only SUPER_ADMIN holds it until a
  // policy grants it. It only FILLS A BLANK — it can never overwrite a reading that was recorded — and every use is audited with its reason.
  {
    screenCode: 'METER_INVENTORY',
    name: 'Record Missing Assignment Reading',
    code: ACTION_CODES.METER_ASSIGNMENT_RECORD_READING,
    description: 'Record the final reading of a meter that came off a unit, or the opening reading of a meter that took a unit over, when it was not recorded at the time — a reason is required, an existing reading is never overwritten, and every use is audited',
    displayOrder: 5,
  },
  {
    screenCode: 'METER_INVENTORY',
    name: 'Propose Meter Reset / Rollover',
    code: ACTION_CODES.METER_EVENT_RECORD,
    description: 'Propose a reset, register roll-over or baseline correction of a sub meter (with the readings before and after it and a reason) — it changes nothing until a second person verifies it',
    displayOrder: 6,
  },
  {
    screenCode: 'METER_INVENTORY',
    name: 'Verify Meter Reset / Rollover',
    code: ACTION_CODES.METER_EVENT_VERIFY,
    description: 'Verify or reject a proposed reset, roll-over or baseline correction (never the proposer): a verified event stops the readings after it being flagged as "counter went backwards" and is honoured by the bill',
    displayOrder: 7,
  },

  {
    screenCode: 'SFTP_MONITOR',
    name: 'View Meter Reading Operations',
    code: ACTION_CODES.SFTP_MONITOR_VIEW,
    description: 'View SFTP ingestion status, estate summary, file lists, and download/parse/validate SFTP files — read-only; does not permit triggering real ingestion (see SFTP_MONITOR_TRIGGER)',
    displayOrder: 1,
  },
  // Deliberately SEPARATE from SFTP_MONITOR_VIEW above — a confirmed incident (two production
  // ingestions of synthetic test data, 2026-10-15/16) traced directly to SFTP_MONITOR_VIEW's own
  // description previously claiming it covered "trigger/download/parse," which meant anyone with
  // read-only monitoring access could also call POST /sftp/test-ingest/:fileName or POST
  // /sftp/run-now and cause a REAL write (meter_readings rows, sftp_ingestion_logs rows) with only a
  // view-level permission. Splitting this out so holding VIEW alone can never authorize those two
  // write-capable endpoints, without taking away anyone's existing read-only monitoring access —
  // same reasoning as BILL_RUN_SUBMIT's own separation from BILL_RUN_VIEW above.
  {
    screenCode: 'SFTP_MONITOR',
    name: 'Trigger SFTP Ingestion',
    code: ACTION_CODES.SFTP_MONITOR_TRIGGER,
    description: 'Manually trigger SFTP file ingestion (test-ingest a named file, or run the full ingestion job now) — a real, write-capable action distinct from read-only monitoring',
    displayOrder: 2,
  },

  // BILLING_READINESS_VIEW is the SINGLE permission for the entire Billing Readiness sub-module —
  // explicit design decision: holding it grants every tab (Dashboard, Property Billing Readiness,
  // Anomaly Review, Readings List) as pure UI navigation, none of which has (or should have) its own
  // separate permission. This is the sole action attached to the one Billing Readiness screen (see
  // that screen's own seed comment on why tabs aren't modeled as separate screens either).
  // "Run Billing" is intentionally a SEPARATE action (BILL_RUN_SUBMIT, seeded on its own
  // screen/sub-module below) — it gates the actual Run Billing button/API distinctly from viewing.
  //
  // BILLING_READINESS_PROPERTY_VIEW previously existed as a second, independently-assignable
  // view-only action (one real endpoint accepted either code as an OR). Merged into
  // BILLING_READINESS_VIEW on explicit request — every role that held the property code also
  // already held this one (confirmed via a live grants audit before merging, so no role lost
  // access) — see the RemoveBillingReadinessPropertyView migration for the actual removal.
  {
    screenCode: 'BILLING_READINESS',
    name: 'View Billing Readiness',
    code: ACTION_CODES.BILLING_READINESS_VIEW,
    description: 'View the Billing Readiness sub-module — Dashboard, Property Billing Readiness, Anomaly Review, and Readings List all derive their visibility from this one permission',
    displayOrder: 1,
  },
  // Billing Management — Bill Register. The BILL_REGISTER_SCREEN frontend page has been
  // decommissioned (its Bill Run approval role was superseded by Bill Run Register — see
  // BILLING_READINESS_BILL_RUN's own comment — and its manual Issue step no longer exists: a Bill
  // is issued at generation time now, see BillingManagementService.generateOneBill). BILLING_VIEW/
  // BILLING_CANCEL are kept as real, dormant backend capabilities (no UI references them today) for
  // a future customer/invoice-facing screen to reuse without re-inventing this RBAC — per explicit
  // instruction not to delete a capability just because its current UI was removed. BILLING_ISSUE
  // was removed entirely (not kept dormant) since issuance is no longer a distinct action anywhere
  // in this architecture; its role_permissions grants were removed in the same change.
  {
    screenCode: 'BILL_REGISTER_SCREEN',
    name: 'View Bills',
    code: ACTION_CODES.BILLING_VIEW,
    description: 'View generated Bills, their line items, and status',
    displayOrder: 1,
  },
  {
    screenCode: 'BILL_REGISTER_SCREEN',
    name: 'Cancel Bill',
    code: ACTION_CODES.BILLING_CANCEL,
    description: 'Cancel a generated Bill',
    parentActionCode: ACTION_CODES.BILLING_VIEW,
    displayOrder: 2,
  },
  {
    screenCode: 'BILL_REGISTER_SCREEN',
    name: 'View Bill Adjustments',
    code: ACTION_CODES.BILL_ADJUSTMENT_VIEW,
    description: 'View the post-billing adjustments (credit / debit notes) of issued bills and the readings behind them — read-only',
    parentActionCode: ACTION_CODES.BILLING_VIEW,
    displayOrder: 3,
  },
  {
    screenCode: 'BILL_REGISTER_SCREEN',
    name: 'Prepare Bill Adjustments',
    code: ACTION_CODES.BILL_ADJUSTMENT_CREATE,
    description: 'Prepare a post-billing adjustment of an issued bill (the recomputed consumption and the difference at the bill\'s own tariff) and submit it for approval — the bill itself is never changed',
    parentActionCode: ACTION_CODES.BILL_ADJUSTMENT_VIEW,
    displayOrder: 4,
  },
  {
    screenCode: 'BILL_REGISTER_SCREEN',
    name: 'Approve Bill Adjustments',
    code: ACTION_CODES.BILL_ADJUSTMENT_APPROVE,
    description: 'Approve or reject a post-billing adjustment prepared by somebody else — an approved adjustment is a final credit / debit note',
    parentActionCode: ACTION_CODES.BILL_ADJUSTMENT_VIEW,
    displayOrder: 5,
  },

  // Personal Settings and Security. Per page: VIEW opens the page and reads the user's OWN data for it; UPDATE changes that
  // data. They are separate grants (holding one says nothing about the other), they only ever act on the caller's own
  // account, and nothing here is granted to a role automatically — SUPER_ADMIN's system policy aside, a role gets them only
  // when a SUPER_ADMIN attaches them. Login History is read-only, so it has no UPDATE.
  {
    screenCode: 'SETTINGS_PROFILE',
    name: 'ViewProfile',
    code: ACTION_CODES.SETTINGS_PROFILE_VIEW,
    description: 'Open Settings > Profile and see your own account details',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_PROFILE',
    name: 'UpdateProfile',
    code: ACTION_CODES.SETTINGS_PROFILE_UPDATE,
    description: 'Edit your own name and mobile number',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_APPEARANCE',
    name: 'ViewAppearance',
    code: ACTION_CODES.SETTINGS_APPEARANCE_VIEW,
    description: 'Open Settings > Appearance and see your theme and accent colour',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_APPEARANCE',
    name: 'UpdateAppearance',
    code: ACTION_CODES.SETTINGS_APPEARANCE_UPDATE,
    description: 'Change your own theme and accent colour (also from the header settings menu)',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_REGIONAL',
    name: 'ViewRegionalPreferences',
    code: ACTION_CODES.SETTINGS_REGIONAL_VIEW,
    description: 'Open Settings > Regional Preferences and see your own language, time zone and date format',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_REGIONAL',
    name: 'UpdateRegionalPreferences',
    code: ACTION_CODES.SETTINGS_REGIONAL_UPDATE,
    description: 'Change your own language (also from the header settings menu), time zone and date format',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_DISPLAY',
    name: 'ViewDisplayPreferences',
    code: ACTION_CODES.SETTINGS_DISPLAY_VIEW,
    description: 'Open Settings > Display Preferences and see your own page size, table density and sidebar state',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_DISPLAY',
    name: 'UpdateDisplayPreferences',
    code: ACTION_CODES.SETTINGS_DISPLAY_UPDATE,
    description: 'Change your own page size, table density and sidebar state',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_NOTIFICATIONS',
    name: 'ViewNotifications',
    code: ACTION_CODES.SETTINGS_NOTIFICATIONS_VIEW,
    description: 'Open Settings > Notifications and see which notifications you receive',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_NOTIFICATIONS',
    name: 'UpdateNotifications',
    code: ACTION_CODES.SETTINGS_NOTIFICATIONS_UPDATE,
    description: 'Switch your own notification categories on or off per channel',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_PASSWORD',
    name: 'ViewPasswordSettings',
    code: ACTION_CODES.SETTINGS_PASSWORD_VIEW,
    description: 'Open Settings > Change Password and see the password rules',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_PASSWORD',
    name: 'ChangePassword',
    code: ACTION_CODES.SETTINGS_PASSWORD_UPDATE,
    description: 'Change your own password (a password change that is REQUIRED at first sign-in or after a reset never needs this)',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_SESSIONS',
    name: 'ViewActiveSessions',
    code: ACTION_CODES.SETTINGS_SESSIONS_VIEW,
    description: 'Open Settings > Active Sessions and see where you are signed in',
    displayOrder: 1,
  },
  {
    screenCode: 'SETTINGS_SESSIONS',
    name: 'RevokeActiveSessions',
    code: ACTION_CODES.SETTINGS_SESSIONS_UPDATE,
    description: 'Sign out one of your devices, your other devices, or every device',
    displayOrder: 2,
  },
  {
    screenCode: 'SETTINGS_LOGIN_HISTORY',
    name: 'ViewLoginHistory',
    code: ACTION_CODES.SETTINGS_LOGIN_HISTORY_VIEW,
    description: 'Open Settings > Login History and see your own recent sign-ins',
    displayOrder: 1,
  },
]


// The ONLY predefined (static) role is the installation's super administrator: SUPER_ADMIN, the customer's own highest administrator
// (see common/constants/global.ts). BootstrapService seeds it once, on a fresh database, so that the first administrator exists. Every
// other role — an "ADMIN" with delegated administrative permissions, a finance role, ... — is created and managed dynamically by that
// administrator through the application and lives only in the database: nothing may seed, assume, reserve or auto-grant a business
// role, so never add another role to this list. (Which business-approval codes the administrator role is kept out of is
// BUSINESS_APPROVAL_ACTION_CODES in modules/iam/business-approval-actions.ts.)
export const ROLES: SeedRole[] = [
  {
    roleName: ROLE_NAMES.SUPER_ADMIN,
    roleDescription:
      'Full system administration — all modules and administrative actions. Business-transaction approvals (tariff, billing cycle, bill run, registration, meter reading) are excluded by rule: SUPER_ADMIN does not approve business records.',
    userCategoryName: 'Internal',
    canBeReportingManager: false,
  },
]

// Document Set Definition ("Registration" set) — spec §8.3. Which documents the registration
// wizard's Account/Identity/Unit/Payment steps require, per resident/account/contact-type
// combination. Identity keyed with (documentType, appliesToResident, appliesToAccount,
// appliesToContactType) — Emirates ID intentionally appears twice (Mandatory for Tenant, Optional
// for Owner) since an owner may be a non-resident investor.
export const REGISTRATION_DOCUMENT_RULES: SeedRegistrationDocumentRule[] = [
  { documentType: 'Title Deed', level: 'Unit', appliesToResident: 'Owner', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 1 },
  { documentType: 'Tenancy Contract', level: 'Unit', appliesToResident: 'Tenant', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 2 },
  { documentType: 'Ejari', level: 'Unit', appliesToResident: 'Tenant', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Optional', displayOrder: 3 },
  { documentType: 'Trade License', level: 'Account', appliesToResident: 'Both', appliesToAccount: 'Corporate', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 4 },
  { documentType: 'TRN Certificate', level: 'Account', appliesToResident: 'Both', appliesToAccount: 'Corporate', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 5 },
  { documentType: 'Passport', level: 'Identity', appliesToResident: 'Both', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 6 },
  { documentType: 'Emirates ID', level: 'Identity', appliesToResident: 'Tenant', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 7 },
  { documentType: 'Emirates ID', level: 'Identity', appliesToResident: 'Owner', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Optional', displayOrder: 8 },
  { documentType: 'Power of Attorney', level: 'Identity', appliesToResident: 'Both', appliesToAccount: 'Both', appliesToContactType: 'Authorized Representative', requirement: 'Mandatory', displayOrder: 9 },
  { documentType: "Owner's Emirates ID", level: 'Identity', appliesToResident: 'Owner', appliesToAccount: 'Individual', appliesToContactType: 'Authorized Representative', requirement: 'Optional', displayOrder: 10 },
  { documentType: "Tenant's Emirates ID", level: 'Identity', appliesToResident: 'Tenant', appliesToAccount: 'Individual', appliesToContactType: 'Authorized Representative', requirement: 'Optional', displayOrder: 11 },
  { documentType: 'Payment Receipt', level: 'Payment', appliesToResident: 'Both', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Mandatory', displayOrder: 12 },
  { documentType: 'Supporting Document', level: 'Payment', appliesToResident: 'Both', appliesToAccount: 'Both', appliesToContactType: 'Any', requirement: 'Optional', displayOrder: 13 },
]

// Terms & Conditions — default placeholder content for the registration wizard's Review & Submit
// step, seeded as the REGISTRATION_TERMS_AND_CONDITIONS Attribute (see attribute.service.ts's
// buildAttributeSeed, scope: SYSTEM). Editable thereafter via System Admin -> Attributes ->
// General Attributes; this constant exists purely so the wizard never renders an empty acceptance
// block on a fresh environment.
export const REGISTRATION_TERMS_AND_CONDITIONS_DEFAULT = [
  'The personal, unit, and payment details provided are accurate, and I am authorised to register the selected unit(s).',
  'I consent to the community management verifying my documents and contacting me on my chosen communication channel, and to being billed for district-cooling (BTU) consumption per the applicable tariff — including a refundable security deposit and any activation fee where applicable.',
  'I understand that submitting this registration request initiates a review by our team, and that access to billing is granted only once the request is approved.',
].join('\n\n')
