import * as fs from 'fs';
import * as path from 'path';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { getMetadataArgsStorage } from 'typeorm';
import { MAX_SEARCH_TERM_LENGTH } from './utils/search-text.util';

import { AuditLogQueryDto, AUDIT_LOG_SORT_COLUMNS } from '../audit/dto/audit-log-query.dto';
import { TaskRunLogQueryDto } from '../task-run-log/dto/task-run-log-query.dto';
import { RoleQueryDto, ROLE_LIST_SORT_COLUMNS } from './dto/role-paginatoin.dto';
import { RolePickerQueryDto, ROLE_PICKER_SORT_COLUMNS } from '../modules/role/dto/role-picker-query.dto';
import { PolicyListQueryDto, POLICY_LIST_SORT_COLUMNS } from '../modules/iam/dto/policy-list-query.dto';
import { PolicyAttachedRolesQueryDto, POLICY_ATTACHED_ROLE_SORT_COLUMNS } from '../modules/iam/dto/policy-attached-roles-query.dto';
import { RolePoliciesQueryDto, ROLE_POLICY_SORT_COLUMNS } from '../modules/iam/dto/role-policies-query.dto';
import { UserPermissionsQueryDto, USER_PERMISSION_SORT_COLUMNS } from '../modules/iam/dto/user-permissions-query.dto';
import {
  PolicyPermissionsQueryDto,
  PolicyPermissionActionsQueryDto,
  POLICY_PERMISSION_SORT_COLUMNS,
  POLICY_PERMISSION_ACTION_SORT_COLUMNS,
} from '../modules/iam/dto/policy-permissions-query.dto';
import { UserQueryDto, USER_SORT_COLUMNS } from '../modules/user/dto/user-query.dto';
import { CommunityQueryDto, COMMUNITY_SORT_COLUMNS } from '../modules/community/dto/create-community.dto';
import { PropertyQueryDto, PROPERTY_SORT_COLUMNS } from '../modules/property/dto/create-property.dto';
import { UnitQueryDto, UNIT_SORT_COLUMNS } from '../modules/unit/dto/create-unit.dto';
import { CustomerQueryDto, CUSTOMER_SORT_COLUMNS } from '../modules/customer/dto/create-customer.dto';
import { RegistrationRequestQueryDto, REGISTRATION_REQUEST_SORT_COLUMNS } from '../modules/registration-request/dto/registration-request.dto';
import { BillQueryDto, MyInvoicesQueryDto, BILL_SORT_COLUMNS } from '../modules/billing-management/dto/billing-management.dto';
import { BillingCycleQueryDto, BILLING_CYCLE_SORT_COLUMNS } from '../modules/billing-cycle/dto/billing-cycle.dto';
import { TariffQueryDto, TARIFF_SORT_COLUMNS } from '../modules/tariff/dto/tariff.dto';
import { SftpFileQueryDto, SFTP_FILE_SORT_COLUMNS } from '../modules/sftp/dto/sftp-file-query.dto';
import { BillRunQueryDto, MyBillRunRequestQueryDto, BILL_RUN_SORT_COLUMNS } from '../modules/bill-run/dto/bill-run.dto';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto, SYNC_EXECUTION_SORT_COLUMNS, SYNC_RECORD_RESULT_SORT_COLUMNS } from '../modules/integration/dto/sync-query.dto';
import {
  DailyMeterReadingQueryDto,
  DAILY_READING_SORT_FIELDS,
  ImportHistoryQueryDto,
  IMPORT_HISTORY_SORT_FIELDS,
  MASTER_METER_SORT_COLUMNS,
  METER_COMMUNITY_OVERVIEW_SORT_COLUMNS,
  METER_PROPERTY_OVERVIEW_SORT_COLUMNS,
  METER_UNIT_OVERVIEW_SORT_COLUMNS,
  MeterCommunitiesOverviewQueryDto,
  MeterPropertiesOverviewQueryDto,
  MeterQueryDto,
  MeterUnitsOverviewQueryDto,
  SubMeterQueryDto,
  SUB_METER_SORT_COLUMNS,
  DAILY_READING_SQL_SORT_COLUMNS,
} from '../modules/meter/dto/meter.dto';
import { MeterAssignmentQueryDto, ASSIGNMENT_SORT_COLUMNS } from '../modules/meter/dto/meter-assignment.dto';
import { UnitReadinessQueryDto, UNIT_READINESS_SORT_COLUMNS } from '../modules/billing-readiness/dto/unit-readiness.dto';

import { Community } from '../modules/community/entities/community.entity';
import { Property } from '../modules/property/entities/property.entity';
import { Unit } from '../modules/unit/entities/unit.entity';
import { Customer } from '../modules/customer/entities/customer.entity';
import { RegistrationRequest } from '../modules/registration-request/entities/registration-request.entity';
import { Bill } from '../modules/billing-management/entities/bill.entity';
import { BillingCycleVersion } from '../modules/billing-cycle/entities/billing-cycle-version.entity';
import { BillingCycleMaster } from '../modules/billing-cycle/entities/billing-cycle-master.entity';
import { TariffVersion } from '../modules/tariff/entities/tariff-version.entity';
import { TariffMaster } from '../modules/tariff/entities/tariff-master.entity';
import { SftpIngestionLog } from '../modules/sftp/entities/sftp-ingestion-log.entity';
import { MeterReading } from '../modules/sftp/entities/meter-reading.entity';
import { BillRun } from '../modules/bill-run/entities/bill-run.entity';
import { SyncExecution } from '../modules/integration/entities/sync-execution.entity';
import { SyncRecordResult } from '../modules/integration/entities/sync-record-result.entity';
import { MasterMeter } from '../modules/meter/entities/master-meter.entity';
import { SubMeter } from '../modules/meter/entities/sub-meter.entity';
import { MeterAssignment } from '../modules/meter/entities/meter-assignment.entity';
import { User } from '../modules/user/entities/user.entity';

type Constructor = new () => object;
/** An entity class, whatever its constructor takes. */
type EntityClass = abstract new (...args: never[]) => unknown;

/** Every list a client can sort: its query DTO and the sort fields that list accepts. */
const LISTS: Array<{ name: string; dto: Constructor; fields: readonly string[]; searchable?: boolean }> = [
  { name: 'communities', dto: CommunityQueryDto, fields: Object.keys(COMMUNITY_SORT_COLUMNS) },
  { name: 'properties', dto: PropertyQueryDto, fields: Object.keys(PROPERTY_SORT_COLUMNS) },
  { name: 'units', dto: UnitQueryDto, fields: Object.keys(UNIT_SORT_COLUMNS) },
  { name: 'customers', dto: CustomerQueryDto, fields: Object.keys(CUSTOMER_SORT_COLUMNS) },
  { name: 'registration requests', dto: RegistrationRequestQueryDto, fields: Object.keys(REGISTRATION_REQUEST_SORT_COLUMNS) },
  { name: 'bills', dto: BillQueryDto, fields: Object.keys(BILL_SORT_COLUMNS) },
  { name: 'customer portal invoices', dto: MyInvoicesQueryDto, fields: Object.keys(BILL_SORT_COLUMNS) },
  { name: 'billing cycles', dto: BillingCycleQueryDto, fields: Object.keys(BILLING_CYCLE_SORT_COLUMNS) },
  { name: 'tariffs', dto: TariffQueryDto, fields: Object.keys(TARIFF_SORT_COLUMNS) },
  { name: 'sftp files', dto: SftpFileQueryDto, fields: Object.keys(SFTP_FILE_SORT_COLUMNS) },
  { name: 'bill run requests', dto: BillRunQueryDto, fields: Object.keys(BILL_RUN_SORT_COLUMNS) },
  { name: 'my bill run requests', dto: MyBillRunRequestQueryDto, fields: Object.keys(BILL_RUN_SORT_COLUMNS) },
  { name: 'sync executions', dto: ListSyncExecutionsQueryDto, fields: Object.keys(SYNC_EXECUTION_SORT_COLUMNS) },
  { name: 'sync record results', dto: ListSyncRecordResultsQueryDto, fields: Object.keys(SYNC_RECORD_RESULT_SORT_COLUMNS) },
  { name: 'master meters', dto: MeterQueryDto, fields: Object.keys(MASTER_METER_SORT_COLUMNS) },
  { name: 'sub meters', dto: SubMeterQueryDto, fields: Object.keys(SUB_METER_SORT_COLUMNS) },
  { name: 'meter communities overview', dto: MeterCommunitiesOverviewQueryDto, fields: Object.keys(METER_COMMUNITY_OVERVIEW_SORT_COLUMNS) },
  { name: 'meter properties overview', dto: MeterPropertiesOverviewQueryDto, fields: Object.keys(METER_PROPERTY_OVERVIEW_SORT_COLUMNS) },
  { name: 'meter units overview', dto: MeterUnitsOverviewQueryDto, fields: Object.keys(METER_UNIT_OVERVIEW_SORT_COLUMNS) },
  { name: 'daily readings', dto: DailyMeterReadingQueryDto, fields: DAILY_READING_SORT_FIELDS },
  { name: 'meter assignments', dto: MeterAssignmentQueryDto, fields: ASSIGNMENT_SORT_COLUMNS },
  { name: 'unit readiness', dto: UnitReadinessQueryDto, fields: UNIT_READINESS_SORT_COLUMNS },
  { name: 'users', dto: UserQueryDto, fields: Object.keys(USER_SORT_COLUMNS) },
  { name: 'roles', dto: RoleQueryDto, fields: ROLE_LIST_SORT_COLUMNS },
  { name: 'role picker', dto: RolePickerQueryDto, fields: ROLE_PICKER_SORT_COLUMNS },
  { name: 'policies', dto: PolicyListQueryDto, fields: POLICY_LIST_SORT_COLUMNS },
  { name: 'policy roles', dto: PolicyAttachedRolesQueryDto, fields: POLICY_ATTACHED_ROLE_SORT_COLUMNS },
  { name: 'role policies', dto: RolePoliciesQueryDto, fields: ROLE_POLICY_SORT_COLUMNS },
  { name: 'user permissions', dto: UserPermissionsQueryDto, fields: USER_PERMISSION_SORT_COLUMNS },
  { name: 'policy permissions (resources)', dto: PolicyPermissionsQueryDto, fields: POLICY_PERMISSION_SORT_COLUMNS },
  { name: 'policy permissions (actions of a resource)', dto: PolicyPermissionActionsQueryDto, fields: POLICY_PERMISSION_ACTION_SORT_COLUMNS },
  { name: 'audit logs', dto: AuditLogQueryDto, fields: AUDIT_LOG_SORT_COLUMNS },
  { name: 'import history', dto: ImportHistoryQueryDto, fields: IMPORT_HISTORY_SORT_FIELDS, searchable: false },
];

/** Lists whose `search` is a free-text search box (everything above except the ones that have none). */
const SEARCHABLE = LISTS.filter((list) => list.searchable !== false);

async function check(dto: Constructor, plain: Record<string, unknown>) {
  const instance = plainToInstance(dto, plain, { enableImplicitConversion: true }) as Record<string, unknown>;
  const errors = await validate(instance, { whitelist: true, forbidNonWhitelisted: true });
  return { instance, errors, fields: errors.map((error) => error.property) };
}

const INJECTIONS = [
  'name; DROP TABLE users',
  'name, (SELECT SLEEP(5))',
  '(SELECT password_hash FROM users LIMIT 1)',
  "name' OR '1'='1",
  'c.passwordHash',
  'name DESC',
  '`name`',
  '1',
  'constructor',
  '__proto__',
  'x'.repeat(200),
];

describe('Sorting — every list accepts only its own sort fields', () => {
  describe.each(LISTS)('$name', ({ dto, fields }) => {
    it('accepts each field the list really sorts by', async () => {
      for (const field of fields) {
        const { errors } = await check(dto, { sortBy: field });
        expect({ field, errors: errors.map((e) => e.property) }).toEqual({ field, errors: [] });
      }
    });

    it.each(INJECTIONS)('rejects the sort field %j with a validation error on sortBy', async (sortBy) => {
      const { fields: failed } = await check(dto, { sortBy });
      expect(failed).toContain('sortBy');
    });

    it('rejects an invalid sort direction', async () => {
      for (const sortOrder of ['DESC; DROP TABLE x', 'sideways', '1', 'ASC, name']) {
        expect({ sortOrder, failed: (await check(dto, { sortOrder })).fields }).toEqual({ sortOrder, failed: expect.arrayContaining(['sortOrder']) });
      }
    });

    it('takes a lower-case direction as the upper-case one', async () => {
      const { instance, errors } = await check(dto, { sortOrder: 'asc' });
      expect(errors).toEqual([]);
      expect((instance as { sortOrder?: string }).sortOrder).toBe('ASC');
    });

    it('treats a blank sortBy as no sort chosen', async () => {
      const { instance, errors } = await check(dto, { sortBy: '' });
      expect(errors).toEqual([]);
      expect((instance as { sortBy?: string }).sortBy).toBeUndefined();
    });
  });
});

describe('Search — every list takes `search` the same way', () => {
  describe.each(SEARCHABLE)('$name', ({ dto }) => {
    it('trims and single-spaces it', async () => {
      const { instance, errors } = await check(dto, { search: '  Marina   Community ' });
      expect(errors).toEqual([]);
      expect((instance as { search?: string }).search).toBe('Marina Community');
    });

    it('treats an empty or blank search as no search at all', async () => {
      for (const search of ['', '   ', '\t']) {
        const { instance, errors } = await check(dto, { search });
        expect(errors).toEqual([]);
        expect((instance as { search?: string }).search).toBeUndefined();
      }
    });

    it(`rejects a search longer than ${MAX_SEARCH_TERM_LENGTH} characters, and accepts exactly that many`, async () => {
      expect((await check(dto, { search: 'x'.repeat(MAX_SEARCH_TERM_LENGTH + 1) })).fields).toContain('search');
      expect((await check(dto, { search: 'x'.repeat(MAX_SEARCH_TERM_LENGTH) })).errors).toEqual([]);
    });

    it('rejects a repeated parameter (?search=a&search=b) instead of silently joining it', async () => {
      expect((await check(dto, { search: ['a', 'b'] })).fields).toContain('search');
    });

    it('keeps % and _ as typed (the query escapes them, the DTO never rewrites them)', async () => {
      const { instance } = await check(dto, { search: '50%_off' });
      expect((instance as { search?: string }).search).toBe('50%_off');
    });

    it('no longer knows the old dotted name', async () => {
      const { fields } = await check(dto, { 'search.query': 'x' });
      expect(fields).toContain('search.query');
    });
  });

  it('the customer-portal invoice list is validated (it used to be typed Omit<…> and skipped) and refuses a client-chosen customerId', async () => {
    expect((await check(MyInvoicesQueryDto, { customerId: 5 })).fields).toContain('customerId');
    expect((await check(MyInvoicesQueryDto, { limit: 1_000_000 })).fields).toContain('limit');
    expect((await check(MyInvoicesQueryDto, { sortBy: 'passwordHash' })).fields).toContain('sortBy');
    expect((await check(MyInvoicesQueryDto, { sortBy: 'totalDue', sortOrder: 'DESC', limit: 10 })).errors).toEqual([]);
  });

  it('other lists keep their one task-specific search too (audit, background jobs)', async () => {
    for (const dto of [AuditLogQueryDto, TaskRunLogQueryDto]) {
      expect((await check(dto, { search: '  job  name ' })).instance).toMatchObject({ search: 'job name' });
    }
  });
});

describe('Sort allowlists only name columns that exist on their entity', () => {
  /** Property and column names an entity has, walking up to its base classes (createdAt and friends live on a base entity). */
  function columnsOf(entity: EntityClass): Set<string> {
    const names = new Set<string>();
    const storage = getMetadataArgsStorage();
    for (let target: EntityClass | null = entity; target && target !== Function.prototype; target = Object.getPrototypeOf(target) as EntityClass | null) {
      for (const column of storage.columns.filter((c) => c.target === target)) {
        names.add(column.propertyName);
        const dbName = (column.options as { name?: string }).name;
        if (dbName) names.add(dbName);
      }
    }
    return names;
  }

  const MAPS: Array<{ name: string; columns: Record<string, string>; aliases: Record<string, EntityClass> }> = [
    { name: 'communities', columns: COMMUNITY_SORT_COLUMNS, aliases: { c: Community } },
    { name: 'properties', columns: PROPERTY_SORT_COLUMNS, aliases: { p: Property } },
    { name: 'units', columns: UNIT_SORT_COLUMNS, aliases: { u: Unit } },
    { name: 'customers', columns: CUSTOMER_SORT_COLUMNS, aliases: { c: Customer } },
    { name: 'registration requests', columns: REGISTRATION_REQUEST_SORT_COLUMNS, aliases: { r: RegistrationRequest } },
    { name: 'bills', columns: BILL_SORT_COLUMNS, aliases: { b: Bill, property: Property, unit: Unit, billRun: BillRun } },
    { name: 'billing cycles', columns: BILLING_CYCLE_SORT_COLUMNS, aliases: { bc: BillingCycleVersion, master: BillingCycleMaster, community: Community, property: Property, submittedBy: User, approvedBy: User } },
    { name: 'tariffs', columns: TARIFF_SORT_COLUMNS, aliases: { version: TariffVersion, master: TariffMaster, submittedBy: User, approvedBy: User } },
    { name: 'sftp files', columns: SFTP_FILE_SORT_COLUMNS, aliases: { log: SftpIngestionLog, community: Community, property: Property } },
    { name: 'bill runs', columns: BILL_RUN_SORT_COLUMNS, aliases: { br: BillRun } },
    { name: 'sync executions', columns: SYNC_EXECUTION_SORT_COLUMNS, aliases: { e: SyncExecution } },
    { name: 'sync record results', columns: SYNC_RECORD_RESULT_SORT_COLUMNS, aliases: { r: SyncRecordResult } },
    { name: 'master meters', columns: MASTER_METER_SORT_COLUMNS, aliases: { m: MasterMeter, property: Property, community: Community } },
    { name: 'sub meters', columns: SUB_METER_SORT_COLUMNS, aliases: { s: SubMeter, masterMeter: MasterMeter, property: Property, community: Community, unit: Unit } },
    { name: 'meter communities overview', columns: METER_COMMUNITY_OVERVIEW_SORT_COLUMNS, aliases: { c: Community } },
    { name: 'meter properties overview', columns: METER_PROPERTY_OVERVIEW_SORT_COLUMNS, aliases: { p: Property } },
    { name: 'meter units overview', columns: METER_UNIT_OVERVIEW_SORT_COLUMNS, aliases: { u: Unit } },
    { name: 'daily readings', columns: DAILY_READING_SQL_SORT_COLUMNS, aliases: { r: MeterReading, propertyUnit: Unit } },
    { name: 'meter assignments', columns: Object.fromEntries(ASSIGNMENT_SORT_COLUMNS.map((c) => [c, `a.${c}`])), aliases: { a: MeterAssignment } },
  ];

  it.each(MAPS)('$name: every aliased column is a real column of its entity', ({ columns, aliases }) => {
    const missing: string[] = [];
    for (const [field, expression] of Object.entries(columns)) {
      const match = /^(\w+)\.(\w+)$/.exec(expression);
      if (!match) continue; // a selected alias such as `assigned_user_count`: nothing to look up
      const [, alias, property] = match;
      const entity = aliases[alias];
      if (!entity) {
        missing.push(`${field}: alias "${alias}" is not declared in this check`);
      } else if (!columnsOf(entity).has(property)) {
        missing.push(`${field}: ${expression} — ${entity.name} has no column "${property}"`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('Source guard — nothing in the API can put client text into ORDER BY or a LIKE pattern', () => {
  const SRC = path.resolve(__dirname, '..');

  function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'migrations' ? [] : sourceFiles(full);
      return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
    });
  }

  const files = sourceFiles(SRC).map((file) => ({ file: path.relative(SRC, file).replace(/\\/g, '/'), text: fs.readFileSync(file, 'utf8') }));

  it('no orderBy/addOrderBy is built from a template string with an interpolation', () => {
    const offenders = files.flatMap(({ file, text }) =>
      [...text.matchAll(/[oO]rderBy\(\s*`[^`]*\$\{/g)].map((m) => `${file}: ${m[0]}`),
    );
    expect(offenders).toEqual([]);
  });

  it('no LIKE pattern is assembled by hand (every pattern comes from likeContainsPattern)', () => {
    const offenders = files
      .filter(({ file }) => file !== 'common/utils/search-text.util.ts')
      .flatMap(({ file, text }) => [...text.matchAll(/`%\$\{[^`]*\}%`/g)].map((m) => `${file}: ${m[0]}`));
    expect(offenders).toEqual([]);
  });

  it('the dotted search parameters are gone from the API', () => {
    const offenders = files.filter(({ text }) => /search\.query|search\.createdAt/.test(text)).map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

});
