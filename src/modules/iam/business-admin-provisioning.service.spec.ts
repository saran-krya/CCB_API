import { ROLES } from '../../common/constants/global';
import { Action } from '../actions/entities/action.entity';
import { LovValue } from '../lov/entities/lov-value.entity';
import { Role } from '../role/entities/role.entity';
import { UserRole } from '../user-role/entities/user-role.entity';
import { ADMINISTRATION_ACTION_CODES } from './administration-permissions';
import {
  BUSINESS_ADMIN_POLICY_DESCRIPTION,
  BUSINESS_ADMIN_POLICY_NAME,
  BUSINESS_ADMIN_ROLE_DESCRIPTION,
  BusinessAdminProvisioningService,
  businessAdminGrantableCodes,
} from './business-admin-provisioning.service';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { Resource } from './entities/resource.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { RESOURCES } from './resource-catalog';

// The texts are written to fixed-width columns (found by running the provisioning on a real MySQL: "Data too long for column 'role_description'").
describe('provisioned texts fit their columns', () => {
  it('the role description fits roles.role_description (255) and the policy description fits policies.description (500)', () => {
    expect(BUSINESS_ADMIN_ROLE_DESCRIPTION.length).toBeLessThanOrEqual(255);
    expect(BUSINESS_ADMIN_POLICY_DESCRIPTION.length).toBeLessThanOrEqual(500);
    expect(BUSINESS_ADMIN_POLICY_NAME.length).toBeLessThanOrEqual(150);
  });
});

// ── the pure rule: which codes the business administrator holds ────────────────────────────────────────────────────────────────────────────────────
describe('businessAdminGrantableCodes', () => {
  const everyCatalogueCode = new Set(RESOURCES.flatMap((resource) => resource.actionCodes));
  const grantable = businessAdminGrantableCodes(everyCatalogueCode);
  const granted = new Set([...grantable.values()].flat());

  it('is every active code of the catalogue except the platform permissions', () => {
    const expected = [...everyCatalogueCode].filter((code) => !ADMINISTRATION_ACTION_CODES.has(code)).sort();
    expect([...granted].sort()).toEqual(expected);
    for (const code of ADMINISTRATION_ACTION_CODES) expect(granted.has(code)).toBe(false);
  });

  it('covers the business areas the role is responsible for — read from the catalogue, never from a list kept elsewhere', () => {
    for (const code of [
      'VIEW_USER', 'CREATE_USER', 'EDIT_USER', 'RESET_USER_PASSWORD', // business users
      'VIEW_ROLE', 'CREATE_ROLE', 'EDIT_ROLE', 'DELETE_ROLE', // business roles
      'VIEW_POLICY', 'CREATE_POLICY', 'EDIT_POLICY', 'DELETE_POLICY', // role permissions
      'TARIFF_VIEW', 'TARIFF_APPROVE', 'BILL_RUN_VIEW', 'BILL_RUN_APPROVE', 'METER_VIEW', 'VIEW_CUSTOMER', // operations and approvals
      'SFTP_MONITOR_VIEW', // the business watches what the sources deliver (Meter Reading Operations)
      'READING_SOURCE_VIEW', 'READING_SOURCE_MANAGE', 'READING_SOURCE_TRIGGER', // the business registers and runs its reading sources (never their connection)
      'READING_SOURCE_RAW_VIEW', 'READING_SOURCE_METER_IMPORT', 'READING_SOURCE_METER_RESOLVE', // ...reads the raw payloads and owns the provider meter master import / resolution
      'INTEGRATION_SOURCE_VIEW', 'INTEGRATION_SOURCE_MANAGE', 'INTEGRATION_SOURCE_SYNC', // the business registers, maps, schedules and syncs its integrations (EPMS / PMS / ERP / CRM — never their connection)
      'EMAIL_TEMPLATE_VIEW', 'EMAIL_TEMPLATE_MANAGE', 'EMAIL_EVENT_VIEW', 'EMAIL_EVENT_ASSIGN', // the business e-mail (customer, billing, workflow, operations)
      'BUSINESS_AUDIT_VIEW', // the Business Activity Audit
    ]) {
      expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
    }
  });

  it('never includes the platform permissions: the system permission catalogue, the reading sources\' CONNECTION (address, credentials, tests) and the platform e-mail stay SUPER_ADMIN\'s', () => {
    for (const code of ['VIEW_RESOURCE', 'READING_SOURCE_CONNECTION_MANAGE', 'READING_SOURCE_TEST', 'EMAIL_PLATFORM_MANAGE', 'PLATFORM_INTEGRATION_MANAGE']) {
      expect({ [code]: granted.has(code) }).toEqual({ [code]: false });
    }
  });

  it('leaves out a code that is not active, and a resource with nothing left to grant', () => {
    const onlyViewUser = businessAdminGrantableCodes(new Set(['VIEW_USER']));
    expect([...onlyViewUser.entries()]).toEqual([['USER', ['VIEW_USER']]]);
    expect(businessAdminGrantableCodes(new Set(['VIEW_RESOURCE'])).size).toBe(0);
  });
});

// ── the service, against an in-memory stand-in for the database ───────────────────────────────────────────────────────────────────────────────────
type Row = Record<string, any> & { id: number };

function build(options: { roles?: Row[]; rolePolicies?: Row[]; policies?: Row[]; holders?: number } = {}) {
  let nextId = 100;
  const tables = new Map<unknown, Row[]>([
    [Role, options.roles ?? []],
    [Policy, options.policies ?? []],
    [PolicyStatement, []],
    [RolePolicy, options.rolePolicies ?? []],
    [Resource, RESOURCES.map((resource, index) => ({ id: index + 1, code: resource.code }))],
    [Action, RESOURCES.flatMap((resource) => resource.actionCodes).map((code, index) => ({ id: index + 1, code, isActive: true }))],
    [LovValue, [{ id: 3, category: 'USER_CATEGORY', code: 'internal' }]],
    [UserRole, Array.from({ length: options.holders ?? 0 }, (_, index) => ({ id: index + 1, userId: index + 1, roleId: 7 }))],
  ]);
  // role names compare case-insensitively, like the database's collation does — which is exactly why the service matches the exact name itself
  const same = (key: string, actual: unknown, wanted: unknown) =>
    key === 'roleName' && typeof actual === 'string' && typeof wanted === 'string' ? actual.toLowerCase() === wanted.toLowerCase() : actual === wanted;
  const matches = (row: Row, where: Record<string, unknown> = {}) => Object.entries(where).every(([key, value]) => same(key, row[key], value));
  const live = (row: Row, withDeleted?: boolean) => withDeleted || !row.deletedAt;
  const repo = (entity: unknown) => {
    const rows = tables.get(entity)!;
    return {
      find: async (o: any = {}) => {
        const found = rows.filter((row) => matches(row, o.where) && live(row, o.withDeleted));
        if (entity === RolePolicy && o.relations?.policy) return found.map((row) => ({ ...row, policy: tables.get(Policy)!.find((p) => p.id === row.policyId) }));
        return found;
      },
      findOne: async (o: any = {}) => rows.find((row) => matches(row, o.where) && live(row, o.withDeleted)) ?? null,
      findOneByOrFail: async (where: any) => rows.find((row) => matches(row, where))!,
      count: async (o: any = {}) => rows.filter((row) => matches(row, o.where)).length,
      create: (data: any) => ({ ...data }),
      save: async (data: any) => {
        if (data.id) {
          Object.assign(rows.find((row) => row.id === data.id)!, data);
          return data;
        }
        const saved = { ...data, id: nextId++ };
        rows.push(saved);
        return saved;
      },
      delete: async (where: any) => {
        for (const row of rows.filter((candidate) => matches(candidate, where))) rows.splice(rows.indexOf(row), 1);
      },
      restore: async (id: number) => {
        delete rows.find((row) => row.id === id)!.deletedAt;
      },
    };
  };
  const manager = { getRepository: (entity: unknown) => repo(entity) };
  const dataSource = { manager, transaction: async (work: (m: unknown) => unknown) => work(manager) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new BusinessAdminProvisioningService(dataSource as never, audit as never);
  return { service, tables, audit, manager };
}

const policyRows = (tables: Map<unknown, Row[]>) => tables.get(Policy)!;
const statementRows = (tables: Map<unknown, Row[]>) => tables.get(PolicyStatement)!;
const grantedCodes = (tables: Map<unknown, Row[]>) => statementRows(tables).flatMap((statement) => statement.actions as string[]);

describe('BusinessAdminProvisioningService', () => {
  it('creates the predefined role with its system policy, attached and complete — no permission is chosen by hand', async () => {
    const { service, tables, audit } = build();

    const result = await service.ensureBusinessAdminRole({ actorId: 5 });

    expect(result.state).toBe('created');
    expect(result.role.roleName).toBe(ROLES.BUSINESS_ADMIN);
    expect(result.role.userCategoryId).toBe(3);
    expect(policyRows(tables)).toHaveLength(1);
    expect(policyRows(tables)[0]).toMatchObject({ name: BUSINESS_ADMIN_POLICY_NAME, isSystem: true });
    expect(tables.get(RolePolicy)).toEqual([expect.objectContaining({ roleId: result.role.id, policyId: policyRows(tables)[0].id })]);
    // every business code, no platform code
    expect(grantedCodes(tables).sort()).toEqual([...businessAdminGrantableCodes(new Set(RESOURCES.flatMap((r) => r.actionCodes))).values()].flat().sort());
    for (const code of ADMINISTRATION_ACTION_CODES) expect(grantedCodes(tables)).not.toContain(code);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entityId: result.role.id, performedBy: 5, action: 'PROVISION_BUSINESS_ADMIN_ROLE' }), expect.anything());
  });

  it('is IDEMPOTENT: running it again creates no second role, policy, statement or attachment and writes no audit entry', async () => {
    const { service, tables, audit } = build();
    await service.ensureBusinessAdminRole();
    const before = JSON.stringify([tables.get(Role), policyRows(tables), statementRows(tables), tables.get(RolePolicy)]);
    audit.record.mockClear();

    const again = await service.ensureBusinessAdminRole();
    const third = await service.ensureBusinessAdminRole();

    expect([again.state, third.state]).toEqual(['synced', 'synced']);
    expect([again.changed, third.changed]).toEqual([false, false]);
    expect(JSON.stringify([tables.get(Role), policyRows(tables), statementRows(tables), tables.get(RolePolicy)])).toBe(before);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('repairs a drifted system policy: a missing code is added, a platform code or stale statement is removed', async () => {
    const { service, tables } = build();
    await service.ensureBusinessAdminRole();
    const userStatement = statementRows(tables).find((statement) => (statement.actions as string[]).includes('VIEW_USER'))!;
    userStatement.actions = ['VIEW_USER'];
    statementRows(tables).push({ id: 900, policyId: policyRows(tables)[0].id, resourceId: 9999, effect: 'Allow', actions: ['VIEW_RESOURCE'] });

    const result = await service.ensureBusinessAdminRole();

    expect(result.changed).toBe(true);
    expect(grantedCodes(tables)).toContain('CREATE_USER');
    expect(grantedCodes(tables)).not.toContain('VIEW_RESOURCE');
  });

  it('never silently widens a pre-existing role of that name: it is reported as needing adoption and left exactly as it is', async () => {
    const { service, tables, audit } = build({ roles: [{ id: 7, roleName: 'BUSINESS_ADMIN' }], holders: 2 });

    const result = await service.ensureBusinessAdminRole();

    expect(result).toMatchObject({ state: 'needs-adoption', holderCount: 2, changed: false, policy: null });
    expect(policyRows(tables)).toHaveLength(0);
    expect(tables.get(RolePolicy)).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('adopts that role only when asked to (the setup, after the super administrator confirms)', async () => {
    const { service, tables } = build({ roles: [{ id: 7, roleName: 'BUSINESS_ADMIN' }], holders: 2 });

    const result = await service.ensureBusinessAdminRole({ adoptExisting: true, actorId: 1 });

    expect(result.state).toBe('adopted');
    expect(result.role.id).toBe(7);
    expect(tables.get(Role)).toHaveLength(1);
    expect(tables.get(RolePolicy)).toEqual([expect.objectContaining({ roleId: 7 })]);
  });

  it('refuses to create a second role next to a look-alike that holds the unique name slot', async () => {
    const { service } = build({ roles: [{ id: 7, roleName: 'Business_Admin' }] });

    await expect(service.ensureBusinessAdminRole()).rejects.toThrow(/look-alike/);
  });

  it('brings a deleted predefined role back instead of failing on the unique name', async () => {
    const { service, tables } = build({ roles: [{ id: 7, roleName: 'BUSINESS_ADMIN', deletedAt: new Date() }] });

    const result = await service.ensureBusinessAdminRole();

    expect(result.state).toBe('created');
    expect(tables.get(Role)).toHaveLength(1);
    expect(tables.get(Role)![0].deletedAt).toBeUndefined();
  });

  it('status() reports whether the role exists, whether it is system-managed and how many accounts hold it', async () => {
    const fresh = build();
    expect(await fresh.service.status()).toEqual({ exists: false, systemManaged: false, holderCount: 0, roleId: null });

    const { service } = build({ holders: 1 });
    await service.ensureBusinessAdminRole();
    expect(await service.status()).toMatchObject({ exists: true, systemManaged: true });
  });
});
