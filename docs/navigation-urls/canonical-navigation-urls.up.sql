-- CCB — canonical navigation URLs (/system/** and /business/**): UP
-- Database: ccb (MySQL). DATA ONLY: updates the `url` column of the navigation catalogue (modules, sub_modules, screens) and nothing else.
-- Every statement names ONE row by table + code and only touches it while it still holds the expected value, so the script is safe to run twice.
-- NOT executed by anyone yet: review first.
-- Expected: 74 rows change (1 modules, 35 sub_modules, 38 screens). Rollback: canonical-navigation-urls.down.sql

-- 0. BEFORE: where does each listed row stand? First run: 'old (not migrated yet)' = 74. A row that is missing from this database is simply not counted.
SELECT 'before' AS step, CASE WHEN t.url <=> e.new_url THEN 'canonical' WHEN t.url <=> e.old_url THEN 'old (not migrated yet)' ELSE 'OTHER (edited by hand?)' END AS state, COUNT(*) AS n
FROM (
  SELECT 'modules' AS tbl, code, url FROM `modules`
  UNION ALL SELECT 'sub_modules', code, url FROM `sub_modules`
  UNION ALL SELECT 'screens', code, url FROM `screens`
) t
JOIN (
  SELECT 'modules' AS tbl, 'DASHBOARD' AS code, '/' AS old_url, '/business/dashboard' AS new_url
  UNION ALL SELECT 'sub_modules', 'BILL_RUN_REGISTER', '/billing/bill-run-register', '/business/billing/bill-runs'
  UNION ALL SELECT 'sub_modules', 'BILLING_READINESS', '/meters/billing-readiness', '/business/meter-readings/billing-readiness'
  UNION ALL SELECT 'sub_modules', 'BUSINESS_AUDIT', '/system-admin/business-audit', '/business/audit-log'
  UNION ALL SELECT 'sub_modules', 'COMMUNITY', '/communities', '/business/communities'
  UNION ALL SELECT 'sub_modules', 'CUSTOMER_LIST', '/customers', '/business/customers'
  UNION ALL SELECT 'sub_modules', 'DAILY_METER_READINGS', '/meters/daily-meter-readings', '/business/meter-readings/daily'
  UNION ALL SELECT 'sub_modules', 'EMAIL_TEMPLATES', '/system-admin/email-templates', '/business/email-templates'
  UNION ALL SELECT 'sub_modules', 'INTEGRATION_SOURCES', '/platform/integrations', '/business/integrations/sources'
  UNION ALL SELECT 'sub_modules', 'MANAGE_INVOICES', '/billing/invoices', '/business/billing/invoices'
  UNION ALL SELECT 'sub_modules', 'METER_INVENTORY', '/meters/inventory', '/business/meters/inventory'
  UNION ALL SELECT 'sub_modules', 'METER_LIST', '/meters', '/business/meters'
  UNION ALL SELECT 'sub_modules', 'PROPERTY', '/properties', '/business/properties'
  UNION ALL SELECT 'sub_modules', 'READING_SOURCES', '/platform/integrations/reading-sources', '/business/integrations/meter-reading-sources'
  UNION ALL SELECT 'sub_modules', 'REGISTRATION_APPROVAL', '/customers/registration-approval', '/business/customers/registration-approvals'
  UNION ALL SELECT 'sub_modules', 'REGISTRATION_REQUESTS', '/customers/registration-requests', '/business/customers/registration-requests'
  UNION ALL SELECT 'sub_modules', 'SFTP_MONITOR', '/meters/sftp-monitor', '/business/meter-readings'
  UNION ALL SELECT 'sub_modules', 'TARIFF_CONFIG', '/admin/business/tariff-config', '/business/billing-configuration/tariffs'
  UNION ALL SELECT 'sub_modules', 'UNIT', '/units', '/business/units'
  UNION ALL SELECT 'sub_modules', 'BILL_REGISTER', '/billing/register', '/business/billing/register'
  UNION ALL SELECT 'sub_modules', 'BILLING_DASHBOARD', '/billing', '/business/billing'
  UNION ALL SELECT 'sub_modules', 'GENERATE_BILLS', '/billing/generate', '/business/billing/generate'
  UNION ALL SELECT 'sub_modules', 'IMPORT_CENTER', '/meters/import-center', '/business/meters/import-center'
  UNION ALL SELECT 'sub_modules', 'PAYMENTS', '/billing/payments', '/business/billing/payments'
  UNION ALL SELECT 'sub_modules', 'RESOURCE_CATALOG', '/system-admin/resources', '/system/resources'
  UNION ALL SELECT 'sub_modules', 'SERVICE_REQUESTS_TICKETS', '/customers/tickets', '/business/customers/tickets'
  UNION ALL SELECT 'sub_modules', 'ATTRIBUTES', '/system-admin/attributes', '/system/business-parameters'
  UNION ALL SELECT 'sub_modules', 'LFM', '/system-admin/lov-master', '/system/lookup-values'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_ADMINISTRATORS', '/system-admin/users', '/system/users'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_AUDIT', '/platform/audit/logs', '/system/audit-log'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_CONFIGURATION', '/platform/settings/smtp', '/system/settings/smtp'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_OPERATIONS', '/platform/system-health', '/system/operations/health'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_POLICIES', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_ROLES', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'sub_modules', 'POLICY_MANAGEMENT', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'sub_modules', 'ROLE_MANAGEMENT', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'BILLING_CYCLE', '/admin/business/billing-cycle', '/business/billing-configuration/cycles'
  UNION ALL SELECT 'screens', 'BILLING_CYCLE_APPROVAL', '/finance/billing-cycle-approval', '/business/finance/billing-cycle-approvals'
  UNION ALL SELECT 'screens', 'BILLING_READINESS', '/meters/billing-readiness', '/business/meter-readings/billing-readiness'
  UNION ALL SELECT 'screens', 'BILLING_READINESS_BILL_RUN', '/billing/bill-run-register', '/business/billing/bill-runs'
  UNION ALL SELECT 'screens', 'BUSINESS_AUDIT', '/system-admin/business-audit', '/business/audit-log'
  UNION ALL SELECT 'screens', 'COMMUNITY', '/communities', '/business/communities'
  UNION ALL SELECT 'screens', 'CUSTOMER', '/customers', '/business/customers'
  UNION ALL SELECT 'screens', 'DAILY_METER_READINGS', '/meters/daily-meter-readings', '/business/meter-readings/daily'
  UNION ALL SELECT 'screens', 'EMAIL_TEMPLATES', '/system-admin/email-templates', '/business/email-templates'
  UNION ALL SELECT 'screens', 'INTEGRATION_SOURCES', '/platform/integrations', '/business/integrations/sources'
  UNION ALL SELECT 'screens', 'METER_INVENTORY', '/meters/inventory', '/business/meters/inventory'
  UNION ALL SELECT 'screens', 'METER_LIST', '/meters', '/business/meters'
  UNION ALL SELECT 'screens', 'PROPERTY', NULL, '/business/properties'
  UNION ALL SELECT 'screens', 'READING_SOURCES', '/platform/integrations/reading-sources', '/business/integrations/meter-reading-sources'
  UNION ALL SELECT 'screens', 'REGISTRATION_APPROVAL', '/customers/registration-approval', '/business/customers/registration-approvals'
  UNION ALL SELECT 'screens', 'REGISTRATION_REQUESTS', '/customers/registration-requests', '/business/customers/registration-requests'
  UNION ALL SELECT 'screens', 'SFTP_MONITOR', '/meters/sftp-monitor', '/business/meter-readings'
  UNION ALL SELECT 'screens', 'TARIFF_APPROVAL', '/finance/tariff-approval', '/business/finance/tariff-approvals'
  UNION ALL SELECT 'screens', 'TARIFF_CONFIG', '/admin/business/tariff-config', '/business/billing-configuration/tariffs'
  UNION ALL SELECT 'screens', 'UNIT', NULL, '/business/units'
  UNION ALL SELECT 'screens', 'WORKFLOW', '/admin/business/workflow', '/business/billing-configuration/workflows'
  UNION ALL SELECT 'screens', 'BILL_REGISTER_SCREEN', '/billing/register', '/business/billing/register'
  UNION ALL SELECT 'screens', 'DOCUMENT_SET_DEFINITION', '/system-admin/document-set-definition', '/system/document-set-definition'
  UNION ALL SELECT 'screens', 'IMPORT_CENTER', '/meters/import-center', '/business/meters/import-center'
  UNION ALL SELECT 'screens', 'RESOURCE', '/system-admin/resources', '/system/resources'
  UNION ALL SELECT 'screens', 'SERVICE_REQUESTS_TICKETS', '/customers/tickets', '/business/customers/tickets'
  UNION ALL SELECT 'screens', 'USER_OVERVIEW', '/system-admin/users/overview', '/system/users/overview'
  UNION ALL SELECT 'screens', 'ATTRIBUTES', '/system-admin/attributes', '/system/business-parameters'
  UNION ALL SELECT 'screens', 'LFM', '/system-admin/lov-master', '/system/lookup-values'
  UNION ALL SELECT 'screens', 'PLATFORM_ADMINISTRATORS', '/system-admin/users', '/system/users'
  UNION ALL SELECT 'screens', 'PLATFORM_AUDIT', '/platform/audit/logs', '/system/audit-log'
  UNION ALL SELECT 'screens', 'PLATFORM_CONFIGURATION', '/platform/settings/smtp', '/system/settings/smtp'
  UNION ALL SELECT 'screens', 'PLATFORM_OPERATIONS', '/platform/system-health', '/system/operations/health'
  UNION ALL SELECT 'screens', 'PLATFORM_POLICIES', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'screens', 'PLATFORM_ROLES', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'POLICY', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'screens', 'ROLE', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'USER_LIST', '/system-admin/users', '/system/users'
) e ON e.tbl = t.tbl AND e.code = t.code
GROUP BY state;

START TRANSACTION;

UPDATE `modules` SET `url` = '/business/dashboard' WHERE `code` = 'DASHBOARD' AND `url` = '/';  -- BUSINESS: / -> /business/dashboard
UPDATE `sub_modules` SET `url` = '/business/billing/bill-runs' WHERE `code` = 'BILL_RUN_REGISTER' AND `url` = '/billing/bill-run-register';  -- BUSINESS: /billing/bill-run-register -> /business/billing/bill-runs
UPDATE `sub_modules` SET `url` = '/business/meter-readings/billing-readiness' WHERE `code` = 'BILLING_READINESS' AND `url` = '/meters/billing-readiness';  -- BUSINESS: /meters/billing-readiness -> /business/meter-readings/billing-readiness
UPDATE `sub_modules` SET `url` = '/business/audit-log' WHERE `code` = 'BUSINESS_AUDIT' AND `url` = '/system-admin/business-audit';  -- BUSINESS: /system-admin/business-audit -> /business/audit-log
UPDATE `sub_modules` SET `url` = '/business/communities' WHERE `code` = 'COMMUNITY' AND `url` = '/communities';  -- BUSINESS: /communities -> /business/communities
UPDATE `sub_modules` SET `url` = '/business/customers' WHERE `code` = 'CUSTOMER_LIST' AND `url` = '/customers';  -- BUSINESS: /customers -> /business/customers
UPDATE `sub_modules` SET `url` = '/business/meter-readings/daily' WHERE `code` = 'DAILY_METER_READINGS' AND `url` = '/meters/daily-meter-readings';  -- BUSINESS: /meters/daily-meter-readings -> /business/meter-readings/daily
UPDATE `sub_modules` SET `url` = '/business/email-templates' WHERE `code` = 'EMAIL_TEMPLATES' AND `url` = '/system-admin/email-templates';  -- BUSINESS: /system-admin/email-templates -> /business/email-templates
UPDATE `sub_modules` SET `url` = '/business/integrations/sources' WHERE `code` = 'INTEGRATION_SOURCES' AND `url` = '/platform/integrations';  -- BUSINESS: /platform/integrations -> /business/integrations/sources
UPDATE `sub_modules` SET `url` = '/business/billing/invoices' WHERE `code` = 'MANAGE_INVOICES' AND `url` = '/billing/invoices';  -- BUSINESS: /billing/invoices -> /business/billing/invoices
UPDATE `sub_modules` SET `url` = '/business/meters/inventory' WHERE `code` = 'METER_INVENTORY' AND `url` = '/meters/inventory';  -- BUSINESS: /meters/inventory -> /business/meters/inventory
UPDATE `sub_modules` SET `url` = '/business/meters' WHERE `code` = 'METER_LIST' AND `url` = '/meters';  -- BUSINESS: /meters -> /business/meters
UPDATE `sub_modules` SET `url` = '/business/properties' WHERE `code` = 'PROPERTY' AND `url` = '/properties';  -- BUSINESS: /properties -> /business/properties
UPDATE `sub_modules` SET `url` = '/business/integrations/meter-reading-sources' WHERE `code` = 'READING_SOURCES' AND `url` = '/platform/integrations/reading-sources';  -- BUSINESS: /platform/integrations/reading-sources -> /business/integrations/meter-reading-sources
UPDATE `sub_modules` SET `url` = '/business/customers/registration-approvals' WHERE `code` = 'REGISTRATION_APPROVAL' AND `url` = '/customers/registration-approval';  -- BUSINESS: /customers/registration-approval -> /business/customers/registration-approvals
UPDATE `sub_modules` SET `url` = '/business/customers/registration-requests' WHERE `code` = 'REGISTRATION_REQUESTS' AND `url` = '/customers/registration-requests';  -- BUSINESS: /customers/registration-requests -> /business/customers/registration-requests
UPDATE `sub_modules` SET `url` = '/business/meter-readings' WHERE `code` = 'SFTP_MONITOR' AND `url` = '/meters/sftp-monitor';  -- BUSINESS: /meters/sftp-monitor -> /business/meter-readings
UPDATE `sub_modules` SET `url` = '/business/billing-configuration/tariffs' WHERE `code` = 'TARIFF_CONFIG' AND `url` = '/admin/business/tariff-config';  -- BUSINESS: /admin/business/tariff-config -> /business/billing-configuration/tariffs
UPDATE `sub_modules` SET `url` = '/business/units' WHERE `code` = 'UNIT' AND `url` = '/units';  -- BUSINESS: /units -> /business/units
UPDATE `sub_modules` SET `url` = '/business/billing/register' WHERE `code` = 'BILL_REGISTER' AND `url` = '/billing/register';  -- RESERVED: /billing/register -> /business/billing/register
UPDATE `sub_modules` SET `url` = '/business/billing' WHERE `code` = 'BILLING_DASHBOARD' AND `url` = '/billing';  -- RESERVED: /billing -> /business/billing
UPDATE `sub_modules` SET `url` = '/business/billing/generate' WHERE `code` = 'GENERATE_BILLS' AND `url` = '/billing/generate';  -- RESERVED: /billing/generate -> /business/billing/generate
UPDATE `sub_modules` SET `url` = '/business/meters/import-center' WHERE `code` = 'IMPORT_CENTER' AND `url` = '/meters/import-center';  -- RESERVED: /meters/import-center -> /business/meters/import-center
UPDATE `sub_modules` SET `url` = '/business/billing/payments' WHERE `code` = 'PAYMENTS' AND `url` = '/billing/payments';  -- RESERVED: /billing/payments -> /business/billing/payments
UPDATE `sub_modules` SET `url` = '/system/resources' WHERE `code` = 'RESOURCE_CATALOG' AND `url` = '/system-admin/resources';  -- RESERVED: /system-admin/resources -> /system/resources
UPDATE `sub_modules` SET `url` = '/business/customers/tickets' WHERE `code` = 'SERVICE_REQUESTS_TICKETS' AND `url` = '/customers/tickets';  -- RESERVED: /customers/tickets -> /business/customers/tickets
UPDATE `sub_modules` SET `url` = '/system/business-parameters' WHERE `code` = 'ATTRIBUTES' AND `url` = '/system-admin/attributes';  -- SYSTEM: /system-admin/attributes -> /system/business-parameters
UPDATE `sub_modules` SET `url` = '/system/lookup-values' WHERE `code` = 'LFM' AND `url` = '/system-admin/lov-master';  -- SYSTEM: /system-admin/lov-master -> /system/lookup-values
UPDATE `sub_modules` SET `url` = '/system/users' WHERE `code` = 'PLATFORM_ADMINISTRATORS' AND `url` = '/system-admin/users';  -- SYSTEM: /system-admin/users -> /system/users
UPDATE `sub_modules` SET `url` = '/system/audit-log' WHERE `code` = 'PLATFORM_AUDIT' AND `url` = '/platform/audit/logs';  -- SYSTEM: /platform/audit/logs -> /system/audit-log
UPDATE `sub_modules` SET `url` = '/system/settings/smtp' WHERE `code` = 'PLATFORM_CONFIGURATION' AND `url` = '/platform/settings/smtp';  -- SYSTEM: /platform/settings/smtp -> /system/settings/smtp
UPDATE `sub_modules` SET `url` = '/system/operations/health' WHERE `code` = 'PLATFORM_OPERATIONS' AND `url` = '/platform/system-health';  -- SYSTEM: /platform/system-health -> /system/operations/health
UPDATE `sub_modules` SET `url` = '/system/policies' WHERE `code` = 'PLATFORM_POLICIES' AND `url` = '/system-admin/policies';  -- SYSTEM: /system-admin/policies -> /system/policies
UPDATE `sub_modules` SET `url` = '/system/roles' WHERE `code` = 'PLATFORM_ROLES' AND `url` = '/system-admin/roles';  -- SYSTEM: /system-admin/roles -> /system/roles
UPDATE `sub_modules` SET `url` = '/system/policies' WHERE `code` = 'POLICY_MANAGEMENT' AND `url` = '/system-admin/policies';  -- SYSTEM: /system-admin/policies -> /system/policies
UPDATE `sub_modules` SET `url` = '/system/roles' WHERE `code` = 'ROLE_MANAGEMENT' AND `url` = '/system-admin/roles';  -- SYSTEM: /system-admin/roles -> /system/roles
UPDATE `screens` SET `url` = '/business/billing-configuration/cycles' WHERE `code` = 'BILLING_CYCLE' AND `url` = '/admin/business/billing-cycle';  -- BUSINESS: /admin/business/billing-cycle -> /business/billing-configuration/cycles
UPDATE `screens` SET `url` = '/business/finance/billing-cycle-approvals' WHERE `code` = 'BILLING_CYCLE_APPROVAL' AND `url` = '/finance/billing-cycle-approval';  -- BUSINESS: /finance/billing-cycle-approval -> /business/finance/billing-cycle-approvals
UPDATE `screens` SET `url` = '/business/meter-readings/billing-readiness' WHERE `code` = 'BILLING_READINESS' AND `url` = '/meters/billing-readiness';  -- BUSINESS: /meters/billing-readiness -> /business/meter-readings/billing-readiness
UPDATE `screens` SET `url` = '/business/billing/bill-runs' WHERE `code` = 'BILLING_READINESS_BILL_RUN' AND `url` = '/billing/bill-run-register';  -- BUSINESS: /billing/bill-run-register -> /business/billing/bill-runs
UPDATE `screens` SET `url` = '/business/audit-log' WHERE `code` = 'BUSINESS_AUDIT' AND `url` = '/system-admin/business-audit';  -- BUSINESS: /system-admin/business-audit -> /business/audit-log
UPDATE `screens` SET `url` = '/business/communities' WHERE `code` = 'COMMUNITY' AND `url` = '/communities';  -- BUSINESS: /communities -> /business/communities
UPDATE `screens` SET `url` = '/business/customers' WHERE `code` = 'CUSTOMER' AND `url` = '/customers';  -- BUSINESS: /customers -> /business/customers
UPDATE `screens` SET `url` = '/business/meter-readings/daily' WHERE `code` = 'DAILY_METER_READINGS' AND `url` = '/meters/daily-meter-readings';  -- BUSINESS: /meters/daily-meter-readings -> /business/meter-readings/daily
UPDATE `screens` SET `url` = '/business/email-templates' WHERE `code` = 'EMAIL_TEMPLATES' AND `url` = '/system-admin/email-templates';  -- BUSINESS: /system-admin/email-templates -> /business/email-templates
UPDATE `screens` SET `url` = '/business/integrations/sources' WHERE `code` = 'INTEGRATION_SOURCES' AND `url` = '/platform/integrations';  -- BUSINESS: /platform/integrations -> /business/integrations/sources
UPDATE `screens` SET `url` = '/business/meters/inventory' WHERE `code` = 'METER_INVENTORY' AND `url` = '/meters/inventory';  -- BUSINESS: /meters/inventory -> /business/meters/inventory
UPDATE `screens` SET `url` = '/business/meters' WHERE `code` = 'METER_LIST' AND `url` = '/meters';  -- BUSINESS: /meters -> /business/meters
UPDATE `screens` SET `url` = '/business/properties' WHERE `code` = 'PROPERTY' AND `url` IS NULL;  -- BUSINESS: NULL -> /business/properties
UPDATE `screens` SET `url` = '/business/integrations/meter-reading-sources' WHERE `code` = 'READING_SOURCES' AND `url` = '/platform/integrations/reading-sources';  -- BUSINESS: /platform/integrations/reading-sources -> /business/integrations/meter-reading-sources
UPDATE `screens` SET `url` = '/business/customers/registration-approvals' WHERE `code` = 'REGISTRATION_APPROVAL' AND `url` = '/customers/registration-approval';  -- BUSINESS: /customers/registration-approval -> /business/customers/registration-approvals
UPDATE `screens` SET `url` = '/business/customers/registration-requests' WHERE `code` = 'REGISTRATION_REQUESTS' AND `url` = '/customers/registration-requests';  -- BUSINESS: /customers/registration-requests -> /business/customers/registration-requests
UPDATE `screens` SET `url` = '/business/meter-readings' WHERE `code` = 'SFTP_MONITOR' AND `url` = '/meters/sftp-monitor';  -- BUSINESS: /meters/sftp-monitor -> /business/meter-readings
UPDATE `screens` SET `url` = '/business/finance/tariff-approvals' WHERE `code` = 'TARIFF_APPROVAL' AND `url` = '/finance/tariff-approval';  -- BUSINESS: /finance/tariff-approval -> /business/finance/tariff-approvals
UPDATE `screens` SET `url` = '/business/billing-configuration/tariffs' WHERE `code` = 'TARIFF_CONFIG' AND `url` = '/admin/business/tariff-config';  -- BUSINESS: /admin/business/tariff-config -> /business/billing-configuration/tariffs
UPDATE `screens` SET `url` = '/business/units' WHERE `code` = 'UNIT' AND `url` IS NULL;  -- BUSINESS: NULL -> /business/units
UPDATE `screens` SET `url` = '/business/billing-configuration/workflows' WHERE `code` = 'WORKFLOW' AND `url` = '/admin/business/workflow';  -- BUSINESS: /admin/business/workflow -> /business/billing-configuration/workflows
UPDATE `screens` SET `url` = '/business/billing/register' WHERE `code` = 'BILL_REGISTER_SCREEN' AND `url` = '/billing/register';  -- RESERVED: /billing/register -> /business/billing/register
UPDATE `screens` SET `url` = '/system/document-set-definition' WHERE `code` = 'DOCUMENT_SET_DEFINITION' AND `url` = '/system-admin/document-set-definition';  -- RESERVED: /system-admin/document-set-definition -> /system/document-set-definition
UPDATE `screens` SET `url` = '/business/meters/import-center' WHERE `code` = 'IMPORT_CENTER' AND `url` = '/meters/import-center';  -- RESERVED: /meters/import-center -> /business/meters/import-center
UPDATE `screens` SET `url` = '/system/resources' WHERE `code` = 'RESOURCE' AND `url` = '/system-admin/resources';  -- RESERVED: /system-admin/resources -> /system/resources
UPDATE `screens` SET `url` = '/business/customers/tickets' WHERE `code` = 'SERVICE_REQUESTS_TICKETS' AND `url` = '/customers/tickets';  -- RESERVED: /customers/tickets -> /business/customers/tickets
UPDATE `screens` SET `url` = '/system/users/overview' WHERE `code` = 'USER_OVERVIEW' AND `url` = '/system-admin/users/overview';  -- RESERVED: /system-admin/users/overview -> /system/users/overview
UPDATE `screens` SET `url` = '/system/business-parameters' WHERE `code` = 'ATTRIBUTES' AND `url` = '/system-admin/attributes';  -- SYSTEM: /system-admin/attributes -> /system/business-parameters
UPDATE `screens` SET `url` = '/system/lookup-values' WHERE `code` = 'LFM' AND `url` = '/system-admin/lov-master';  -- SYSTEM: /system-admin/lov-master -> /system/lookup-values
UPDATE `screens` SET `url` = '/system/users' WHERE `code` = 'PLATFORM_ADMINISTRATORS' AND `url` = '/system-admin/users';  -- SYSTEM: /system-admin/users -> /system/users
UPDATE `screens` SET `url` = '/system/audit-log' WHERE `code` = 'PLATFORM_AUDIT' AND `url` = '/platform/audit/logs';  -- SYSTEM: /platform/audit/logs -> /system/audit-log
UPDATE `screens` SET `url` = '/system/settings/smtp' WHERE `code` = 'PLATFORM_CONFIGURATION' AND `url` = '/platform/settings/smtp';  -- SYSTEM: /platform/settings/smtp -> /system/settings/smtp
UPDATE `screens` SET `url` = '/system/operations/health' WHERE `code` = 'PLATFORM_OPERATIONS' AND `url` = '/platform/system-health';  -- SYSTEM: /platform/system-health -> /system/operations/health
UPDATE `screens` SET `url` = '/system/policies' WHERE `code` = 'PLATFORM_POLICIES' AND `url` = '/system-admin/policies';  -- SYSTEM: /system-admin/policies -> /system/policies
UPDATE `screens` SET `url` = '/system/roles' WHERE `code` = 'PLATFORM_ROLES' AND `url` = '/system-admin/roles';  -- SYSTEM: /system-admin/roles -> /system/roles
UPDATE `screens` SET `url` = '/system/policies' WHERE `code` = 'POLICY' AND `url` = '/system-admin/policies';  -- SYSTEM: /system-admin/policies -> /system/policies
UPDATE `screens` SET `url` = '/system/roles' WHERE `code` = 'ROLE' AND `url` = '/system-admin/roles';  -- SYSTEM: /system-admin/roles -> /system/roles
UPDATE `screens` SET `url` = '/system/users' WHERE `code` = 'USER_LIST' AND `url` = '/system-admin/users';  -- SYSTEM: /system-admin/users -> /system/users

-- 1. AFTER (still inside the transaction): every listed row must now say 'canonical'.
SELECT 'after' AS step, CASE WHEN t.url <=> e.new_url THEN 'canonical' WHEN t.url <=> e.old_url THEN 'old (not migrated yet)' ELSE 'OTHER (edited by hand?)' END AS state, COUNT(*) AS n
FROM (
  SELECT 'modules' AS tbl, code, url FROM `modules`
  UNION ALL SELECT 'sub_modules', code, url FROM `sub_modules`
  UNION ALL SELECT 'screens', code, url FROM `screens`
) t
JOIN (
  SELECT 'modules' AS tbl, 'DASHBOARD' AS code, '/' AS old_url, '/business/dashboard' AS new_url
  UNION ALL SELECT 'sub_modules', 'BILL_RUN_REGISTER', '/billing/bill-run-register', '/business/billing/bill-runs'
  UNION ALL SELECT 'sub_modules', 'BILLING_READINESS', '/meters/billing-readiness', '/business/meter-readings/billing-readiness'
  UNION ALL SELECT 'sub_modules', 'BUSINESS_AUDIT', '/system-admin/business-audit', '/business/audit-log'
  UNION ALL SELECT 'sub_modules', 'COMMUNITY', '/communities', '/business/communities'
  UNION ALL SELECT 'sub_modules', 'CUSTOMER_LIST', '/customers', '/business/customers'
  UNION ALL SELECT 'sub_modules', 'DAILY_METER_READINGS', '/meters/daily-meter-readings', '/business/meter-readings/daily'
  UNION ALL SELECT 'sub_modules', 'EMAIL_TEMPLATES', '/system-admin/email-templates', '/business/email-templates'
  UNION ALL SELECT 'sub_modules', 'INTEGRATION_SOURCES', '/platform/integrations', '/business/integrations/sources'
  UNION ALL SELECT 'sub_modules', 'MANAGE_INVOICES', '/billing/invoices', '/business/billing/invoices'
  UNION ALL SELECT 'sub_modules', 'METER_INVENTORY', '/meters/inventory', '/business/meters/inventory'
  UNION ALL SELECT 'sub_modules', 'METER_LIST', '/meters', '/business/meters'
  UNION ALL SELECT 'sub_modules', 'PROPERTY', '/properties', '/business/properties'
  UNION ALL SELECT 'sub_modules', 'READING_SOURCES', '/platform/integrations/reading-sources', '/business/integrations/meter-reading-sources'
  UNION ALL SELECT 'sub_modules', 'REGISTRATION_APPROVAL', '/customers/registration-approval', '/business/customers/registration-approvals'
  UNION ALL SELECT 'sub_modules', 'REGISTRATION_REQUESTS', '/customers/registration-requests', '/business/customers/registration-requests'
  UNION ALL SELECT 'sub_modules', 'SFTP_MONITOR', '/meters/sftp-monitor', '/business/meter-readings'
  UNION ALL SELECT 'sub_modules', 'TARIFF_CONFIG', '/admin/business/tariff-config', '/business/billing-configuration/tariffs'
  UNION ALL SELECT 'sub_modules', 'UNIT', '/units', '/business/units'
  UNION ALL SELECT 'sub_modules', 'BILL_REGISTER', '/billing/register', '/business/billing/register'
  UNION ALL SELECT 'sub_modules', 'BILLING_DASHBOARD', '/billing', '/business/billing'
  UNION ALL SELECT 'sub_modules', 'GENERATE_BILLS', '/billing/generate', '/business/billing/generate'
  UNION ALL SELECT 'sub_modules', 'IMPORT_CENTER', '/meters/import-center', '/business/meters/import-center'
  UNION ALL SELECT 'sub_modules', 'PAYMENTS', '/billing/payments', '/business/billing/payments'
  UNION ALL SELECT 'sub_modules', 'RESOURCE_CATALOG', '/system-admin/resources', '/system/resources'
  UNION ALL SELECT 'sub_modules', 'SERVICE_REQUESTS_TICKETS', '/customers/tickets', '/business/customers/tickets'
  UNION ALL SELECT 'sub_modules', 'ATTRIBUTES', '/system-admin/attributes', '/system/business-parameters'
  UNION ALL SELECT 'sub_modules', 'LFM', '/system-admin/lov-master', '/system/lookup-values'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_ADMINISTRATORS', '/system-admin/users', '/system/users'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_AUDIT', '/platform/audit/logs', '/system/audit-log'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_CONFIGURATION', '/platform/settings/smtp', '/system/settings/smtp'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_OPERATIONS', '/platform/system-health', '/system/operations/health'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_POLICIES', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_ROLES', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'sub_modules', 'POLICY_MANAGEMENT', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'sub_modules', 'ROLE_MANAGEMENT', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'BILLING_CYCLE', '/admin/business/billing-cycle', '/business/billing-configuration/cycles'
  UNION ALL SELECT 'screens', 'BILLING_CYCLE_APPROVAL', '/finance/billing-cycle-approval', '/business/finance/billing-cycle-approvals'
  UNION ALL SELECT 'screens', 'BILLING_READINESS', '/meters/billing-readiness', '/business/meter-readings/billing-readiness'
  UNION ALL SELECT 'screens', 'BILLING_READINESS_BILL_RUN', '/billing/bill-run-register', '/business/billing/bill-runs'
  UNION ALL SELECT 'screens', 'BUSINESS_AUDIT', '/system-admin/business-audit', '/business/audit-log'
  UNION ALL SELECT 'screens', 'COMMUNITY', '/communities', '/business/communities'
  UNION ALL SELECT 'screens', 'CUSTOMER', '/customers', '/business/customers'
  UNION ALL SELECT 'screens', 'DAILY_METER_READINGS', '/meters/daily-meter-readings', '/business/meter-readings/daily'
  UNION ALL SELECT 'screens', 'EMAIL_TEMPLATES', '/system-admin/email-templates', '/business/email-templates'
  UNION ALL SELECT 'screens', 'INTEGRATION_SOURCES', '/platform/integrations', '/business/integrations/sources'
  UNION ALL SELECT 'screens', 'METER_INVENTORY', '/meters/inventory', '/business/meters/inventory'
  UNION ALL SELECT 'screens', 'METER_LIST', '/meters', '/business/meters'
  UNION ALL SELECT 'screens', 'PROPERTY', NULL, '/business/properties'
  UNION ALL SELECT 'screens', 'READING_SOURCES', '/platform/integrations/reading-sources', '/business/integrations/meter-reading-sources'
  UNION ALL SELECT 'screens', 'REGISTRATION_APPROVAL', '/customers/registration-approval', '/business/customers/registration-approvals'
  UNION ALL SELECT 'screens', 'REGISTRATION_REQUESTS', '/customers/registration-requests', '/business/customers/registration-requests'
  UNION ALL SELECT 'screens', 'SFTP_MONITOR', '/meters/sftp-monitor', '/business/meter-readings'
  UNION ALL SELECT 'screens', 'TARIFF_APPROVAL', '/finance/tariff-approval', '/business/finance/tariff-approvals'
  UNION ALL SELECT 'screens', 'TARIFF_CONFIG', '/admin/business/tariff-config', '/business/billing-configuration/tariffs'
  UNION ALL SELECT 'screens', 'UNIT', NULL, '/business/units'
  UNION ALL SELECT 'screens', 'WORKFLOW', '/admin/business/workflow', '/business/billing-configuration/workflows'
  UNION ALL SELECT 'screens', 'BILL_REGISTER_SCREEN', '/billing/register', '/business/billing/register'
  UNION ALL SELECT 'screens', 'DOCUMENT_SET_DEFINITION', '/system-admin/document-set-definition', '/system/document-set-definition'
  UNION ALL SELECT 'screens', 'IMPORT_CENTER', '/meters/import-center', '/business/meters/import-center'
  UNION ALL SELECT 'screens', 'RESOURCE', '/system-admin/resources', '/system/resources'
  UNION ALL SELECT 'screens', 'SERVICE_REQUESTS_TICKETS', '/customers/tickets', '/business/customers/tickets'
  UNION ALL SELECT 'screens', 'USER_OVERVIEW', '/system-admin/users/overview', '/system/users/overview'
  UNION ALL SELECT 'screens', 'ATTRIBUTES', '/system-admin/attributes', '/system/business-parameters'
  UNION ALL SELECT 'screens', 'LFM', '/system-admin/lov-master', '/system/lookup-values'
  UNION ALL SELECT 'screens', 'PLATFORM_ADMINISTRATORS', '/system-admin/users', '/system/users'
  UNION ALL SELECT 'screens', 'PLATFORM_AUDIT', '/platform/audit/logs', '/system/audit-log'
  UNION ALL SELECT 'screens', 'PLATFORM_CONFIGURATION', '/platform/settings/smtp', '/system/settings/smtp'
  UNION ALL SELECT 'screens', 'PLATFORM_OPERATIONS', '/platform/system-health', '/system/operations/health'
  UNION ALL SELECT 'screens', 'PLATFORM_POLICIES', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'screens', 'PLATFORM_ROLES', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'POLICY', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'screens', 'ROLE', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'USER_LIST', '/system-admin/users', '/system/users'
) e ON e.tbl = t.tbl AND e.code = t.code
GROUP BY state;

-- 1b. Row by row (anything that is not canonical is listed first).
SELECT t.tbl, t.code, t.url AS stored_url, e.new_url AS canonical, CASE WHEN t.url <=> e.new_url THEN 'canonical' WHEN t.url <=> e.old_url THEN 'old (not migrated yet)' ELSE 'OTHER (edited by hand?)' END AS state
FROM (
  SELECT 'modules' AS tbl, code, url FROM `modules`
  UNION ALL SELECT 'sub_modules', code, url FROM `sub_modules`
  UNION ALL SELECT 'screens', code, url FROM `screens`
) t
JOIN (
  SELECT 'modules' AS tbl, 'DASHBOARD' AS code, '/' AS old_url, '/business/dashboard' AS new_url
  UNION ALL SELECT 'sub_modules', 'BILL_RUN_REGISTER', '/billing/bill-run-register', '/business/billing/bill-runs'
  UNION ALL SELECT 'sub_modules', 'BILLING_READINESS', '/meters/billing-readiness', '/business/meter-readings/billing-readiness'
  UNION ALL SELECT 'sub_modules', 'BUSINESS_AUDIT', '/system-admin/business-audit', '/business/audit-log'
  UNION ALL SELECT 'sub_modules', 'COMMUNITY', '/communities', '/business/communities'
  UNION ALL SELECT 'sub_modules', 'CUSTOMER_LIST', '/customers', '/business/customers'
  UNION ALL SELECT 'sub_modules', 'DAILY_METER_READINGS', '/meters/daily-meter-readings', '/business/meter-readings/daily'
  UNION ALL SELECT 'sub_modules', 'EMAIL_TEMPLATES', '/system-admin/email-templates', '/business/email-templates'
  UNION ALL SELECT 'sub_modules', 'INTEGRATION_SOURCES', '/platform/integrations', '/business/integrations/sources'
  UNION ALL SELECT 'sub_modules', 'MANAGE_INVOICES', '/billing/invoices', '/business/billing/invoices'
  UNION ALL SELECT 'sub_modules', 'METER_INVENTORY', '/meters/inventory', '/business/meters/inventory'
  UNION ALL SELECT 'sub_modules', 'METER_LIST', '/meters', '/business/meters'
  UNION ALL SELECT 'sub_modules', 'PROPERTY', '/properties', '/business/properties'
  UNION ALL SELECT 'sub_modules', 'READING_SOURCES', '/platform/integrations/reading-sources', '/business/integrations/meter-reading-sources'
  UNION ALL SELECT 'sub_modules', 'REGISTRATION_APPROVAL', '/customers/registration-approval', '/business/customers/registration-approvals'
  UNION ALL SELECT 'sub_modules', 'REGISTRATION_REQUESTS', '/customers/registration-requests', '/business/customers/registration-requests'
  UNION ALL SELECT 'sub_modules', 'SFTP_MONITOR', '/meters/sftp-monitor', '/business/meter-readings'
  UNION ALL SELECT 'sub_modules', 'TARIFF_CONFIG', '/admin/business/tariff-config', '/business/billing-configuration/tariffs'
  UNION ALL SELECT 'sub_modules', 'UNIT', '/units', '/business/units'
  UNION ALL SELECT 'sub_modules', 'BILL_REGISTER', '/billing/register', '/business/billing/register'
  UNION ALL SELECT 'sub_modules', 'BILLING_DASHBOARD', '/billing', '/business/billing'
  UNION ALL SELECT 'sub_modules', 'GENERATE_BILLS', '/billing/generate', '/business/billing/generate'
  UNION ALL SELECT 'sub_modules', 'IMPORT_CENTER', '/meters/import-center', '/business/meters/import-center'
  UNION ALL SELECT 'sub_modules', 'PAYMENTS', '/billing/payments', '/business/billing/payments'
  UNION ALL SELECT 'sub_modules', 'RESOURCE_CATALOG', '/system-admin/resources', '/system/resources'
  UNION ALL SELECT 'sub_modules', 'SERVICE_REQUESTS_TICKETS', '/customers/tickets', '/business/customers/tickets'
  UNION ALL SELECT 'sub_modules', 'ATTRIBUTES', '/system-admin/attributes', '/system/business-parameters'
  UNION ALL SELECT 'sub_modules', 'LFM', '/system-admin/lov-master', '/system/lookup-values'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_ADMINISTRATORS', '/system-admin/users', '/system/users'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_AUDIT', '/platform/audit/logs', '/system/audit-log'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_CONFIGURATION', '/platform/settings/smtp', '/system/settings/smtp'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_OPERATIONS', '/platform/system-health', '/system/operations/health'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_POLICIES', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'sub_modules', 'PLATFORM_ROLES', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'sub_modules', 'POLICY_MANAGEMENT', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'sub_modules', 'ROLE_MANAGEMENT', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'BILLING_CYCLE', '/admin/business/billing-cycle', '/business/billing-configuration/cycles'
  UNION ALL SELECT 'screens', 'BILLING_CYCLE_APPROVAL', '/finance/billing-cycle-approval', '/business/finance/billing-cycle-approvals'
  UNION ALL SELECT 'screens', 'BILLING_READINESS', '/meters/billing-readiness', '/business/meter-readings/billing-readiness'
  UNION ALL SELECT 'screens', 'BILLING_READINESS_BILL_RUN', '/billing/bill-run-register', '/business/billing/bill-runs'
  UNION ALL SELECT 'screens', 'BUSINESS_AUDIT', '/system-admin/business-audit', '/business/audit-log'
  UNION ALL SELECT 'screens', 'COMMUNITY', '/communities', '/business/communities'
  UNION ALL SELECT 'screens', 'CUSTOMER', '/customers', '/business/customers'
  UNION ALL SELECT 'screens', 'DAILY_METER_READINGS', '/meters/daily-meter-readings', '/business/meter-readings/daily'
  UNION ALL SELECT 'screens', 'EMAIL_TEMPLATES', '/system-admin/email-templates', '/business/email-templates'
  UNION ALL SELECT 'screens', 'INTEGRATION_SOURCES', '/platform/integrations', '/business/integrations/sources'
  UNION ALL SELECT 'screens', 'METER_INVENTORY', '/meters/inventory', '/business/meters/inventory'
  UNION ALL SELECT 'screens', 'METER_LIST', '/meters', '/business/meters'
  UNION ALL SELECT 'screens', 'PROPERTY', NULL, '/business/properties'
  UNION ALL SELECT 'screens', 'READING_SOURCES', '/platform/integrations/reading-sources', '/business/integrations/meter-reading-sources'
  UNION ALL SELECT 'screens', 'REGISTRATION_APPROVAL', '/customers/registration-approval', '/business/customers/registration-approvals'
  UNION ALL SELECT 'screens', 'REGISTRATION_REQUESTS', '/customers/registration-requests', '/business/customers/registration-requests'
  UNION ALL SELECT 'screens', 'SFTP_MONITOR', '/meters/sftp-monitor', '/business/meter-readings'
  UNION ALL SELECT 'screens', 'TARIFF_APPROVAL', '/finance/tariff-approval', '/business/finance/tariff-approvals'
  UNION ALL SELECT 'screens', 'TARIFF_CONFIG', '/admin/business/tariff-config', '/business/billing-configuration/tariffs'
  UNION ALL SELECT 'screens', 'UNIT', NULL, '/business/units'
  UNION ALL SELECT 'screens', 'WORKFLOW', '/admin/business/workflow', '/business/billing-configuration/workflows'
  UNION ALL SELECT 'screens', 'BILL_REGISTER_SCREEN', '/billing/register', '/business/billing/register'
  UNION ALL SELECT 'screens', 'DOCUMENT_SET_DEFINITION', '/system-admin/document-set-definition', '/system/document-set-definition'
  UNION ALL SELECT 'screens', 'IMPORT_CENTER', '/meters/import-center', '/business/meters/import-center'
  UNION ALL SELECT 'screens', 'RESOURCE', '/system-admin/resources', '/system/resources'
  UNION ALL SELECT 'screens', 'SERVICE_REQUESTS_TICKETS', '/customers/tickets', '/business/customers/tickets'
  UNION ALL SELECT 'screens', 'USER_OVERVIEW', '/system-admin/users/overview', '/system/users/overview'
  UNION ALL SELECT 'screens', 'ATTRIBUTES', '/system-admin/attributes', '/system/business-parameters'
  UNION ALL SELECT 'screens', 'LFM', '/system-admin/lov-master', '/system/lookup-values'
  UNION ALL SELECT 'screens', 'PLATFORM_ADMINISTRATORS', '/system-admin/users', '/system/users'
  UNION ALL SELECT 'screens', 'PLATFORM_AUDIT', '/platform/audit/logs', '/system/audit-log'
  UNION ALL SELECT 'screens', 'PLATFORM_CONFIGURATION', '/platform/settings/smtp', '/system/settings/smtp'
  UNION ALL SELECT 'screens', 'PLATFORM_OPERATIONS', '/platform/system-health', '/system/operations/health'
  UNION ALL SELECT 'screens', 'PLATFORM_POLICIES', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'screens', 'PLATFORM_ROLES', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'POLICY', '/system-admin/policies', '/system/policies'
  UNION ALL SELECT 'screens', 'ROLE', '/system-admin/roles', '/system/roles'
  UNION ALL SELECT 'screens', 'USER_LIST', '/system-admin/users', '/system/users'
) e ON e.tbl = t.tbl AND e.code = t.code
ORDER BY (t.url <=> e.new_url), t.tbl, t.code;

-- 2. No ACTIVE catalogue row may still point to an old address (expected: no rows).
SELECT 'old-address check' AS step, tbl, code, url FROM (
  SELECT 'modules' AS tbl, code, url, isActive FROM `modules` WHERE deleted_at IS NULL
  UNION ALL SELECT 'sub_modules', code, url, isActive FROM `sub_modules` WHERE deleted_at IS NULL
  UNION ALL SELECT 'screens', code, url, isActive FROM `screens` WHERE deleted_at IS NULL
) x
WHERE isActive = 1 AND (url LIKE '/platform%' OR url LIKE '/system-admin%' OR url LIKE '/meters%' OR url LIKE '/communities%' OR url LIKE '/properties%' OR url LIKE '/units%'
   OR url LIKE '/customers%' OR url LIKE '/billing%' OR url LIKE '/finance%' OR url LIKE '/admin/%' OR url LIKE '/business-dashboard%');

-- Look at the result sets above. If they are as expected, run COMMIT; otherwise ROLLBACK;
-- COMMIT;
-- ROLLBACK;
