import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { isSystemProtectedRoleName } from '../../common/security/administrator-roles';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { RedisService } from '../../redis/redis.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { AttributeQueryDto, attributeValueErrorMessage, isValueValidForType, UpdateAttributeDto } from './dto/attribute.dto';
import { Attribute, AttributeScope, AttributeValueType } from './entities/attribute.entity';
import { LOCKABLE_TARIFF_FIELDS } from '../tariff/tariff.constants';
import { REGISTRATION_TERMS_AND_CONDITIONS_DEFAULT } from '../../bootstrap/seed-data';
import { ATTRIBUTE_KEY } from './attribute.constants';
import { SETTINGS_MANAGED_ATTRIBUTE_KEYS, SYSTEM_SETTING_DEFAULTS, validateSystemSettingValue } from './system-setting.rules';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { ENV_KEY } from '../../common/constants/env.constants';
import { APP_MODULE_KEY } from '../../common/constants/app-module.constants';

// Cache-aside for getValueByKey — the single hottest Attribute read in the codebase (isMandatory/
// getJsonValueByKey/getCustomerValueByKey all call it, plus the controller's own findAll({ key })
// path). Deterministic, single-key-per-attribute cache key; see getValueByKey's own doc comment for
// the full read flow and update()'s own comment for invalidation.
function attributeCacheKey(key: string): string {
  return `attribute:${key}`;
}

const CYCLE_SENSITIVE_KEYS = new Set([
  ATTRIBUTE_KEY.VAT_RATE,
  ATTRIBUTE_KEY.SUPER_ADMIN_REVOKE_AFTER_CYCLE_CLOSE,
  ATTRIBUTE_KEY.SUPER_ADMIN_FORCE_TARIFF_ACTIVATION,
  ATTRIBUTE_KEY.FINANCE_OVERRIDE_VALIDATION_AT_BILL_RUN,
]);

const ATTRIBUTE_BOUNDS: Record<string, { min: number; max: number }> = {
  SESSION_TIMEOUT_MINUTES: { min: 30, max: 1440 }, // 30 minutes to 24 hours
  // the automatic reading checks (sftp/reading-checks.ts reads the same bounds back, and falls back to its defaults outside them)
  READING_STUCK_READINGS: { min: 2, max: 30 },
  READING_SPIKE_MULTIPLIER: { min: 1.5, max: 20 },
  READING_SPIKE_MIN_HISTORY_DAYS: { min: 3, max: 60 },
  READING_MAX_DAILY_MULTIPLE: { min: 0, max: 100 },
  READING_HARD_MAX_DAILY_KWH: { min: 0, max: 10_000_000 },
  // risk-based approval (sftp/reading-risk.ts reads the same bounds back, and falls back to its defaults outside them)
  READING_AUTO_APPROVE_MAX_RISK: { min: 0, max: 60 },
  READING_HIGH_RISK_MIN_SCORE: { min: 40, max: 95 },
  READING_CRITICAL_RISK_MIN_SCORE: { min: 50, max: 100 },
};

function assertValidLockableTariffFields(value: string): void {
  const fields = value
    .split(',')
    .map((field) => field.trim())
    .filter(Boolean);

  if (!fields.length) {
    throw new BadRequestException('At least one field must be selected');
  }

  const invalid = fields.filter((field) => !LOCKABLE_TARIFF_FIELDS.has(field));
  if (invalid.length) {
    throw new BadRequestException(`Invalid field name(s): ${invalid.join(', ')}`);
  }
}

type AttributeSeedRow = Pick<Attribute, 'scope' | 'key' | 'label' | 'valueType' | 'value' | 'displayOrder'> &
  Partial<
    Pick<
      Attribute,
      | 'module'
      | 'groupKey'
      | 'groupLabel'
      | 'groupDescription'
      | 'description'
      | 'trueLabel'
      | 'falseLabel'
      | 'unit'
      | 'editable'
      | 'customerValue'
    >
  >;

function buildAttributeSeed(sessionTimeoutMinutes: number): AttributeSeedRow[] {
  const portalGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'portal_and_access',
    groupLabel: 'Portal and Access',
    groupDescription: 'Customer portal access controls, payment options, and authentication requirements',
  };

  const userManagementGroup = {
    module: APP_MODULE_KEY.USER_MANAGEMENT,
    groupKey: 'user_creation_rules',
    groupLabel: 'User Creation Rules',
    groupDescription: 'Field requirements applied when creating or editing users',
  };

  const roleManagementGroup = {
    module: APP_MODULE_KEY.ROLE_MANAGEMENT,
    groupKey: 'permission_management_rules',
    groupLabel: 'Permission Management Rules',
    groupDescription: 'Behavior controls for the role permission tree editor',
  };

  const billingCycleGroup = {
    module: APP_MODULE_KEY.BILLING_CYCLE,
    groupKey: 'billing_cycle_rules',
    groupLabel: 'Billing Cycle Rules',
    groupDescription: 'Default behavior and change controls for billing cycle records',
  };

  const tariffGroup = {
    module: APP_MODULE_KEY.TARIFF,
    groupKey: 'tariff_config_rules',
    groupLabel: 'Tariff Configuration Rules',
    groupDescription: 'Defaults and guardrails applied to the tariff creation, approval, and versioning workflow',
  };

  // The columns of the Excel EXPORT of the two inventories (System Attributes > Meter). The group key and the two attribute keys keep the names stored from when the same lists also drove a
  // bulk import (removed): an installation's configured columns live under them.
  const meterExportGroup = {
    module: APP_MODULE_KEY.METER,
    groupKey: 'meter_bulk_import',
    groupLabel: 'Export Columns',
    groupDescription: 'The columns and headers of the Master Meter and Sub Meter Excel export',
  };

  const readingChecksGroup = {
    module: APP_MODULE_KEY.METER,
    groupKey: 'reading_checks',
    groupLabel: 'Reading Checks',
    groupDescription: 'Limits of the automatic checks that flag a meter reading for review. A flagged reading is never deleted or changed; it waits for a reviewer',
  };

  const registrationDepositGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'registration_deposit',
    groupLabel: 'Registration Deposit',
    groupDescription: 'Whether the security deposit and activation fee are demanded when a registration request is raised',
  };

  const registrationDocumentCaptureGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'registration_document_capture',
    groupLabel: 'Registration Document Capture',
    groupDescription: 'Whether the registration wizard extracts document fields via OCR, or the applicant enters them manually',
  };

  const registrationWizardAssistanceGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'registration_wizard_assistance',
    groupLabel: 'Wizard Assistance',
    groupDescription: 'Visibility of the registration wizard\'s optional help surfaces — independent of each other and of document capture',
  };

  const registrationFieldRequirementsGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'registration_field_requirements',
    groupLabel: 'Field Requirements',
    groupDescription: 'Which registration wizard fields must be filled in before the applicant can proceed — enforced on both the wizard and the submit-for-review API call',
  };

  const ticketAssignmentGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'ticket_team_assignment',
    groupLabel: 'Team Assignment by Category',
    groupDescription: 'Whether raising a ticket in this category requires an explicit team assignment before it can progress',
  };

  const ticketRoutingGroup = {
    module: APP_MODULE_KEY.CUSTOMER,
    groupKey: 'ticket_single_department_routing',
    groupLabel: 'Single-Department Routing',
    groupDescription: 'Which department a Support Ticket category routes to',
  };

  return [
    {
      scope: AttributeScope.SYSTEM, key: 'DEFAULT_CURRENCY', label: 'Default Currency',
      description: 'Fixed for UAE', valueType: AttributeValueType.TEXT, value: 'AED',
      editable: false, displayOrder: 1,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.VAT_RATE, label: 'VAT Rate',
      description: 'UAE FTA standard', valueType: AttributeValueType.NUMBER, value: '5',
      unit: '%', displayOrder: 2,
    },
    {
      scope: AttributeScope.SYSTEM, key: 'SECURITY_DEPOSIT_VAT', label: 'Security Deposit VAT',
      description: 'UAE FTA regulation', valueType: AttributeValueType.TEXT, value: 'Always exempt',
      editable: false, displayOrder: 3,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.SUPER_ADMIN_REVOKE_AFTER_CYCLE_CLOSE,
      label: 'Super Admin Revoke After Cycle Close', valueType: AttributeValueType.BOOLEAN, value: 'true',
      trueLabel: 'Allowed with justification', falseLabel: 'Blocked', displayOrder: 4,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.SUPER_ADMIN_FORCE_TARIFF_ACTIVATION,
      label: 'Super Admin Force Tariff Activation', valueType: AttributeValueType.BOOLEAN, value: 'true',
      trueLabel: 'Allowed with justification', falseLabel: 'Blocked', displayOrder: 5,
    },
    {
      // The marker of the initial setup (modules/setup). Read-only here: SetupService is the only writer, so a delegated role holding EDIT_ATTRIBUTE
      // cannot re-open or fake it.
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.INITIAL_SETUP_COMPLETED,
      label: 'Initial Setup Completed', description: 'Whether the platform administrator has completed the initial setup wizard',
      valueType: AttributeValueType.BOOLEAN, value: 'false', trueLabel: 'Completed', falseLabel: 'Not completed',
      editable: false, displayOrder: 99,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.FINANCE_OVERRIDE_VALIDATION_AT_BILL_RUN,
      label: 'Finance Can Override Validation at Bill Run', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 6,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.SESSION_TIMEOUT_MINUTES, label: 'Session Timeout (minutes)',
      description: 'Controls how long a login session stays active before requiring re-authentication',
      valueType: AttributeValueType.NUMBER, value: String(sessionTimeoutMinutes), unit: 'minutes', displayOrder: 7,
    },
    {
      scope: AttributeScope.SYSTEM, key: 'REGISTRATION_TERMS_AND_CONDITIONS', label: 'Terms & Conditions Text',
      description: 'Shown on the registration wizard\'s Review & Submit step; the applicant must accept it before the request can be submitted for approval',
      valueType: AttributeValueType.TEXT, value: REGISTRATION_TERMS_AND_CONDITIONS_DEFAULT, displayOrder: 8,
    },

    // System Settings (Settings > System Settings): the system-wide defaults a user's own preferences fall back to, and
    // the notification switches. Validated by system-setting.rules.ts, edited through PATCH /settings/system.
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.DEFAULT_LANGUAGE, label: 'Default Language',
      description: 'Language for users who have not chosen their own; must be an active language in Lookup Field Master',
      valueType: AttributeValueType.TEXT, value: SYSTEM_SETTING_DEFAULTS.language, displayOrder: 9,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.DEFAULT_TIMEZONE, label: 'Default Time Zone',
      description: 'Time zone for users who have not chosen their own (an IANA name from the Time Zone lookup)',
      valueType: AttributeValueType.TEXT, value: SYSTEM_SETTING_DEFAULTS.timezone, displayOrder: 10,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.DEFAULT_DATE_FORMAT, label: 'Default Date Format',
      description: 'How dates are shown to users who have not chosen their own format',
      valueType: AttributeValueType.TEXT, value: SYSTEM_SETTING_DEFAULTS.dateFormat, displayOrder: 11,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.DEFAULT_PAGE_SIZE, label: 'Default Page Size',
      description: 'Rows per page in tables for users who have not chosen their own',
      valueType: AttributeValueType.NUMBER, value: String(SYSTEM_SETTING_DEFAULTS.pageSize), unit: 'rows', displayOrder: 12,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.DEFAULT_TABLE_DENSITY, label: 'Default Table Density',
      description: 'Row spacing in tables for users who have not chosen their own (comfortable or compact)',
      valueType: AttributeValueType.TEXT, value: SYSTEM_SETTING_DEFAULTS.tableDensity, displayOrder: 13,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.DEFAULT_SIDEBAR_STATE, label: 'Default Sidebar State',
      description: 'Whether the navigation sidebar starts expanded or collapsed for users who have not chosen their own',
      valueType: AttributeValueType.TEXT, value: SYSTEM_SETTING_DEFAULTS.sidebarState, displayOrder: 14,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.NOTIFICATIONS_EMAIL_ENABLED, label: 'Email Notifications',
      description: 'Master switch for notification e-mails sent to staff, such as overdue-approval notices; a user\'s own e-mail preferences apply only while this is on. E-mails to customers, such as account activation links, are always sent',
      valueType: AttributeValueType.BOOLEAN, value: 'true', trueLabel: 'Enabled', falseLabel: 'Disabled', displayOrder: 15,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.NOTIFICATIONS_IN_APP_ENABLED, label: 'In-App Notifications',
      description: 'Reserved for in-application notifications, which are not available yet; this switch has no effect until they are',
      valueType: AttributeValueType.BOOLEAN, value: 'true', trueLabel: 'Enabled', falseLabel: 'Disabled', displayOrder: 16,
    },
    {
      scope: AttributeScope.SYSTEM, key: ATTRIBUTE_KEY.BRAND_PRIMARY_COLOR, label: 'Primary Brand Colour',
      description: 'The primary colour of buttons, links, switches, checkboxes, selected tabs and focus rings across the Admin Console and the business application, written as #RRGGBB; hover, pressed and light / dark shades are derived from it',
      valueType: AttributeValueType.TEXT, value: SYSTEM_SETTING_DEFAULTS.brandColor, displayOrder: 17,
    },

    {
      ...portalGroup, scope: AttributeScope.MODULE, key: 'CUSTOMER_PORTAL_ACCESS',
      label: 'Customer Portal Access', valueType: AttributeValueType.BOOLEAN, value: 'true',
      trueLabel: 'Enabled', falseLabel: 'Disabled', displayOrder: 1,
    },
    {
      ...portalGroup, scope: AttributeScope.MODULE, key: 'SELF_SERVICE_PAYMENT',
      label: 'Self-Service Payment', valueType: AttributeValueType.BOOLEAN, value: 'true',
      trueLabel: 'Enabled', falseLabel: 'Disabled', displayOrder: 2,
    },
    {
      ...portalGroup, scope: AttributeScope.MODULE, key: 'DISPUTE_AUTO_ACK_HOURS',
      label: 'Dispute Auto-Acknowledgement Hours', valueType: AttributeValueType.NUMBER, value: '24',
      unit: 'hours', displayOrder: 3,
    },
    {
      ...portalGroup, scope: AttributeScope.MODULE, key: 'UAE_PASS_AUTHENTICATION',
      label: 'UAE PASS Authentication', valueType: AttributeValueType.BOOLEAN, value: 'true',
      trueLabel: 'Required', falseLabel: 'Optional', displayOrder: 4,
    },

    {
      ...userManagementGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REPORTING_MANAGER_MANDATORY,
      label: 'Reporting Manager Mandatory', valueType: AttributeValueType.BOOLEAN, value: 'false',
      description: 'Whether a Reporting Manager must be selected when creating a user',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 1,
    },

    {
      ...roleManagementGroup, scope: AttributeScope.MODULE, key: 'PERMISSION_TREE_CASCADE_ENABLED',
      label: 'Permission Tree Cascade', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether checking a module/sub-module in the permission tree auto-selects everything beneath it',
      trueLabel: 'Cascade to Children', falseLabel: 'Explicit Selection Only', displayOrder: 1,
    },

    {
      ...billingCycleGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REQUIRE_CHANGE_REASON_ON_EDIT,
      label: 'Require Change Reason on Edit', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether a reason is mandatory when saving changes to an existing billing cycle',
      trueLabel: 'Required', falseLabel: 'Optional', displayOrder: 1,
    },
    {
      ...billingCycleGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.BILLING_CYCLE_DEFAULT_BILL_GENERATION_DAYS,
      label: 'Default Bill Generation Days', valueType: AttributeValueType.NUMBER, value: '3',
      description: 'Days after reading end pre-filled on the create-cycle form for when a bill is generated internally',
      unit: 'days', displayOrder: 2,
    },
    {
      ...billingCycleGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.BILLING_CYCLE_DEFAULT_BILL_ISSUE_DAYS,
      label: 'Default Bill Issue Days', valueType: AttributeValueType.NUMBER, value: '7',
      description: 'Days after reading end pre-filled on the create-cycle form for when a bill is issued to the customer',
      unit: 'days', displayOrder: 3,
    },
    {
      ...billingCycleGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.BILLING_CYCLE_DEFAULT_BILL_DUE_DAYS,
      label: 'Default Payment Due Days', valueType: AttributeValueType.NUMBER, value: '14',
      description: 'Days after bill issue pre-filled on the create-cycle form for when payment is due',
      unit: 'days', displayOrder: 4,
    },

    {
      ...tariffGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.TARIFF_DEFAULT_VAT_RATE,
      label: 'Default VAT Rate', valueType: AttributeValueType.NUMBER, value: '5',
      description: 'VAT percentage pre-filled on a new tariff when none is specified',
      unit: '%', displayOrder: 1,
    },
    {
      ...tariffGroup, scope: AttributeScope.MODULE, key: 'TARIFF_APPROVAL_SLA_HOURS',
      label: 'Finance Approval SLA', valueType: AttributeValueType.NUMBER, value: '48',
      description: 'Target turnaround time shown to submitters for how long Finance review should take',
      unit: 'hours', displayOrder: 2,
    },
    {
      ...tariffGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.TARIFF_REACTIVATION_CONFLICT_CHECK,
      label: 'Conflict Check on Reactivation', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether reactivating an inactive tariff re-checks for scope/date conflicts with other tariffs',
      trueLabel: 'Required', falseLabel: 'Skipped', displayOrder: 3,
    },
    {
      ...tariffGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.TARIFF_ACTIVE_LOCKED_FIELDS,
      label: 'Fields Locked for Active Tariffs', valueType: AttributeValueType.TEXT,
      value: 'propertyType,rateType,flatRate,tiers,applicability,propertyIds,unitIds,billingServiceFee,vat,effectiveFrom',
      description: 'Defines which fields are locked when editing an active tariff. After invoicing, a new tariff version is required.',
      displayOrder: 4,
    },

    {
      ...meterExportGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS,
      label: 'Master Meter Export Column Configuration', valueType: AttributeValueType.TEXT,
      description: 'Configure the columns and headers of the Master Meter Excel export. Locked columns cannot be disabled.',
      value: JSON.stringify([
        { internalField: 'masterMeterId', displayLabel: 'Master Meter ID', mandatory: true, locked: true, enabled: true },
        { internalField: 'serialNumber', displayLabel: 'Serial Number', mandatory: true, locked: true, enabled: true },
        { internalField: 'dtuId', displayLabel: 'DTU ID', mandatory: true, locked: true, enabled: true },
        { internalField: 'community', displayLabel: 'Community Code', mandatory: true, locked: true, enabled: true },
        { internalField: 'property', displayLabel: 'Property Code', mandatory: true, locked: true, enabled: true },
        { internalField: 'mBusAddress', displayLabel: 'M-Bus Address', mandatory: true, locked: true, enabled: true },
        { internalField: 'status', displayLabel: 'Status', mandatory: true, locked: true, enabled: true },
        { internalField: 'meterMake', displayLabel: 'Meter Make', mandatory: false, locked: false, enabled: true },
        { internalField: 'meterModel', displayLabel: 'Meter Model', mandatory: false, locked: false, enabled: true },
        { internalField: 'installationDate', displayLabel: 'Installation Date', mandatory: false, locked: false, enabled: true },
      ]),
      displayOrder: 1,
    },
    {
      ...meterExportGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.SUB_METER_IMPORT_COLUMNS,
      label: 'Sub-Meter Export Column Configuration', valueType: AttributeValueType.TEXT,
      description: 'Configure the columns and headers of the Sub-Meter Excel export. Locked columns cannot be disabled.',
      value: JSON.stringify([
        { internalField: 'subMeterId', displayLabel: 'Sub-Meter ID', mandatory: true, locked: true, enabled: true },
        { internalField: 'serialNumber', displayLabel: 'Serial Number', mandatory: true, locked: true, enabled: true },
        { internalField: 'masterMeterId', displayLabel: 'Master Meter ID', mandatory: true, locked: true, enabled: true },
        { internalField: 'community', displayLabel: 'Community Code', mandatory: true, locked: true, enabled: true },
        { internalField: 'property', displayLabel: 'Property Code', mandatory: true, locked: true, enabled: true },
        { internalField: 'unitNumber', displayLabel: 'Unit Number', mandatory: true, locked: true, enabled: true },
        { internalField: 'mBusAddress', displayLabel: 'M-Bus Address', mandatory: true, locked: true, enabled: true },
        { internalField: 'status', displayLabel: 'Status', mandatory: true, locked: true, enabled: true },
        { internalField: 'floor', displayLabel: 'Floor', mandatory: false, locked: false, enabled: true },
        { internalField: 'meterMake', displayLabel: 'Meter Make', mandatory: false, locked: false, enabled: true },
        { internalField: 'meterModel', displayLabel: 'Meter Model', mandatory: false, locked: false, enabled: true },
        { internalField: 'installationDate', displayLabel: 'Installation Date', mandatory: false, locked: false, enabled: true },
        { internalField: 'customerAccountNumber', displayLabel: 'Customer Account Number', mandatory: false, locked: false, enabled: true },
      ]),
      displayOrder: 2,
    },

    {
      ...registrationDepositGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.SECURITY_DEPOSIT_MANDATORY_OWNER,
      label: 'Security Deposit Mandatory — Owner', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether the Security Deposit is included in the demand raised for an Owner registration',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 1,
    },
    {
      ...registrationDepositGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.SECURITY_DEPOSIT_MANDATORY_TENANT,
      label: 'Security Deposit Mandatory — Tenant', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether the Security Deposit is included in the demand raised for a Tenant registration',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 2,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_STUCK_READINGS,
      label: 'Stuck Meter Threshold', valueType: AttributeValueType.NUMBER, value: '3',
      description: 'How many identical readings in a row, from a meter that used to consume, mark it as stuck (2 to 30)',
      unit: 'readings', displayOrder: 1,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_SPIKE_MULTIPLIER,
      label: 'Consumption Spike Multiplier', valueType: AttributeValueType.NUMBER, value: '3',
      description: 'A day\'s consumption above this many times the meter\'s recent daily average is flagged as an abnormal spike (1.5 to 20)',
      unit: 'times', displayOrder: 2,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_SPIKE_MIN_HISTORY_DAYS,
      label: 'Spike Check Minimum History', valueType: AttributeValueType.NUMBER, value: '7',
      description: 'A meter needs at least this many days of accepted readings before a spike can be called (3 to 60)',
      unit: 'days', displayOrder: 3,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_MAX_DAILY_MULTIPLE,
      label: 'Excessive Consumption Multiple', valueType: AttributeValueType.NUMBER, value: '5',
      description: 'A day\'s consumption above this many times the largest day the meter has had recently is flagged as excessive (0 switches the check off, up to 100)',
      unit: 'times', displayOrder: 4,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_HARD_MAX_DAILY_KWH,
      label: 'Daily Consumption Limit', valueType: AttributeValueType.NUMBER, value: '0',
      description: 'A day\'s consumption above this many kWh is flagged as excessive whatever the meter\'s history says (0 = no limit)',
      unit: 'kWh', displayOrder: 5,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_AUTO_APPROVE_MAX_RISK,
      label: 'Automatic Approval Risk Limit', valueType: AttributeValueType.NUMBER, value: '0',
      description: 'A reading whose findings are all non-blocking is approved automatically when its risk score is at or below this. 0 = only a reading with no finding is approved automatically (0 to 60)',
      unit: 'points', displayOrder: 6,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_HIGH_RISK_MIN_SCORE,
      label: 'High Risk Threshold', valueType: AttributeValueType.NUMBER, value: '70',
      description: 'From this risk score a reading is high risk: only a reviewer who also holds the senior approval permission may approve it, with a note (40 to 95)',
      unit: 'points', displayOrder: 7,
    },
    {
      ...readingChecksGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.READING_CRITICAL_RISK_MIN_SCORE,
      label: 'Critical Risk Threshold', valueType: AttributeValueType.NUMBER, value: '90',
      description: 'From this risk score a reading is critical (senior review too). Must be higher than the high risk threshold, or both fall back to their defaults (50 to 100)',
      unit: 'points', displayOrder: 8,
    },

    {
      ...registrationDepositGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.ACTIVATION_FEE_MANDATORY,
      label: 'Activation Fee Mandatory', valueType: AttributeValueType.BOOLEAN, value: 'false',
      description: 'Whether the Activation Fee is included in the raised registration demand by default',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 3,
    },

    {
      ...registrationDocumentCaptureGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.OCR_DATA_ENTRY_ENABLED,
      label: 'OCR-Based Data Entry', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Yes = documents are extracted via OCR on upload. No = the applicant enters document fields manually and no extraction runs',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 1,
    },

    {
      ...registrationWizardAssistanceGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_FAQ_ENABLED,
      label: 'Show Help & FAQ Panel', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'No = the wizard\'s Help & FAQ rail renders on no step at all — not expanded, not as a collapsed strip',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 1,
      // Explicit Customer-facing override, seeded to match today's real (pre-audience-split)
      // behavior exactly — this is the ONE attribute with a genuine Staff/User vs Customer business
      // need (see the registration-flow audit); every other attribute's seed row omits
      // customerValue entirely, leaving it NULL (falls back to the global `value`, unchanged).
      customerValue: 'true',
    },
    {
      ...registrationWizardAssistanceGroup, scope: AttributeScope.MODULE, key: 'REGISTRATION_CHAT_ENABLED',
      label: 'Show Chat Assistant', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'No = the registration chat assistant renders nothing — no launcher, no panel',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 2,
    },

    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_NAME_MANDATORY,
      label: 'Applicant Name Mandatory', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether First/Last Name (Individual) or Contact Person Name (Corporate) must be filled in on the Account step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 1,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_EMAIL_MANDATORY,
      label: 'Email Mandatory', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Email must be filled in before the registration request can be submitted for approval',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 2,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_MOBILE_MANDATORY,
      label: 'Mobile Mandatory', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Mobile must be filled in before the registration request can be submitted for approval',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 3,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_EMERGENCY_CONTACT_MANDATORY,
      label: 'Emergency Contact Mandatory (once started)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Emergency Contact Name/Phone become required once the applicant has filled in any one emergency contact field',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 4,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_PRINCIPAL_MANDATORY,
      label: 'Principal Details Mandatory (Authorized Representative)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Principal Name/Email/Phone are required when the applicant is an Authorized Representative marked as the primary recipient',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 5,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_TRADE_LICENSE_NUMBER_MANDATORY,
      label: 'Trade License Number Mandatory (Corporate)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Trade License Number must be filled in on the Corporate Details step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 6,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_MANAGER_NAME_MANDATORY,
      label: 'Manager Name Mandatory (Corporate)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Manager Name must be filled in on the Corporate Details step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 7,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_TAXABLE_ENTITY_NAME_MANDATORY,
      label: 'Taxable Entity Name Mandatory (Corporate)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Taxable Entity Name must be filled in on the Corporate Details step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 8,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_TRN_MANDATORY,
      label: 'TRN Mandatory (Corporate)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether TRN must be filled in on the Corporate Details step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 9,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_EFFECTIVE_REGISTRATION_DATE_MANDATORY,
      label: 'Effective Registration Date Mandatory (Corporate)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Effective Registration Date must be filled in on the Corporate Details step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 10,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_ISSUING_AUTHORITY_MANDATORY,
      label: 'Issuing Authority Mandatory (Corporate)', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether Issuing Authority must be filled in on the Corporate Details step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 11,
    },
    {
      ...registrationFieldRequirementsGroup, scope: AttributeScope.MODULE, key: ATTRIBUTE_KEY.REGISTRATION_PAYMENT_METHOD_MANDATORY,
      label: 'Payment Method Mandatory', valueType: AttributeValueType.BOOLEAN, value: 'true',
      description: 'Whether at least one payment method (with exactly one marked default) must be added on the Payment step',
      trueLabel: 'Mandatory', falseLabel: 'Optional', displayOrder: 12,
    },

    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'BILLING_DISPUTE_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Billing Dispute Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 1,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'METER_READING_ISSUE_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Meter Reading Issue Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'true',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 2,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'TECHNICAL_ISSUE_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Technical Issue Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 3,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'CONTRACT_QUERY_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Contract Query Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 4,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'MOVE_OUT_REQUEST_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Move-Out Request Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 5,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'DISCONNECTION_REQUEST_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Disconnection Request Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 6,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'RECONNECTION_REQUEST_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Reconnection Request Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 7,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'GENERAL_INQUIRY_REQUIRES_TEAM_ASSIGNMENT',
      label: 'General Inquiry Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 8,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'MOVE_IN_INTIMATION_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Move-In Intimation Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 9,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'OWNERSHIP_TENANCY_CHANGE_REQUEST_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Ownership/Tenancy Change Request Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 10,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'FINAL_BILL_REQUEST_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Final Bill Request Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 11,
    },
    {
      ...ticketAssignmentGroup, scope: AttributeScope.MODULE, key: 'VACANCY_DECLARATION_REQUIRES_TEAM_ASSIGNMENT',
      label: 'Vacancy Declaration Requires Team Assignment', valueType: AttributeValueType.BOOLEAN, value: 'false',
      trueLabel: 'Yes', falseLabel: 'No', displayOrder: 12,
    },

    {
      ...ticketRoutingGroup, scope: AttributeScope.MODULE, key: 'BILLING_DISPUTE_DEPARTMENT',
      label: 'Billing Dispute Department', valueType: AttributeValueType.TEXT, value: 'Billing',
      displayOrder: 1,
    },
    {
      ...ticketRoutingGroup, scope: AttributeScope.MODULE, key: 'METER_READING_ISSUE_DEPARTMENT',
      label: 'Meter Reading Issue Department', valueType: AttributeValueType.TEXT, value: 'Field Operations',
      displayOrder: 2,
    },
    {
      ...ticketRoutingGroup, scope: AttributeScope.MODULE, key: 'TECHNICAL_ISSUE_DEPARTMENT',
      label: 'Technical Issue Department', valueType: AttributeValueType.TEXT, value: 'Field Operations',
      displayOrder: 3,
    },
    {
      ...ticketRoutingGroup, scope: AttributeScope.MODULE, key: 'CONTRACT_QUERY_DEPARTMENT',
      label: 'Contract Query Department', valueType: AttributeValueType.TEXT, value: 'Contract Management',
      displayOrder: 4,
    },
    {
      ...ticketRoutingGroup, scope: AttributeScope.MODULE, key: 'GENERAL_INQUIRY_DEPARTMENT',
      label: 'General Inquiry Department', valueType: AttributeValueType.TEXT, value: 'CS',
      displayOrder: 5,
    },
  ];
}

const RETIRED_ATTRIBUTE_KEYS = [
  // Automatic meter assignment / commissioning during a provider's meter sync was REMOVED (2026-11-30): a synchronization imports meter inventory only and never assigns, installs or commissions a meter.
  // These three switches therefore have nothing to switch. They are retired explicitly — the boot step below deletes them wherever they exist — instead of being left behind as settings that look as if
  // they still did something (or, if one were ever read again, that a missing row could silently turn on).
  'METER_AUTO_ASSIGN_ENABLED',
  'METER_AUTO_COMMISSION_ENABLED',
  'METER_AUTO_ASSIGN_NATURAL_KEYS',
  'DEFAULT_CYCLE_STATUS_ACTIVE',
  'METER_BULK_IMPORT_APPROVAL_THRESHOLD',
  // Superseded by independent SECURITY_DEPOSIT_MANDATORY_OWNER/_TENANT — the old single global flag
  // couldn't express "required for Tenants but not Owners" (or vice versa); OWNER_LEASEOUT_DEPOSIT_
  // ENABLED was only ever a narrower owner-specific override of that same global flag, now folded
  // into the Owner key directly.
  'SECURITY_DEPOSIT_MANDATORY',
  'OWNER_LEASEOUT_DEPOSIT_ENABLED',
];

@Injectable()
export class AttributeService {
  private readonly logger = new Logger(AttributeService.name);

  constructor(
    @InjectRepository(Attribute)
    private readonly attributes: Repository<Attribute>,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly rolePermissions: RolePermissionsService,
    private readonly redis: RedisService,
  ) {}

  async findAll(query: AttributeQueryDto) {
    const { scope, module, groupKey, key, search } = query;

    const qb = this.attributes
      .createQueryBuilder('a')
      .orderBy('a.displayOrder', SORT_ORDER.ASC)
      .addOrderBy('a.label', SORT_ORDER.ASC);

    if (scope) qb.andWhere('a.scope = :scope', { scope });
    if (module) qb.andWhere('a.module = :module', { module });
    if (groupKey) qb.andWhere('a.group_key = :groupKey', { groupKey });
    if (key) qb.andWhere('a.key = :key', { key });
    applySearch(qb, ['a.label', 'a.key', 'a.description'], search);

    if (scope === AttributeScope.MODULE) {
      const items = await qb.getMany();
      return { items, pagination: { page: 1, limit: items.length || 1, total: items.length, totalPages: 1 } };
    }

    return paginate(qb, query);
  }

  async findOne(id: number): Promise<Attribute> {
    const attribute = await this.attributes.findOne({ where: { id } });
    if (!attribute) throw new NotFoundException(ERROR_MESSAGES.ATTRIBUTE_NOT_FOUND);
    return attribute;
  }

  /** The attributes with these keys (any scope), in one query — for a caller that needs several values and their ids. */
  findByKeys(keys: string[]): Promise<Attribute[]> {
    return this.attributes.find({ where: { key: In(keys) } });
  }

  /** Cache-aside read for a single attribute's value — the hottest Attribute read path in the
   *  codebase (isMandatory/getJsonValueByKey/getCustomerValueByKey all call this).
   *
   *  Flow: Redis GET attribute:{key} -> HIT: return it, never touch the DB. MISS: read the DB,
   *  and if a value was found, Redis SET it with a TTL (ATTRIBUTE_CACHE_TTL_SECONDS, config-driven)
   *  before returning it. A genuinely-missing attribute (no row, or a row with a null value) is
   *  NEVER cached — every such call re-checks the DB, so a newly-added attribute is picked up
   *  immediately with no cache warm-up step required. This keeps the cache correct-by-construction
   *  without needing a negative-cache/tombstone concept, which would be more machinery than a
   *  single boolean/string config value needs.
   *
   *  Redis itself is fail-open throughout (see RedisService's own doc comment) — if Redis is down,
   *  every call here is simply always a MISS, and the DB (the source of truth) still answers every
   *  request. This method never throws because of Redis; only a real DB error would propagate. */
  async getValueByKey(key: string): Promise<string | null> {
    const cacheKey = attributeCacheKey(key);

    const cached = await this.redis.get(cacheKey);
    if (cached !== null) return cached;

    const attribute = await this.attributes.findOne({ where: { key } });
    const value = attribute?.value ?? null;

    if (value !== null) {
      const ttlSeconds = this.config.get<number>('ATTRIBUTE_CACHE_TTL_SECONDS', 600);
      await this.redis.set(cacheKey, value, ttlSeconds);
    }

    return value;
  }

  /** The Customer-facing counterpart to getValueByKey — falls back to the same global `value` when
   *  no Customer-specific override is configured (customerValue is NULL), so an attribute with no
   *  override behaves identically for Customer and Staff/User. Only call this from a customer-safe
   *  composition path (e.g. CustomerPortalService.getMyRegistrationConfig) — Staff/User reads must
   *  keep using getValueByKey, never this. */
  async getCustomerValueByKey(key: string): Promise<string | null> {
    const attribute = await this.attributes.findOne({ where: { key } });
    if (!attribute) return null;
    return attribute.customerValue ?? attribute.value;
  }

  async getJsonValueByKey<T = unknown>(key: string): Promise<T[]> {
    const raw = await this.getValueByKey(key);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }

  async isMandatory(key: string): Promise<boolean> {
    return (await this.getValueByKey(key)) === 'true';
  }

  /** `actorRoleNames`/`actorRoleIds` are the actor's LIVE role set (principal.roleNames/roleIds,
   *  resolved per request by JwtStrategy — never role claims from the JWT); omitted or empty means
   *  the actor holds nothing, so every check below fails closed. `viaSettings` is true only on the Settings > System
   *  Settings write path (SettingsService) — the one place the SETTINGS_MANAGED_ATTRIBUTE_KEYS are edited; the generic
   *  Attributes route never sets it, so those keys cannot be changed there. */
  async update(
    id: number,
    dto: UpdateAttributeDto,
    actorId?: number,
    actorRoleNames?: string[],
    actorRoleIds?: number[],
    viaSettings = false,
  ): Promise<Attribute> {
    const attribute = await this.attributes.findOne({ where: { id } });
    if (!attribute) throw new NotFoundException(ERROR_MESSAGES.ATTRIBUTE_NOT_FOUND);

    // SYSTEM-scope attributes are the installation's own platform parameters (Global Settings): only its platform administrators — the super administrator (SUPER_ADMIN) and the SYSTEM_ADMIN — may change them.
    if (attribute.scope === AttributeScope.SYSTEM && !actorRoleNames?.some(isSystemProtectedRoleName)) {
      throw new ForbiddenException('Only an administrator can edit General Attributes');
    }

    if (!viaSettings && SETTINGS_MANAGED_ATTRIBUTE_KEYS.has(attribute.key)) {
      throw new ConflictException(`"${attribute.label}" is managed in Settings > System Settings and cannot be changed here`);
    }

    // Authorization moved here from the controller's @Permission decorator because it now varies
    // per attribute key: every attribute requires EDIT_ATTRIBUTE, EXCEPT OCR_DATA_ENTRY_ENABLED,
    // which anyone with Registration Request create/edit access may also flip — it's surfaced as a
    // toggle inside the registration wizard itself (System Admin -> Attributes remains the other
    // place to change it). Permission-code checks throughout (any of the actor's roles may supply
    // the code), never a role-name check beyond the SYSTEM-scope gate above, so this generalizes to
    // whatever role is actually granted these action codes.
    const extraAllowedActionCodesByKey: Record<string, string[]> = {
      OCR_DATA_ENTRY_ENABLED: [ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST],
    };
    const roleIds = actorRoleIds ?? [];
    const hasEditAttribute = roleIds.length > 0 && (await this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.EDIT_ATTRIBUTE, actorId));
    if (!hasEditAttribute) {
      const extraActionCodes = extraAllowedActionCodesByKey[attribute.key] ?? [];
      const hasExtra =
        roleIds.length > 0 &&
        (await Promise.all(extraActionCodes.map((code) => this.rolePermissions.rolesHaveAction(roleIds, code, actorId)))).some(
          Boolean,
        );
      if (!hasExtra) {
        throw new ForbiddenException(`You do not have permission to edit "${attribute.label}"`);
      }
    }

    const { changeReason, ...fields } = dto;

    if (!attribute.editable && fields.value !== undefined && fields.value !== attribute.value) {
      throw new ConflictException(`"${attribute.label}" is not editable`);
    }

    if (fields.value !== undefined && !isValueValidForType(fields.value, attribute.valueType)) {
      throw new BadRequestException(attributeValueErrorMessage(attribute.valueType));
    }

    // customerValue: same type validation as value, but `null` is always valid — it means "clear
    // the override, fall back to the global value" (see Attribute.customerValue's own doc comment).
    if (
      fields.customerValue !== undefined &&
      fields.customerValue !== null &&
      !isValueValidForType(fields.customerValue, attribute.valueType)
    ) {
      throw new BadRequestException(attributeValueErrorMessage(attribute.valueType));
    }

    const bounds = ATTRIBUTE_BOUNDS[attribute.key];
    if (bounds && fields.value !== undefined) {
      const numeric = Number(fields.value);
      if (numeric < bounds.min || numeric > bounds.max) {
        throw new BadRequestException(
          `"${attribute.label}" must be between ${bounds.min} and ${bounds.max}${attribute.unit ? ` ${attribute.unit}` : ''}`,
        );
      }
    }

    if (fields.value !== undefined) {
      const settingError = validateSystemSettingValue(attribute.key, fields.value);
      if (settingError) throw new BadRequestException(settingError);
    }

    if (attribute.key === ATTRIBUTE_KEY.TARIFF_ACTIVE_LOCKED_FIELDS && fields.value !== undefined) {
      assertValidLockableTariffFields(fields.value);
    }

    if (CYCLE_SENSITIVE_KEYS.has(attribute.key) && fields.value !== undefined && !changeReason?.trim()) {
      throw new ConflictException('A reason for change is required for this parameter');
    }

    const oldValue = { value: attribute.value, customerValue: attribute.customerValue, editable: attribute.editable };
    Object.assign(attribute, fields);

    let saved: Attribute;
    try {
      saved = await this.attributes.save(attribute);
    } catch (error) {
      // `key` is immutable via UpdateAttributeDto today, so this cannot currently fire through this
      // endpoint — kept defensive (same translate-don't-leak-raw-SQL convention as
      // EmailTemplateService.create) in case `key` ever becomes editable here, and so a stray write
      // that does collide on the unique key (attributes.key — see
      // 1796200000000-AddAttributeKeyUniqueConstraint) surfaces as a clear 409, not a raw 500.
      if (isDuplicateKeyError(error)) throw new ConflictException(ERROR_MESSAGES.ATTRIBUTE_KEY_ALREADY_EXISTS);
      throw error;
    }

    // Cache-aside invalidation — only THIS attribute's own key, never a broader/pattern delete (see
    // RedisService.del's own doc comment). The next getValueByKey(attribute.key) call is guaranteed
    // a MISS and re-reads the just-saved DB row, so a stale cached value can never outlive a
    // successful write for longer than it takes the next read to happen.
    await this.redis.del(attributeCacheKey(attribute.key));

    await this.audit.record({
      moduleName: AUDIT_MODULE.ATTRIBUTES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      newValue: { ...fields, changeReason },
      performedBy: actorId,
    });

    return saved;
  }

  /** First-time seed: inserts every seeded attribute whose key is not there yet and leaves existing rows (and any value
   *  an admin has configured) untouched. The existence check is the primary guard against duplicates (and includes
   *  soft-deleted rows so a removed attribute is not silently re-created); the unique index on `key` (see
   *  1796200000000-AddAttributeKeyUniqueConstraint) is the belt-and-suspenders backstop for the race between that
   *  check and the insert below, when two instances seed at the same moment. */
  async seedValues(manager: EntityManager): Promise<void> {
    const sessionTimeoutMinutes = this.config.get<number>(ENV_KEY.SESSION_TIMEOUT_MINUTES, 30);

    for (const row of buildAttributeSeed(sessionTimeoutMinutes)) {
      const existing = await manager.findOne(Attribute, { where: { key: row.key }, withDeleted: true });
      if (existing) continue;

      const entity = manager.create(Attribute, {
        module: null,
        groupKey: null,
        groupLabel: null,
        groupDescription: null,
        description: null,
        trueLabel: null,
        falseLabel: null,
        unit: null,
        editable: true,
        isSystemDefined: true,
        customerValue: null,
        ...row,
      });
      try {
        await manager.save(Attribute, entity);
      } catch (error) {
        // Another instance of this API seeding at the same moment (`key` is unique — see
        // 1796200000000-AddAttributeKeyUniqueConstraint) already inserted this one between the
        // existence check above and this save: nothing to do, and the rest of the seed rows must
        // still be processed. Same race-tolerance convention as EmailTemplateService.ensureDefaults.
        if (!isDuplicateKeyError(error)) throw error;
      }
    }
  }

  async ensureCriticalDefaults(): Promise<void> {
    await this.attributes.delete({ key: In(RETIRED_ATTRIBUTE_KEYS) });

    const sessionTimeoutMinutes = this.config.get<number>(ENV_KEY.SESSION_TIMEOUT_MINUTES, 30);
    const seedRows = buildAttributeSeed(sessionTimeoutMinutes);

    // Every seed-defined key is critical to backfill onto an existing database — derived directly
    // from seedRows (never a hand-maintained duplicate list) so a newly added attribute can never
    // again silently ship without ever reaching an existing installation. This is exactly the bug
    // a hand-typed criticalKeys array had: CUSTOMER_PORTAL_ACCESS/SELF_SERVICE_PAYMENT/
    // DISPUTE_AUTO_ACK_HOURS/UAE_PASS_AUTHENTICATION and 6 SYSTEM-scope keys were defined in
    // buildAttributeSeed() from day one but never listed here, so they never backfilled onto any
    // database that existed before this file did.
    const criticalKeys = seedRows.map((r) => r.key);

    for (const key of criticalKeys) {
      const exists = await this.attributes.findOne({ where: { key } });
      if (exists) continue;

      const seedRow = seedRows.find((r) => r.key === key);
      if (!seedRow) continue;

      const entity = this.attributes.create({
        module: null,
        groupKey: null,
        groupLabel: null,
        groupDescription: null,
        description: null,
        trueLabel: null,
        falseLabel: null,
        unit: null,
        editable: true,
        isSystemDefined: true,
        ...seedRow,
      });
      try {
        await this.attributes.save(entity);
      } catch (error) {
        // Same concurrent-instance race as seedValues above: another instance already backfilled
        // this key between the existence check and this save.
        if (!isDuplicateKeyError(error)) throw error;
      }
    }

    await this.refreshRelabeledColumnConfigs(seedRows);
    await this.backfillCustomerValueDefaults(seedRows);
  }

  /** One-time backfill for an existing installation's already-present row: `ensureCriticalDefaults`
   *  above only creates MISSING rows (`if (exists) continue`), so REGISTRATION_FAQ_ENABLED's real,
   *  already-inserted row would otherwise never receive its seeded customerValue — leaving it NULL
   *  (global fallback) even though the seed intends an explicit 'true' override matching today's
   *  actual behavior (see buildAttributeSeed's own REGISTRATION_FAQ_ENABLED row). Only ever sets a
   *  customerValue that's currently NULL — never overwrites an Admin's own configured override — so
   *  this is safe to run on every boot without undoing any change an Admin has already made. */
  private async backfillCustomerValueDefaults(seedRows: AttributeSeedRow[]): Promise<void> {
    for (const row of seedRows) {
      if (row.customerValue === undefined || row.customerValue === null) continue;
      await this.attributes
        .createQueryBuilder()
        .update()
        .set({ customerValue: row.customerValue })
        .where('`key` = :key AND customer_value IS NULL', { key: row.key })
        .execute();
    }
  }

  /** Phase 6 fix ("import column labels overwritten on every API startup"): this used to force EVERY column's
   *  `displayLabel` back to the hardcoded seed value on every single boot, with no way to tell "this is still the
   *  stale seed default" apart from "an admin deliberately renamed this column" — so any admin customization of
   *  an import column's label was silently reverted at the next restart.
   *
   *  Fix: each column now also carries `seededDisplayLabel` — the label this column was last known to have been
   *  AUTO-set to (by a previous run of this exact method, or by the original seed/backfill insert). A column is
   *  "admin-customized" iff its CURRENT `displayLabel` no longer matches that last-known-seeded value — nothing
   *  else can change `displayLabel`, so a mismatch can only mean someone edited it since. Customized columns are
   *  never touched (their `seededDisplayLabel` is still refreshed, purely as bookkeeping, so a later seed change
   *  is tracked even though it isn't applied). A column that has no `seededDisplayLabel` yet (every row that
   *  existed before this fix shipped) is treated as "last seeded = its current displayLabel" — safe because the
   *  OLD buggy behavior already forced displayLabel to equal the current seed on every prior boot, so at the
   *  moment this fix first runs, nothing has actually been customized yet; tracking simply begins from here. */
  private async refreshRelabeledColumnConfigs(seedRows: AttributeSeedRow[]): Promise<void> {
    const columnConfigKeys = [ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS, ATTRIBUTE_KEY.SUB_METER_IMPORT_COLUMNS];

    for (const key of columnConfigKeys) {
      const seedRow = seedRows.find((r) => r.key === key);
      const existing = await this.attributes.findOne({ where: { key } });
      if (!seedRow || !existing) continue;

      let seedColumns: { internalField: string; displayLabel: string }[];
      let currentColumns: { internalField: string; displayLabel: string; seededDisplayLabel?: string; [k: string]: unknown }[];
      try {
        seedColumns = JSON.parse(seedRow.value);
        currentColumns = JSON.parse(existing.value);
      } catch {
        continue;
      }

      const seedLabelByField = new Map(seedColumns.map((c) => [c.internalField, c.displayLabel]));
      let changed = false;
      const relabeled = currentColumns.map((col) => {
        const newLabel = seedLabelByField.get(col.internalField);
        if (!newLabel) return col;

        const lastSeeded = col.seededDisplayLabel ?? col.displayLabel;
        const adminCustomized = col.displayLabel !== lastSeeded;

        if (adminCustomized) {
          // Preserve the admin's own label; only keep our record of "what the seed currently says" current.
          if (col.seededDisplayLabel === newLabel) return col;
          changed = true;
          return { ...col, seededDisplayLabel: newLabel };
        }

        if (newLabel === col.displayLabel && col.seededDisplayLabel === newLabel) return col;
        changed = true;
        return { ...col, displayLabel: newLabel, seededDisplayLabel: newLabel };
      });

      if (changed) {
        await this.attributes.update({ key }, { value: JSON.stringify(relabeled) });
      }
    }

    const meterGroupSeedRow = seedRows.find((r) => r.key === columnConfigKeys[0]);
    if (meterGroupSeedRow?.groupKey && meterGroupSeedRow.groupDescription) {
      await this.attributes.update(
        { groupKey: meterGroupSeedRow.groupKey },
        { groupDescription: meterGroupSeedRow.groupDescription },
      );
    }
  }
}
