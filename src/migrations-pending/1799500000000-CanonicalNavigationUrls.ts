import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Canonical navigation URLs — ONE address per page across the web routes, this catalogue and bootstrap/seed-data.ts.
 *
 * System Administration's pages live under /system/** and Business Administration's under /business/**. Until now the catalogue still stored the OLD addresses
 * (/platform/..., /system-admin/..., /meters/..., /admin/business/...) and the web translated them while it drew the menu (CCB_Web lib/constants/route-map.ts). This migration
 * rewrites the stored `url` of the listed rows to the canonical address, so the web has nothing left to translate.
 *
 * DATA ONLY and URL ONLY: no table, column or index is touched; ids, parents, display order, names, the active flag, soft delete and every permission / role assignment are left alone.
 * Every row is listed explicitly (NAV_URL_CHANGES — there is NO prefix rule or string replacement) and is matched by table + code AND by the value it is expected to hold now
 * (`url <=> from`, NULL-safe), so a row that was edited by hand, a row that does not exist (a database seeded from a newer seed) and a second run are simply skipped: it is idempotent.
 * down() puts each listed row back to its original value, and only where it still holds the canonical one.
 *
 * Left exactly as they are, on purpose: structural rows with no url of their own, the personal /settings/** pages (neither administration namespace), and the inactive / retired /
 * soft-deleted rows the seed no longer defines (modules:LOV_MASTER, modules:PROVIDER_MANAGEMENT, sub_modules:DEVELOPMENT, sub_modules:PHASE, screens:DEVELOPMENT, screens:PHASE, screens:PROVIDER, screens:PROVIDER_ASSIGNMENT).
 *
 * STAGED in src/migrations-pending/ — outside the data source glob (src/migrations), so it is NOT run at API start. After review: move it to src/migrations/ (the API then applies it at
 * its next start), or run docs/navigation-urls/canonical-navigation-urls.up.sql by hand. docs/navigation-urls/README.md lists every record and its ids.
 */
export type NavTable = 'modules' | 'sub_modules' | 'screens';

export interface NavUrlChange {
  table: NavTable;
  code: string;
  /** The value the row holds before (null = no url yet). */
  from: string | null;
  /** The canonical address. */
  to: string;
}

export const NAV_URL_CHANGES: readonly NavUrlChange[] = [
  { table: 'modules', code: 'DASHBOARD', from: '/', to: '/business/dashboard' }, // BUSINESS
  { table: 'sub_modules', code: 'BILL_RUN_REGISTER', from: '/billing/bill-run-register', to: '/business/billing/bill-runs' }, // BUSINESS
  { table: 'sub_modules', code: 'BILLING_READINESS', from: '/meters/billing-readiness', to: '/business/meter-readings/billing-readiness' }, // BUSINESS
  { table: 'sub_modules', code: 'BUSINESS_AUDIT', from: '/system-admin/business-audit', to: '/business/audit-log' }, // BUSINESS
  { table: 'sub_modules', code: 'COMMUNITY', from: '/communities', to: '/business/communities' }, // BUSINESS
  { table: 'sub_modules', code: 'CUSTOMER_LIST', from: '/customers', to: '/business/customers' }, // BUSINESS
  { table: 'sub_modules', code: 'DAILY_METER_READINGS', from: '/meters/daily-meter-readings', to: '/business/meter-readings/daily' }, // BUSINESS
  { table: 'sub_modules', code: 'EMAIL_TEMPLATES', from: '/system-admin/email-templates', to: '/business/email-templates' }, // BUSINESS
  { table: 'sub_modules', code: 'INTEGRATION_SOURCES', from: '/platform/integrations', to: '/business/integrations/sources' }, // BUSINESS
  { table: 'sub_modules', code: 'MANAGE_INVOICES', from: '/billing/invoices', to: '/business/billing/invoices' }, // BUSINESS
  { table: 'sub_modules', code: 'METER_INVENTORY', from: '/meters/inventory', to: '/business/meters/inventory' }, // BUSINESS
  { table: 'sub_modules', code: 'METER_LIST', from: '/meters', to: '/business/meters' }, // BUSINESS
  { table: 'sub_modules', code: 'PROPERTY', from: '/properties', to: '/business/properties' }, // BUSINESS
  { table: 'sub_modules', code: 'READING_SOURCES', from: '/platform/integrations/reading-sources', to: '/business/integrations/meter-reading-sources' }, // BUSINESS
  { table: 'sub_modules', code: 'REGISTRATION_APPROVAL', from: '/customers/registration-approval', to: '/business/customers/registration-approvals' }, // BUSINESS
  { table: 'sub_modules', code: 'REGISTRATION_REQUESTS', from: '/customers/registration-requests', to: '/business/customers/registration-requests' }, // BUSINESS
  { table: 'sub_modules', code: 'SFTP_MONITOR', from: '/meters/sftp-monitor', to: '/business/meter-readings' }, // BUSINESS
  { table: 'sub_modules', code: 'TARIFF_CONFIG', from: '/admin/business/tariff-config', to: '/business/billing-configuration/tariffs' }, // BUSINESS
  { table: 'sub_modules', code: 'UNIT', from: '/units', to: '/business/units' }, // BUSINESS
  { table: 'sub_modules', code: 'BILL_REGISTER', from: '/billing/register', to: '/business/billing/register' }, // RESERVED
  { table: 'sub_modules', code: 'BILLING_DASHBOARD', from: '/billing', to: '/business/billing' }, // RESERVED
  { table: 'sub_modules', code: 'GENERATE_BILLS', from: '/billing/generate', to: '/business/billing/generate' }, // RESERVED
  { table: 'sub_modules', code: 'IMPORT_CENTER', from: '/meters/import-center', to: '/business/meters/import-center' }, // RESERVED, inactive
  { table: 'sub_modules', code: 'PAYMENTS', from: '/billing/payments', to: '/business/billing/payments' }, // RESERVED
  { table: 'sub_modules', code: 'RESOURCE_CATALOG', from: '/system-admin/resources', to: '/system/resources' }, // RESERVED
  { table: 'sub_modules', code: 'SERVICE_REQUESTS_TICKETS', from: '/customers/tickets', to: '/business/customers/tickets' }, // RESERVED
  { table: 'sub_modules', code: 'ATTRIBUTES', from: '/system-admin/attributes', to: '/system/business-parameters' }, // SYSTEM
  { table: 'sub_modules', code: 'LFM', from: '/system-admin/lov-master', to: '/system/lookup-values' }, // SYSTEM
  { table: 'sub_modules', code: 'PLATFORM_ADMINISTRATORS', from: '/system-admin/users', to: '/system/users' }, // SYSTEM
  { table: 'sub_modules', code: 'PLATFORM_AUDIT', from: '/platform/audit/logs', to: '/system/audit-log' }, // SYSTEM
  { table: 'sub_modules', code: 'PLATFORM_CONFIGURATION', from: '/platform/settings/smtp', to: '/system/settings/smtp' }, // SYSTEM
  { table: 'sub_modules', code: 'PLATFORM_OPERATIONS', from: '/platform/system-health', to: '/system/operations/health' }, // SYSTEM
  { table: 'sub_modules', code: 'PLATFORM_POLICIES', from: '/system-admin/policies', to: '/system/policies' }, // SYSTEM
  { table: 'sub_modules', code: 'PLATFORM_ROLES', from: '/system-admin/roles', to: '/system/roles' }, // SYSTEM
  { table: 'sub_modules', code: 'POLICY_MANAGEMENT', from: '/system-admin/policies', to: '/system/policies' }, // SYSTEM
  { table: 'sub_modules', code: 'ROLE_MANAGEMENT', from: '/system-admin/roles', to: '/system/roles' }, // SYSTEM
  { table: 'screens', code: 'BILLING_CYCLE', from: '/admin/business/billing-cycle', to: '/business/billing-configuration/cycles' }, // BUSINESS
  { table: 'screens', code: 'BILLING_CYCLE_APPROVAL', from: '/finance/billing-cycle-approval', to: '/business/finance/billing-cycle-approvals' }, // BUSINESS
  { table: 'screens', code: 'BILLING_READINESS', from: '/meters/billing-readiness', to: '/business/meter-readings/billing-readiness' }, // BUSINESS
  { table: 'screens', code: 'BILLING_READINESS_BILL_RUN', from: '/billing/bill-run-register', to: '/business/billing/bill-runs' }, // BUSINESS
  { table: 'screens', code: 'BUSINESS_AUDIT', from: '/system-admin/business-audit', to: '/business/audit-log' }, // BUSINESS
  { table: 'screens', code: 'COMMUNITY', from: '/communities', to: '/business/communities' }, // BUSINESS
  { table: 'screens', code: 'CUSTOMER', from: '/customers', to: '/business/customers' }, // BUSINESS
  { table: 'screens', code: 'DAILY_METER_READINGS', from: '/meters/daily-meter-readings', to: '/business/meter-readings/daily' }, // BUSINESS
  { table: 'screens', code: 'EMAIL_TEMPLATES', from: '/system-admin/email-templates', to: '/business/email-templates' }, // BUSINESS
  { table: 'screens', code: 'INTEGRATION_SOURCES', from: '/platform/integrations', to: '/business/integrations/sources' }, // BUSINESS
  { table: 'screens', code: 'METER_INVENTORY', from: '/meters/inventory', to: '/business/meters/inventory' }, // BUSINESS
  { table: 'screens', code: 'METER_LIST', from: '/meters', to: '/business/meters' }, // BUSINESS
  { table: 'screens', code: 'PROPERTY', from: null, to: '/business/properties' }, // BUSINESS
  { table: 'screens', code: 'READING_SOURCES', from: '/platform/integrations/reading-sources', to: '/business/integrations/meter-reading-sources' }, // BUSINESS
  { table: 'screens', code: 'REGISTRATION_APPROVAL', from: '/customers/registration-approval', to: '/business/customers/registration-approvals' }, // BUSINESS
  { table: 'screens', code: 'REGISTRATION_REQUESTS', from: '/customers/registration-requests', to: '/business/customers/registration-requests' }, // BUSINESS
  { table: 'screens', code: 'SFTP_MONITOR', from: '/meters/sftp-monitor', to: '/business/meter-readings' }, // BUSINESS
  { table: 'screens', code: 'TARIFF_APPROVAL', from: '/finance/tariff-approval', to: '/business/finance/tariff-approvals' }, // BUSINESS
  { table: 'screens', code: 'TARIFF_CONFIG', from: '/admin/business/tariff-config', to: '/business/billing-configuration/tariffs' }, // BUSINESS
  { table: 'screens', code: 'UNIT', from: null, to: '/business/units' }, // BUSINESS
  { table: 'screens', code: 'WORKFLOW', from: '/admin/business/workflow', to: '/business/billing-configuration/workflows' }, // BUSINESS
  { table: 'screens', code: 'BILL_REGISTER_SCREEN', from: '/billing/register', to: '/business/billing/register' }, // RESERVED
  { table: 'screens', code: 'DOCUMENT_SET_DEFINITION', from: '/system-admin/document-set-definition', to: '/system/document-set-definition' }, // RESERVED
  { table: 'screens', code: 'IMPORT_CENTER', from: '/meters/import-center', to: '/business/meters/import-center' }, // RESERVED, inactive
  { table: 'screens', code: 'RESOURCE', from: '/system-admin/resources', to: '/system/resources' }, // RESERVED
  { table: 'screens', code: 'SERVICE_REQUESTS_TICKETS', from: '/customers/tickets', to: '/business/customers/tickets' }, // RESERVED
  { table: 'screens', code: 'USER_OVERVIEW', from: '/system-admin/users/overview', to: '/system/users/overview' }, // RESERVED
  { table: 'screens', code: 'ATTRIBUTES', from: '/system-admin/attributes', to: '/system/business-parameters' }, // SYSTEM
  { table: 'screens', code: 'LFM', from: '/system-admin/lov-master', to: '/system/lookup-values' }, // SYSTEM
  { table: 'screens', code: 'PLATFORM_ADMINISTRATORS', from: '/system-admin/users', to: '/system/users' }, // SYSTEM
  { table: 'screens', code: 'PLATFORM_AUDIT', from: '/platform/audit/logs', to: '/system/audit-log' }, // SYSTEM
  { table: 'screens', code: 'PLATFORM_CONFIGURATION', from: '/platform/settings/smtp', to: '/system/settings/smtp' }, // SYSTEM
  { table: 'screens', code: 'PLATFORM_OPERATIONS', from: '/platform/system-health', to: '/system/operations/health' }, // SYSTEM
  { table: 'screens', code: 'PLATFORM_POLICIES', from: '/system-admin/policies', to: '/system/policies' }, // SYSTEM
  { table: 'screens', code: 'PLATFORM_ROLES', from: '/system-admin/roles', to: '/system/roles' }, // SYSTEM
  { table: 'screens', code: 'POLICY', from: '/system-admin/policies', to: '/system/policies' }, // SYSTEM
  { table: 'screens', code: 'ROLE', from: '/system-admin/roles', to: '/system/roles' }, // SYSTEM
  { table: 'screens', code: 'USER_LIST', from: '/system-admin/users', to: '/system/users' }, // SYSTEM
];

async function hasUrlColumn(queryRunner: QueryRunner, table: string): Promise<boolean> {
  const dbName = queryRunner.connection.options.database as string;
  const rows = await queryRunner.query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = 'url'`,
    [dbName, table],
  );
  return rows.length > 0;
}

async function apply(queryRunner: QueryRunner, direction: 'up' | 'down'): Promise<number> {
  const available = new Map<string, boolean>();
  let changed = 0;
  for (const change of NAV_URL_CHANGES) {
    if (!available.has(change.table)) available.set(change.table, await hasUrlColumn(queryRunner, change.table));
    // A database with no navigation tables yet (cold start, before the baseline migration builds them) is left untouched.
    if (!available.get(change.table)) continue;
    const [current, next] = direction === 'up' ? [change.from, change.to] : [change.to, change.from];
    const result = await queryRunner.query(
      `UPDATE \`${change.table}\` SET \`url\` = ? WHERE \`code\` = ? AND \`url\` <=> ?`,
      [next, change.code, current],
    );
    changed += Number(result?.affectedRows ?? 0);
  }
  return changed;
}

export class CanonicalNavigationUrls1799500000000 implements MigrationInterface {
  name = 'CanonicalNavigationUrls1799500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await apply(queryRunner, 'up');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await apply(queryRunner, 'down');
  }
}
