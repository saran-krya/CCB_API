-- CCB — canonical navigation URLs (/system/** and /business/**): ROLLBACK
-- Database: ccb (MySQL). DATA ONLY: updates the `url` column of the navigation catalogue (modules, sub_modules, screens) and nothing else.
-- Every statement names ONE row by table + code and only touches it while it still holds the expected value, so the script is safe to run twice.
-- NOT executed by anyone yet: review first.
-- Puts each listed row back to the address it held before the UP script, and only where it still holds the canonical one. Rows nobody listed are not touched.

START TRANSACTION;

UPDATE `modules` SET `url` = '/' WHERE `code` = 'DASHBOARD' AND `url` = '/business/dashboard';  -- BUSINESS: /business/dashboard -> /
UPDATE `sub_modules` SET `url` = '/billing/bill-run-register' WHERE `code` = 'BILL_RUN_REGISTER' AND `url` = '/business/billing/bill-runs';  -- BUSINESS: /business/billing/bill-runs -> /billing/bill-run-register
UPDATE `sub_modules` SET `url` = '/meters/billing-readiness' WHERE `code` = 'BILLING_READINESS' AND `url` = '/business/meter-readings/billing-readiness';  -- BUSINESS: /business/meter-readings/billing-readiness -> /meters/billing-readiness
UPDATE `sub_modules` SET `url` = '/system-admin/business-audit' WHERE `code` = 'BUSINESS_AUDIT' AND `url` = '/business/audit-log';  -- BUSINESS: /business/audit-log -> /system-admin/business-audit
UPDATE `sub_modules` SET `url` = '/communities' WHERE `code` = 'COMMUNITY' AND `url` = '/business/communities';  -- BUSINESS: /business/communities -> /communities
UPDATE `sub_modules` SET `url` = '/customers' WHERE `code` = 'CUSTOMER_LIST' AND `url` = '/business/customers';  -- BUSINESS: /business/customers -> /customers
UPDATE `sub_modules` SET `url` = '/meters/daily-meter-readings' WHERE `code` = 'DAILY_METER_READINGS' AND `url` = '/business/meter-readings/daily';  -- BUSINESS: /business/meter-readings/daily -> /meters/daily-meter-readings
UPDATE `sub_modules` SET `url` = '/system-admin/email-templates' WHERE `code` = 'EMAIL_TEMPLATES' AND `url` = '/business/email-templates';  -- BUSINESS: /business/email-templates -> /system-admin/email-templates
UPDATE `sub_modules` SET `url` = '/platform/integrations' WHERE `code` = 'INTEGRATION_SOURCES' AND `url` = '/business/integrations/sources';  -- BUSINESS: /business/integrations/sources -> /platform/integrations
UPDATE `sub_modules` SET `url` = '/billing/invoices' WHERE `code` = 'MANAGE_INVOICES' AND `url` = '/business/billing/invoices';  -- BUSINESS: /business/billing/invoices -> /billing/invoices
UPDATE `sub_modules` SET `url` = '/meters/inventory' WHERE `code` = 'METER_INVENTORY' AND `url` = '/business/meters/inventory';  -- BUSINESS: /business/meters/inventory -> /meters/inventory
UPDATE `sub_modules` SET `url` = '/meters' WHERE `code` = 'METER_LIST' AND `url` = '/business/meters';  -- BUSINESS: /business/meters -> /meters
UPDATE `sub_modules` SET `url` = '/properties' WHERE `code` = 'PROPERTY' AND `url` = '/business/properties';  -- BUSINESS: /business/properties -> /properties
UPDATE `sub_modules` SET `url` = '/platform/integrations/reading-sources' WHERE `code` = 'READING_SOURCES' AND `url` = '/business/integrations/meter-reading-sources';  -- BUSINESS: /business/integrations/meter-reading-sources -> /platform/integrations/reading-sources
UPDATE `sub_modules` SET `url` = '/customers/registration-approval' WHERE `code` = 'REGISTRATION_APPROVAL' AND `url` = '/business/customers/registration-approvals';  -- BUSINESS: /business/customers/registration-approvals -> /customers/registration-approval
UPDATE `sub_modules` SET `url` = '/customers/registration-requests' WHERE `code` = 'REGISTRATION_REQUESTS' AND `url` = '/business/customers/registration-requests';  -- BUSINESS: /business/customers/registration-requests -> /customers/registration-requests
UPDATE `sub_modules` SET `url` = '/meters/sftp-monitor' WHERE `code` = 'SFTP_MONITOR' AND `url` = '/business/meter-readings';  -- BUSINESS: /business/meter-readings -> /meters/sftp-monitor
UPDATE `sub_modules` SET `url` = '/admin/business/tariff-config' WHERE `code` = 'TARIFF_CONFIG' AND `url` = '/business/billing-configuration/tariffs';  -- BUSINESS: /business/billing-configuration/tariffs -> /admin/business/tariff-config
UPDATE `sub_modules` SET `url` = '/units' WHERE `code` = 'UNIT' AND `url` = '/business/units';  -- BUSINESS: /business/units -> /units
UPDATE `sub_modules` SET `url` = '/billing/register' WHERE `code` = 'BILL_REGISTER' AND `url` = '/business/billing/register';  -- RESERVED: /business/billing/register -> /billing/register
UPDATE `sub_modules` SET `url` = '/billing' WHERE `code` = 'BILLING_DASHBOARD' AND `url` = '/business/billing';  -- RESERVED: /business/billing -> /billing
UPDATE `sub_modules` SET `url` = '/billing/generate' WHERE `code` = 'GENERATE_BILLS' AND `url` = '/business/billing/generate';  -- RESERVED: /business/billing/generate -> /billing/generate
UPDATE `sub_modules` SET `url` = '/meters/import-center' WHERE `code` = 'IMPORT_CENTER' AND `url` = '/business/meters/import-center';  -- RESERVED: /business/meters/import-center -> /meters/import-center
UPDATE `sub_modules` SET `url` = '/billing/payments' WHERE `code` = 'PAYMENTS' AND `url` = '/business/billing/payments';  -- RESERVED: /business/billing/payments -> /billing/payments
UPDATE `sub_modules` SET `url` = '/system-admin/resources' WHERE `code` = 'RESOURCE_CATALOG' AND `url` = '/system/resources';  -- RESERVED: /system/resources -> /system-admin/resources
UPDATE `sub_modules` SET `url` = '/customers/tickets' WHERE `code` = 'SERVICE_REQUESTS_TICKETS' AND `url` = '/business/customers/tickets';  -- RESERVED: /business/customers/tickets -> /customers/tickets
UPDATE `sub_modules` SET `url` = '/system-admin/attributes' WHERE `code` = 'ATTRIBUTES' AND `url` = '/system/business-parameters';  -- SYSTEM: /system/business-parameters -> /system-admin/attributes
UPDATE `sub_modules` SET `url` = '/system-admin/lov-master' WHERE `code` = 'LFM' AND `url` = '/system/lookup-values';  -- SYSTEM: /system/lookup-values -> /system-admin/lov-master
UPDATE `sub_modules` SET `url` = '/system-admin/users' WHERE `code` = 'PLATFORM_ADMINISTRATORS' AND `url` = '/system/users';  -- SYSTEM: /system/users -> /system-admin/users
UPDATE `sub_modules` SET `url` = '/platform/audit/logs' WHERE `code` = 'PLATFORM_AUDIT' AND `url` = '/system/audit-log';  -- SYSTEM: /system/audit-log -> /platform/audit/logs
UPDATE `sub_modules` SET `url` = '/platform/settings/smtp' WHERE `code` = 'PLATFORM_CONFIGURATION' AND `url` = '/system/settings/smtp';  -- SYSTEM: /system/settings/smtp -> /platform/settings/smtp
UPDATE `sub_modules` SET `url` = '/platform/system-health' WHERE `code` = 'PLATFORM_OPERATIONS' AND `url` = '/system/operations/health';  -- SYSTEM: /system/operations/health -> /platform/system-health
UPDATE `sub_modules` SET `url` = '/system-admin/policies' WHERE `code` = 'PLATFORM_POLICIES' AND `url` = '/system/policies';  -- SYSTEM: /system/policies -> /system-admin/policies
UPDATE `sub_modules` SET `url` = '/system-admin/roles' WHERE `code` = 'PLATFORM_ROLES' AND `url` = '/system/roles';  -- SYSTEM: /system/roles -> /system-admin/roles
UPDATE `sub_modules` SET `url` = '/system-admin/policies' WHERE `code` = 'POLICY_MANAGEMENT' AND `url` = '/system/policies';  -- SYSTEM: /system/policies -> /system-admin/policies
UPDATE `sub_modules` SET `url` = '/system-admin/roles' WHERE `code` = 'ROLE_MANAGEMENT' AND `url` = '/system/roles';  -- SYSTEM: /system/roles -> /system-admin/roles
UPDATE `screens` SET `url` = '/admin/business/billing-cycle' WHERE `code` = 'BILLING_CYCLE' AND `url` = '/business/billing-configuration/cycles';  -- BUSINESS: /business/billing-configuration/cycles -> /admin/business/billing-cycle
UPDATE `screens` SET `url` = '/finance/billing-cycle-approval' WHERE `code` = 'BILLING_CYCLE_APPROVAL' AND `url` = '/business/finance/billing-cycle-approvals';  -- BUSINESS: /business/finance/billing-cycle-approvals -> /finance/billing-cycle-approval
UPDATE `screens` SET `url` = '/meters/billing-readiness' WHERE `code` = 'BILLING_READINESS' AND `url` = '/business/meter-readings/billing-readiness';  -- BUSINESS: /business/meter-readings/billing-readiness -> /meters/billing-readiness
UPDATE `screens` SET `url` = '/billing/bill-run-register' WHERE `code` = 'BILLING_READINESS_BILL_RUN' AND `url` = '/business/billing/bill-runs';  -- BUSINESS: /business/billing/bill-runs -> /billing/bill-run-register
UPDATE `screens` SET `url` = '/system-admin/business-audit' WHERE `code` = 'BUSINESS_AUDIT' AND `url` = '/business/audit-log';  -- BUSINESS: /business/audit-log -> /system-admin/business-audit
UPDATE `screens` SET `url` = '/communities' WHERE `code` = 'COMMUNITY' AND `url` = '/business/communities';  -- BUSINESS: /business/communities -> /communities
UPDATE `screens` SET `url` = '/customers' WHERE `code` = 'CUSTOMER' AND `url` = '/business/customers';  -- BUSINESS: /business/customers -> /customers
UPDATE `screens` SET `url` = '/meters/daily-meter-readings' WHERE `code` = 'DAILY_METER_READINGS' AND `url` = '/business/meter-readings/daily';  -- BUSINESS: /business/meter-readings/daily -> /meters/daily-meter-readings
UPDATE `screens` SET `url` = '/system-admin/email-templates' WHERE `code` = 'EMAIL_TEMPLATES' AND `url` = '/business/email-templates';  -- BUSINESS: /business/email-templates -> /system-admin/email-templates
UPDATE `screens` SET `url` = '/platform/integrations' WHERE `code` = 'INTEGRATION_SOURCES' AND `url` = '/business/integrations/sources';  -- BUSINESS: /business/integrations/sources -> /platform/integrations
UPDATE `screens` SET `url` = '/meters/inventory' WHERE `code` = 'METER_INVENTORY' AND `url` = '/business/meters/inventory';  -- BUSINESS: /business/meters/inventory -> /meters/inventory
UPDATE `screens` SET `url` = '/meters' WHERE `code` = 'METER_LIST' AND `url` = '/business/meters';  -- BUSINESS: /business/meters -> /meters
UPDATE `screens` SET `url` = NULL WHERE `code` = 'PROPERTY' AND `url` = '/business/properties';  -- BUSINESS: /business/properties -> NULL
UPDATE `screens` SET `url` = '/platform/integrations/reading-sources' WHERE `code` = 'READING_SOURCES' AND `url` = '/business/integrations/meter-reading-sources';  -- BUSINESS: /business/integrations/meter-reading-sources -> /platform/integrations/reading-sources
UPDATE `screens` SET `url` = '/customers/registration-approval' WHERE `code` = 'REGISTRATION_APPROVAL' AND `url` = '/business/customers/registration-approvals';  -- BUSINESS: /business/customers/registration-approvals -> /customers/registration-approval
UPDATE `screens` SET `url` = '/customers/registration-requests' WHERE `code` = 'REGISTRATION_REQUESTS' AND `url` = '/business/customers/registration-requests';  -- BUSINESS: /business/customers/registration-requests -> /customers/registration-requests
UPDATE `screens` SET `url` = '/meters/sftp-monitor' WHERE `code` = 'SFTP_MONITOR' AND `url` = '/business/meter-readings';  -- BUSINESS: /business/meter-readings -> /meters/sftp-monitor
UPDATE `screens` SET `url` = '/finance/tariff-approval' WHERE `code` = 'TARIFF_APPROVAL' AND `url` = '/business/finance/tariff-approvals';  -- BUSINESS: /business/finance/tariff-approvals -> /finance/tariff-approval
UPDATE `screens` SET `url` = '/admin/business/tariff-config' WHERE `code` = 'TARIFF_CONFIG' AND `url` = '/business/billing-configuration/tariffs';  -- BUSINESS: /business/billing-configuration/tariffs -> /admin/business/tariff-config
UPDATE `screens` SET `url` = NULL WHERE `code` = 'UNIT' AND `url` = '/business/units';  -- BUSINESS: /business/units -> NULL
UPDATE `screens` SET `url` = '/admin/business/workflow' WHERE `code` = 'WORKFLOW' AND `url` = '/business/billing-configuration/workflows';  -- BUSINESS: /business/billing-configuration/workflows -> /admin/business/workflow
UPDATE `screens` SET `url` = '/billing/register' WHERE `code` = 'BILL_REGISTER_SCREEN' AND `url` = '/business/billing/register';  -- RESERVED: /business/billing/register -> /billing/register
UPDATE `screens` SET `url` = '/system-admin/document-set-definition' WHERE `code` = 'DOCUMENT_SET_DEFINITION' AND `url` = '/system/document-set-definition';  -- RESERVED: /system/document-set-definition -> /system-admin/document-set-definition
UPDATE `screens` SET `url` = '/meters/import-center' WHERE `code` = 'IMPORT_CENTER' AND `url` = '/business/meters/import-center';  -- RESERVED: /business/meters/import-center -> /meters/import-center
UPDATE `screens` SET `url` = '/system-admin/resources' WHERE `code` = 'RESOURCE' AND `url` = '/system/resources';  -- RESERVED: /system/resources -> /system-admin/resources
UPDATE `screens` SET `url` = '/customers/tickets' WHERE `code` = 'SERVICE_REQUESTS_TICKETS' AND `url` = '/business/customers/tickets';  -- RESERVED: /business/customers/tickets -> /customers/tickets
UPDATE `screens` SET `url` = '/system-admin/users/overview' WHERE `code` = 'USER_OVERVIEW' AND `url` = '/system/users/overview';  -- RESERVED: /system/users/overview -> /system-admin/users/overview
UPDATE `screens` SET `url` = '/system-admin/attributes' WHERE `code` = 'ATTRIBUTES' AND `url` = '/system/business-parameters';  -- SYSTEM: /system/business-parameters -> /system-admin/attributes
UPDATE `screens` SET `url` = '/system-admin/lov-master' WHERE `code` = 'LFM' AND `url` = '/system/lookup-values';  -- SYSTEM: /system/lookup-values -> /system-admin/lov-master
UPDATE `screens` SET `url` = '/system-admin/users' WHERE `code` = 'PLATFORM_ADMINISTRATORS' AND `url` = '/system/users';  -- SYSTEM: /system/users -> /system-admin/users
UPDATE `screens` SET `url` = '/platform/audit/logs' WHERE `code` = 'PLATFORM_AUDIT' AND `url` = '/system/audit-log';  -- SYSTEM: /system/audit-log -> /platform/audit/logs
UPDATE `screens` SET `url` = '/platform/settings/smtp' WHERE `code` = 'PLATFORM_CONFIGURATION' AND `url` = '/system/settings/smtp';  -- SYSTEM: /system/settings/smtp -> /platform/settings/smtp
UPDATE `screens` SET `url` = '/platform/system-health' WHERE `code` = 'PLATFORM_OPERATIONS' AND `url` = '/system/operations/health';  -- SYSTEM: /system/operations/health -> /platform/system-health
UPDATE `screens` SET `url` = '/system-admin/policies' WHERE `code` = 'PLATFORM_POLICIES' AND `url` = '/system/policies';  -- SYSTEM: /system/policies -> /system-admin/policies
UPDATE `screens` SET `url` = '/system-admin/roles' WHERE `code` = 'PLATFORM_ROLES' AND `url` = '/system/roles';  -- SYSTEM: /system/roles -> /system-admin/roles
UPDATE `screens` SET `url` = '/system-admin/policies' WHERE `code` = 'POLICY' AND `url` = '/system/policies';  -- SYSTEM: /system/policies -> /system-admin/policies
UPDATE `screens` SET `url` = '/system-admin/roles' WHERE `code` = 'ROLE' AND `url` = '/system/roles';  -- SYSTEM: /system/roles -> /system-admin/roles
UPDATE `screens` SET `url` = '/system-admin/users' WHERE `code` = 'USER_LIST' AND `url` = '/system/users';  -- SYSTEM: /system/users -> /system-admin/users

-- Check (still inside the transaction): after the rollback every listed row must say 'old (not migrated yet)'.
SELECT 'after rollback' AS step, CASE WHEN t.url <=> e.new_url THEN 'canonical' WHEN t.url <=> e.old_url THEN 'old (not migrated yet)' ELSE 'OTHER (edited by hand?)' END AS state, COUNT(*) AS n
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

-- If the check is as expected, run COMMIT; otherwise ROLLBACK;
-- COMMIT;
-- ROLLBACK;
