import { ROLES } from '../../common/constants/global';
import { Action } from '../actions/entities/action.entity';
import { LovValue } from '../lov/entities/lov-value.entity';
import { Role } from '../role/entities/role.entity';
import { UserRole } from '../user-role/entities/user-role.entity';
import { ADMINISTRATION_ACTION_CODES, isSystemScopeRolePermittedActionCode } from './administration-permissions';
import { BUSINESS_ADMIN_POLICY_NAME } from './business-admin-provisioning.service';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { Resource } from './entities/resource.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { RESOURCES } from './resource-catalog';
import {
  SYSTEM_ADMIN_POLICY_DESCRIPTION,
  SYSTEM_ADMIN_POLICY_NAME,
  SYSTEM_ADMIN_ROLE_DESCRIPTION,
  SystemAdminProvisioningService,
  systemAdminGrantableCodes,
} from './system-admin-provisioning.service';

// The texts are written to fixed-width columns (the Business Administrator's were found by running the provisioning on a real MySQL: "Data too long for column 'role_description'").
describe('provisioned texts fit their columns', () => {
  it('the role description fits roles.role_description (255) and the policy description fits policies.description (500)', () => {
    expect(SYSTEM_ADMIN_ROLE_DESCRIPTION.length).toBeLessThanOrEqual(255);
    expect(SYSTEM_ADMIN_POLICY_DESCRIPTION.length).toBeLessThanOrEqual(500);
    expect(SYSTEM_ADMIN_POLICY_NAME.length).toBeLessThanOrEqual(150);
  });
});

// ── the pure rule: which codes the system administrator holds ──────────────────────────────────────────────────────────────────────────────────────
describe('systemAdminGrantableCodes', () => {
  const everyCatalogueCode = new Set(RESOURCES.flatMap((resource) => resource.actionCodes));
  const grantable = systemAdminGrantableCodes(everyCatalogueCode);
  const granted = new Set([...grantable.values()].flat());

  it('is every active code of the catalogue that is a platform or a common permission — and nothing else', () => {
    const expected = [...everyCatalogueCode].filter((code) => isSystemScopeRolePermittedActionCode(code)).sort();
    expect([...granted].sort()).toEqual(expected);
  });

  it('covers what System Administration is responsible for: the platform administrators, the shared Roles / Policies codes, the platform audit and the platform e-mail', () => {
    for (const code of ['PLATFORM_ADMIN_VIEW', 'PLATFORM_ADMIN_CREATE', 'PLATFORM_ADMIN_EDIT', 'PLATFORM_AUDIT_VIEW', 'VIEW_ROLE', 'EDIT_ROLE', 'VIEW_POLICY', 'EDIT_POLICY']) {
      expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
    }
  });

  it('never includes a business permission — whatever the catalogue holds, the system administrator has no business access', () => {
    const businessOnly = [...everyCatalogueCode].filter((code) => !isSystemScopeRolePermittedActionCode(code));
    expect(businessOnly.length).toBeGreaterThan(50);
    for (const code of businessOnly) expect({ [code]: granted.has(code) }).toEqual({ [code]: false });
    for (const code of ['VIEW_USER', 'CREATE_USER', 'TARIFF_VIEW', 'BILL_RUN_APPROVE', 'METER_VIEW', 'VIEW_CUSTOMER', 'BUSINESS_AUDIT_VIEW']) {
      expect({ [code]: granted.has(code) }).toEqual({ [code]: false });
    }
  });

  it('every platform-only code of the catalogue (ADMINISTRATION_ACTION_CODES) is in it — the nav-only VIEW_RESOURCE has no resource, so it is never a policy statement', () => {
    const platformOnly = [...ADMINISTRATION_ACTION_CODES].filter((code) => everyCatalogueCode.has(code));
    expect(platformOnly.length).toBeGreaterThan(10);
    for (const code of platformOnly) expect({ [code]: granted.has(code) }).toEqual({ [code]: true });
  });

  it('leaves out a code that is not active, and a resource with nothing left to grant', () => {
    const onlyViewRole = systemAdminGrantableCodes(new Set(['VIEW_ROLE']));
    expect([...onlyViewRole.entries()]).toEqual([['ROLE', ['VIEW_ROLE']]]);
    expect(systemAdminGrantableCodes(new Set(['VIEW_USER'])).size).toBe(0);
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
  const dataSource = { manager, transaction: jest.fn(async (work: (m: unknown) => unknown) => work(manager)) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const rbacScope = { ensureProtectedScopes: jest.fn().mockResolvedValue(undefined) };
  const service = new SystemAdminProvisioningService(dataSource as never, audit as never, rbacScope as never);
  return { service, tables, audit, manager, dataSource, rbacScope };
}

const policyRows = (tables: Map<unknown, Row[]>) => tables.get(Policy)!;
const statementRows = (tables: Map<unknown, Row[]>) => tables.get(PolicyStatement)!;
const grantedCodes = (tables: Map<unknown, Row[]>) => statementRows(tables).flatMap((statement) => statement.actions as string[]);
const snapshot = (tables: Map<unknown, Row[]>) => JSON.stringify([tables.get(Role), policyRows(tables), statementRows(tables), tables.get(RolePolicy)]);

describe('SystemAdminProvisioningService', () => {
  it('creates the predefined role with its protected system policy, attached and complete — no permission is chosen by hand', async () => {
    const { service, tables, audit } = build();

    const result = await service.ensureSystemAdminRole({ actorId: 5 });

    expect(result.state).toBe('created');
    expect(result.role.roleName).toBe(ROLES.SYSTEM_ADMIN);
    expect(result.role.userCategoryId).toBe(3);
    // the chain the setup relies on: role -> (role_policies) -> ONE system-managed policy -> its statements
    expect(policyRows(tables)).toHaveLength(1);
    expect(policyRows(tables)[0]).toMatchObject({ name: SYSTEM_ADMIN_POLICY_NAME, isSystem: true });
    expect(tables.get(RolePolicy)).toEqual([expect.objectContaining({ roleId: result.role.id, policyId: policyRows(tables)[0].id })]);
    expect(grantedCodes(tables).sort()).toEqual([...systemAdminGrantableCodes(new Set(RESOURCES.flatMap((r) => r.actionCodes))).values()].flat().sort());
    expect(result.grantedCodeCount).toBeGreaterThan(0);
    // platform and common codes only — never a business one
    for (const code of grantedCodes(tables)) expect({ [code]: isSystemScopeRolePermittedActionCode(code) }).toEqual({ [code]: true });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entityId: result.role.id, performedBy: 5, action: 'PROVISION_SYSTEM_ADMIN_ROLE' }), expect.anything());
  });

  it('is IDEMPOTENT: running it again creates no second role, policy, statement or attachment and writes no audit entry', async () => {
    const { service, tables, audit } = build();
    await service.ensureSystemAdminRole();
    const before = snapshot(tables);
    audit.record.mockClear();

    const again = await service.ensureSystemAdminRole();
    const third = await service.ensureSystemAdminRole();

    expect([again.state, third.state]).toEqual(['synced', 'synced']);
    expect([again.changed, third.changed]).toEqual([false, false]);
    expect(snapshot(tables)).toBe(before);
    expect(tables.get(Role)).toHaveLength(1);
    expect(policyRows(tables)).toHaveLength(1);
    expect(tables.get(RolePolicy)).toHaveLength(1);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('reuses what is there: an existing, complete role and policy are found, not created again', async () => {
    const { service, tables } = build({
      roles: [{ id: 7, roleName: 'SYSTEM_ADMIN' }],
      policies: [{ id: 8, name: SYSTEM_ADMIN_POLICY_NAME, description: SYSTEM_ADMIN_POLICY_DESCRIPTION, isSystem: true }],
      rolePolicies: [{ id: 9, roleId: 7, policyId: 8 }],
    });

    const result = await service.ensureSystemAdminRole();

    expect(result.state).toBe('synced');
    expect(result.role.id).toBe(7);
    expect(result.policy?.id).toBe(8);
    expect(tables.get(Role)).toHaveLength(1);
    expect(policyRows(tables)).toHaveLength(1);
    expect(tables.get(RolePolicy)).toHaveLength(1);
    // only the statements were filled in (the role and the policy were already there)
    expect(statementRows(tables).length).toBeGreaterThan(0);
  });

  it('leaves the Business Administrator\'s role, policy and attachment exactly as they are — no duplicate, no cross-attachment', async () => {
    const { service, tables } = build({
      roles: [{ id: 20, roleName: 'BUSINESS_ADMIN' }],
      policies: [{ id: 21, name: BUSINESS_ADMIN_POLICY_NAME, description: 'business', isSystem: true }],
      rolePolicies: [{ id: 22, roleId: 20, policyId: 21 }],
    });

    const result = await service.ensureSystemAdminRole();

    expect(tables.get(Role)!.map((role) => role.roleName).sort()).toEqual(['BUSINESS_ADMIN', 'SYSTEM_ADMIN']);
    expect(policyRows(tables).map((policy) => policy.name).sort()).toEqual([BUSINESS_ADMIN_POLICY_NAME, SYSTEM_ADMIN_POLICY_NAME].sort());
    expect(tables.get(RolePolicy)!.filter((row) => row.roleId === 20)).toEqual([expect.objectContaining({ policyId: 21 })]);
    expect(tables.get(RolePolicy)!.filter((row) => row.roleId === result.role.id)).toHaveLength(1);
    // the business policy never received a statement from this provisioning
    expect(statementRows(tables).every((statement) => statement.policyId !== 21)).toBe(true);
  });

  it('repairs a drifted system policy: a missing code is added, a business code or stale statement is removed', async () => {
    const { service, tables } = build();
    await service.ensureSystemAdminRole();
    const roleStatement = statementRows(tables).find((statement) => (statement.actions as string[]).includes('VIEW_ROLE'))!;
    roleStatement.actions = ['VIEW_ROLE'];
    statementRows(tables).push({ id: 900, policyId: policyRows(tables)[0].id, resourceId: 9999, effect: 'Allow', actions: ['VIEW_USER'] });

    const result = await service.ensureSystemAdminRole();

    expect(result.changed).toBe(true);
    expect(grantedCodes(tables)).toContain('EDIT_ROLE');
    expect(grantedCodes(tables)).not.toContain('VIEW_USER');
    // still ONE policy, ONE attachment — the repair edits statements, it does not make a second policy
    expect(policyRows(tables)).toHaveLength(1);
    expect(tables.get(RolePolicy)).toHaveLength(1);
  });

  it('a role whose policy lost its system-managed flag is not trusted as the predefined role: it is reported as needing adoption, not silently re-flagged', async () => {
    const { service, tables } = build();
    await service.ensureSystemAdminRole();
    policyRows(tables)[0].isSystem = false;

    const result = await service.ensureSystemAdminRole();

    expect(result.state).toBe('needs-adoption');
    expect(policyRows(tables)[0].isSystem).toBe(false);
  });

  it('never silently widens a pre-existing role of that exact name: it is reported as needing adoption and left exactly as it is', async () => {
    const { service, tables, audit } = build({ roles: [{ id: 7, roleName: 'SYSTEM_ADMIN' }], holders: 2 });

    const result = await service.ensureSystemAdminRole();

    expect(result).toMatchObject({ state: 'needs-adoption', holderCount: 2, changed: false, policy: null });
    expect(policyRows(tables)).toHaveLength(0);
    expect(tables.get(RolePolicy)).toHaveLength(0);
    expect(statementRows(tables)).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('adopts that role only when explicitly asked to', async () => {
    const { service, tables } = build({ roles: [{ id: 7, roleName: 'SYSTEM_ADMIN' }], holders: 2 });

    const result = await service.ensureSystemAdminRole({ adoptExisting: true, actorId: 1 });

    expect(result.state).toBe('adopted');
    expect(result.role.id).toBe(7);
    expect(tables.get(Role)).toHaveLength(1);
    expect(tables.get(RolePolicy)).toEqual([expect.objectContaining({ roleId: 7 })]);
  });

  it('refuses to create a second role next to a look-alike that holds the unique name slot', async () => {
    const { service, tables } = build({ roles: [{ id: 7, roleName: 'System_Admin' }] });

    await expect(service.ensureSystemAdminRole()).rejects.toThrow(/look-alike/);
    expect(tables.get(Role)).toHaveLength(1);
    expect(policyRows(tables)).toHaveLength(0);
  });

  it('brings a deleted predefined role back instead of failing on the unique name', async () => {
    const { service, tables } = build({ roles: [{ id: 7, roleName: 'SYSTEM_ADMIN', deletedAt: new Date() }] });

    const result = await service.ensureSystemAdminRole();

    expect(result.state).toBe('created');
    expect(tables.get(Role)).toHaveLength(1);
    expect(tables.get(Role)![0].deletedAt).toBeUndefined();
  });

  it('runs inside the caller\'s transaction when given one, and records the scope registry only after its OWN transaction has committed', async () => {
    const own = build();
    await own.service.ensureSystemAdminRole();
    expect(own.dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(own.rbacScope.ensureProtectedScopes).toHaveBeenCalledTimes(1);

    const inCallers = build();
    await inCallers.service.ensureSystemAdminRole({}, inCallers.manager as never);
    expect(inCallers.dataSource.transaction).not.toHaveBeenCalled();
    // the caller's transaction has not committed yet: the registry is not asked to read rows it could not see
    expect(inCallers.rbacScope.ensureProtectedScopes).not.toHaveBeenCalled();
    expect(inCallers.tables.get(Role)).toHaveLength(1);
  });

  describe('status() — what the initial setup verifies before it creates an account', () => {
    it('reports a role that does not exist yet', async () => {
      expect(await build().service.status()).toEqual({ exists: false, systemManaged: false, holderCount: 0, roleId: null, permissionCount: 0 });
    });

    it('reports the role, its system policy, how many permissions that policy grants and how many accounts hold the role', async () => {
      const { service, tables } = build({ holders: 1 });
      const provisioned = await service.ensureSystemAdminRole();
      // the one account that holds it (the in-memory holders belong to role 7, so attach one to the real role)
      tables.get(UserRole)!.push({ id: 50, userId: 50, roleId: provisioned.role.id });

      const status = await service.status();

      expect(status).toMatchObject({ exists: true, systemManaged: true, holderCount: 1, roleId: provisioned.role.id });
      expect(status.permissionCount).toBe(new Set(grantedCodes(tables)).size);
      expect(status.permissionCount).toBeGreaterThan(0);
    });

    it('a role whose policy grants nothing is system-managed but has permissionCount 0 — it is not ready to be handed to an account', async () => {
      const { service, tables } = build();
      await service.ensureSystemAdminRole();
      statementRows(tables).length = 0;

      expect(await service.status()).toMatchObject({ exists: true, systemManaged: true, permissionCount: 0 });
    });

    it('a policy that only LOOKS like the system policy (the name, but not system-managed) does not make the role system-managed', async () => {
      const { service } = build({
        roles: [{ id: 7, roleName: 'SYSTEM_ADMIN' }],
        policies: [{ id: 8, name: SYSTEM_ADMIN_POLICY_NAME, description: 'ordinary', isSystem: false }],
        rolePolicies: [{ id: 9, roleId: 7, policyId: 8 }],
      });

      expect(await service.status()).toMatchObject({ exists: true, systemManaged: false, permissionCount: 0 });
    });

    it('a deleted role is reported as not existing', async () => {
      const { service } = build({ roles: [{ id: 7, roleName: 'SYSTEM_ADMIN', deletedAt: new Date() }] });
      expect(await service.status()).toMatchObject({ exists: false, roleId: null });
    });
  });
});
