import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import { ValidationPipe } from '@nestjs/common';
import { IamService } from './iam.service';
import { Resource } from './entities/resource.entity';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { RolePolicy } from './entities/role-policy.entity';
import { UserInlinePolicy } from './entities/user-inline-policy.entity';
import { RoleInlinePolicy } from './entities/role-inline-policy.entity';
import { Role } from '../role/entities/role.entity';
import { Action } from '../actions/entities/action.entity';
import { AuditService } from '../../audit/audit.service';
import { RESOURCES } from './resource-catalog';
import { ADMINISTRATION_ACTION_CODES, isSuperAdminPermittedActionCode } from './administration-permissions';
import { ACTIONS } from '../../bootstrap/seed-data';
import { BUSINESS_APPROVAL_ACTION_CODES } from './business-approval-actions';
import { CreatePolicyDto } from './dto/policy.dto';

// SUPER_ADMIN is the OWNER of the installation and the ONE cross-scope identity: it holds every code its policies list — platform, common AND business — except the nine business-approval actions
// (tariff, billing cycle, bill run, registration, meter reading approve/reject), which nobody who administers the installation performs (administration-permissions.ts). The exception is bound to the
// exact, protected SUPER_ADMIN role name: SYSTEM_ADMIN (and any other platform role) keeps the platform and common codes only, and every business role keeps business and common codes only. Every
// dependency is mocked; the stores below are small in-memory fakes so the tests read like the scenario they describe.
describe('IamService — SUPER_ADMIN holds everything but the business approvals; SYSTEM_ADMIN is platform-only; business roles are business-only', () => {
  type Statement = { id?: number; resourceId?: number; effect: string; actions: string[] };
  const allow = (...actions: string[]): Statement => ({ effect: 'Allow', actions });

  const SUPER_ADMIN = 1;
  const FINANCE = 2;
  const OPERATIONS = 3;
  const AUDITOR = 4;
  const LOOKALIKE = 5;
  const SYSTEM_ADMIN = 6;
  const BUSINESS_ADMIN = 7;
  const LOOKALIKE_SYSTEM = 8;

  let service: IamService;
  let resourcesRepo: { find: jest.Mock; findOne: jest.Mock };
  let policiesRepo: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock; create: jest.Mock };
  let statementsRepo: { find: jest.Mock; delete: jest.Mock; save: jest.Mock; create: jest.Mock };
  let rolePoliciesRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock; remove: jest.Mock; find: jest.Mock };
  let userInlineRepo: { find: jest.Mock };
  let roleInlineRepo: { find: jest.Mock };
  let rolesRepo: { findOne: jest.Mock; find: jest.Mock };
  let actionsRepo: { find: jest.Mock };
  let auditService: { record: jest.Mock };
  let manager: { getRepository: jest.Mock; createQueryBuilder: jest.Mock; connection: { getMetadata: jest.Mock }; query: jest.Mock };
  let dataSource: { transaction: jest.Mock; manager: unknown; query: jest.Mock };

  // The fake database the repositories read from.
  let roleRows: { id: number; roleName: string }[];
  let attached: { roleId: number; policyId?: number; policy?: { id: number; statements: Statement[] } }[];
  let roleInline: { roleId: number; statements: Statement[] }[];
  let userInline: { userId: number; statements: Statement[] }[];

  // TypeORM hands the repositories `In(...)` operators or plain values; read either.
  const idsOf = (where: unknown): number[] | undefined => {
    if (where === undefined || where === null) return undefined;
    if (typeof where === 'number') return [where];
    return (where as { value?: number[] }).value;
  };

  beforeEach(async () => {
    roleRows = [
      { id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' },
      { id: FINANCE, roleName: 'FINANCE' },
      { id: OPERATIONS, roleName: 'OPERATIONS' },
      { id: AUDITOR, roleName: 'AUDITOR' },
      // The database matches role names case-insensitively; only the EXACT reserved name is SUPER_ADMIN.
      { id: LOOKALIKE, roleName: 'Super_Admin' },
      { id: SYSTEM_ADMIN, roleName: 'SYSTEM_ADMIN' },
      { id: BUSINESS_ADMIN, roleName: 'BUSINESS_ADMIN' },
      { id: LOOKALIKE_SYSTEM, roleName: 'system_admin' },
    ];
    attached = [];
    roleInline = [];
    userInline = [];

    resourcesRepo = { find: jest.fn().mockResolvedValue([]), findOne: jest.fn() };
    policiesRepo = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation((p) => Promise.resolve({ id: 100, ...p })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      create: jest.fn((data) => data),
    };
    statementsRepo = {
      find: jest.fn().mockResolvedValue([]),
      delete: jest.fn(),
      save: jest.fn(),
      create: jest.fn((data) => data),
    };
    rolePoliciesRepo = {
      findOne: jest.fn(),
      save: jest.fn(),
      create: jest.fn((data) => data),
      remove: jest.fn(),
      find: jest.fn().mockImplementation(({ where }: { where?: { roleId?: unknown; policyId?: number } } = {}) => {
        const roleIds = idsOf(where?.roleId);
        return Promise.resolve(
          attached.filter((row) => (roleIds ? roleIds.includes(row.roleId) : true) && (where?.policyId === undefined || row.policyId === where.policyId)),
        );
      }),
    };
    userInlineRepo = {
      find: jest.fn().mockImplementation(({ where }: { where: { userId: number } }) =>
        Promise.resolve(userInline.filter((row) => row.userId === where.userId)),
      ),
    };
    roleInlineRepo = {
      find: jest.fn().mockImplementation(({ where }: { where?: { roleId?: unknown } } = {}) => {
        const roleIds = idsOf(where?.roleId);
        return Promise.resolve(roleInline.filter((row) => (roleIds ? roleIds.includes(row.roleId) : true)));
      }),
    };
    rolesRepo = {
      findOne: jest.fn(),
      find: jest.fn().mockImplementation(({ where }: { where?: { id?: unknown } } = {}) => {
        const ids = idsOf(where?.id);
        return Promise.resolve(roleRows.filter((role) => (ids ? ids.includes(role.id) : true)));
      }),
    };
    actionsRepo = { find: jest.fn().mockResolvedValue([]) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    const releaseQuery = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 0 }),
    };
    manager = {
      getRepository: jest.fn((entity) => {
        if (entity === Policy) return policiesRepo;
        if (entity === PolicyStatement) return statementsRepo;
        if (entity === RolePolicy) return rolePoliciesRepo;
        if (entity === RoleInlinePolicy) return roleInlineRepo;
        return {};
      }),
      createQueryBuilder: jest.fn(() => releaseQuery),
      connection: {
        getMetadata: jest.fn().mockReturnValue({
          name: 'Policy',
          findColumnWithPropertyName: (property: string) => ({ databaseName: property }),
          deleteDateColumn: { databaseName: 'deleted_at' },
        }),
      },
      query: jest.fn().mockResolvedValue([]),
    };
    dataSource = {
      transaction: jest.fn().mockImplementation((cb: (m: unknown) => Promise<unknown>) => cb(manager)),
      manager,
      query: jest.fn().mockResolvedValue([]),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        IamService,
        { provide: getRepositoryToken(Resource), useValue: resourcesRepo },
        { provide: getRepositoryToken(Policy), useValue: policiesRepo },
        { provide: getRepositoryToken(PolicyStatement), useValue: statementsRepo },
        { provide: getRepositoryToken(RolePolicy), useValue: rolePoliciesRepo },
        { provide: getRepositoryToken(UserInlinePolicy), useValue: userInlineRepo },
        { provide: getRepositoryToken(RoleInlinePolicy), useValue: roleInlineRepo },
        { provide: getRepositoryToken(Role), useValue: rolesRepo },
        { provide: getRepositoryToken(Action), useValue: actionsRepo },
        { provide: DataSource, useValue: dataSource },
        { provide: AuditService, useValue: auditService },
      ],
    }).compile();

    service = moduleRef.get(IamService);
  });

  afterEach(() => jest.restoreAllMocks());

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('the permission resolver (behind PermissionGuard, GET /auth/me/actions and every service check)', () => {
    // What a SUPER_ADMIN may hold (administration-permissions.ts): the platform codes, the common ones AND the business ones — all but the nine approvals.
    const PLATFORM_CODES = ['PLATFORM_ADMIN_VIEW', 'PLATFORM_ADMIN_CREATE', 'PLATFORM_CONFIG_MANAGE', 'PLATFORM_AUDIT_VIEW', 'VIEW_RESOURCE', 'READING_SOURCE_CONNECTION_MANAGE', 'EMAIL_PLATFORM_MANAGE'];
    // COMMON: the signed-in person's own settings, system configuration data AND the Roles / Policies codes (one set for both administration areas — no platform twin)
    const COMMON_CODES = ['VIEW_ATTRIBUTE', 'LOV_VIEW', 'SETTINGS_PROFILE_VIEW', 'VIEW_ROLE', 'EDIT_ROLE', 'VIEW_POLICY'];
    const BUSINESS_CODES = ['TARIFF_VIEW', 'TARIFF_SUBMIT', 'WORKFLOW_VIEW', 'WORKFLOW_MANAGE_APPROVERS', 'VIEW_USER', 'CREATE_USER', 'READING_SOURCE_VIEW', 'BUSINESS_AUDIT_VIEW', 'VIEW_CUSTOMER'];
    const PERMITTED_CODES = [...PLATFORM_CODES, ...COMMON_CODES, ...BUSINESS_CODES];

    it('the codes these tests treat as permitted / approvals are what administration-permissions.ts says they are', () => {
      for (const code of PERMITTED_CODES) expect({ [code]: isSuperAdminPermittedActionCode(code) }).toEqual({ [code]: true });
      for (const code of BUSINESS_APPROVAL_ACTION_CODES) expect({ [code]: isSuperAdminPermittedActionCode(code) }).toEqual({ [code]: false });
    });

    it('keeps EVERY code of a SUPER_ADMIN principal — platform, common and business — and drops the nine business approvals only', async () => {
      attached = [{ roleId: SUPER_ADMIN, policy: { id: 1, statements: [allow(...PERMITTED_CODES, ...BUSINESS_APPROVAL_ACTION_CODES)] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([SUPER_ADMIN]);

      for (const code of BUSINESS_APPROVAL_ACTION_CODES) expect(codes.has(code)).toBe(false);
      for (const code of BUSINESS_CODES) expect({ [code]: codes.has(code) }).toEqual({ [code]: true });
      expect([...codes].sort()).toEqual([...PERMITTED_CODES].sort());
    });

    it('a SYSTEM_ADMIN keeps the platform and common codes ONLY — every business code, an approval or not, is dropped whichever policy lists it', async () => {
      attached = [{ roleId: SYSTEM_ADMIN, policy: { id: 4, statements: [allow(...PLATFORM_CODES, ...COMMON_CODES, ...BUSINESS_CODES, ...BUSINESS_APPROVAL_ACTION_CODES)] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([SYSTEM_ADMIN]);

      expect([...codes].sort()).toEqual([...PLATFORM_CODES, ...COMMON_CODES].sort());
    });

    it('a user who holds SYSTEM_ADMIN AND a business role is still a platform principal: no business code from either role', async () => {
      attached = [
        { roleId: SYSTEM_ADMIN, policy: { id: 4, statements: [allow('PLATFORM_AUDIT_VIEW', 'VIEW_ATTRIBUTE')] } },
        { roleId: FINANCE, policy: { id: 2, statements: [allow('BILL_RUN_VIEW', 'TARIFF_APPROVE')] } },
      ];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([FINANCE, SYSTEM_ADMIN]);

      expect([...codes].sort()).toEqual(['PLATFORM_AUDIT_VIEW', 'VIEW_ATTRIBUTE']);
    });

    it('matches the EXACT name SYSTEM_ADMIN — a look-alike such as "system_admin" is an ordinary business role: it keeps its business codes and gets no platform code', async () => {
      attached = [{ roleId: LOOKALIKE_SYSTEM, policy: { id: 9, statements: [allow('TARIFF_VIEW', 'PLATFORM_ADMIN_VIEW', 'EMAIL_PLATFORM_MANAGE')] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([LOOKALIKE_SYSTEM]);

      expect([...codes]).toEqual(['TARIFF_VIEW']);
    });

    it('a BUSINESS_ADMIN (a business principal) never receives a platform-only code — it keeps its business and common codes, approvals included', async () => {
      attached = [{ roleId: BUSINESS_ADMIN, policy: { id: 5, statements: [allow('VIEW_USER', 'TARIFF_APPROVE', 'VIEW_ATTRIBUTE', 'PLATFORM_ADMIN_VIEW', 'EMAIL_PLATFORM_MANAGE')] } }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([BUSINESS_ADMIN]);

      expect([...codes].sort()).toEqual(['TARIFF_APPROVE', 'VIEW_ATTRIBUTE', 'VIEW_USER']);
    });

    it.each([...BUSINESS_APPROVAL_ACTION_CODES])('SUPER_ADMIN is refused %s even though a policy lists it', async (code) => {
      attached = [{ roleId: SUPER_ADMIN, policy: { id: 1, statements: [allow(code)] } }];

      expect(await service.rolesHaveActionViaPolicy([SUPER_ADMIN], code)).toBe(false);
    });

    it.each(['VIEW_ROLE', 'EDIT_POLICY', 'TARIFF_VIEW', 'METER_VIEW', 'BUSINESS_AUDIT_VIEW', 'READING_SOURCE_MANAGE'])(
      'SUPER_ADMIN holds %s — a business code that is not an approval — when a policy lists it (it is the cross-scope owner)',
      async (code) => {
        attached = [{ roleId: SUPER_ADMIN, policy: { id: 1, statements: [allow(code)] } }];

        expect(await service.rolesHaveActionViaPolicy([SUPER_ADMIN], code)).toBe(true);
      },
    );

    it("a role's inline policy cannot hand SUPER_ADMIN a business APPROVAL — a plain business code or a platform/common one is granted", async () => {
      roleInline = [{ roleId: SUPER_ADMIN, statements: [allow('BILL_RUN_APPROVE', 'BILL_RUN_VIEW', 'VIEW_ATTRIBUTE')] }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([SUPER_ADMIN]);

      expect([...codes].sort()).toEqual(['BILL_RUN_VIEW', 'VIEW_ATTRIBUTE']);
    });

    it("a user's OWN inline policy cannot hand a SUPER_ADMIN holder a business approval, but still grants every other code", async () => {
      userInline = [{ userId: 42, statements: [allow('TARIFF_APPROVE', 'TARIFF_VIEW', 'EDIT_USER', 'PLATFORM_ADMIN_EDIT')] }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([SUPER_ADMIN], 42);

      expect([...codes].sort()).toEqual(['EDIT_USER', 'PLATFORM_ADMIN_EDIT', 'TARIFF_VIEW']);
    });

    it('a user who holds SUPER_ADMIN AND another role is still the owner: nothing is dropped but the business approvals', async () => {
      attached = [
        { roleId: SUPER_ADMIN, policy: { id: 1, statements: [allow('PLATFORM_ADMIN_VIEW', 'VIEW_USER')] } },
        { roleId: FINANCE, policy: { id: 2, statements: [allow('BILL_RUN_VIEW', 'BILL_RUN_APPROVE', 'TARIFF_APPROVE')] } },
      ];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([FINANCE, SUPER_ADMIN]);

      expect([...codes].sort()).toEqual(['BILL_RUN_VIEW', 'PLATFORM_ADMIN_VIEW', 'VIEW_USER']);
    });

    it('does not touch anyone WITHOUT the SUPER_ADMIN role — a multi-role union keeps every approval code', async () => {
      attached = [
        { roleId: FINANCE, policy: { id: 2, statements: [allow('BILL_RUN_APPROVE', 'TARIFF_APPROVE')] } },
        { roleId: OPERATIONS, policy: { id: 3, statements: [allow('METER_READING_APPROVE', 'TARIFF_VIEW')] } },
      ];
      userInline = [{ userId: 7, statements: [allow('BILLING_CYCLE_APPROVE')] }];

      const codes = await service.getActionCodesGrantedByPoliciesForRoles([FINANCE, OPERATIONS], 7);

      expect([...codes].sort()).toEqual(['BILLING_CYCLE_APPROVE', 'BILL_RUN_APPROVE', 'METER_READING_APPROVE', 'TARIFF_APPROVE', 'TARIFF_VIEW']);
    });

    it('matches the EXACT reserved role name — a look-alike such as "Super_Admin" keeps its codes', async () => {
      attached = [{ roleId: LOOKALIKE, policy: { id: 9, statements: [allow('TARIFF_APPROVE')] } }];

      expect(await service.rolesHaveActionViaPolicy([LOOKALIKE], 'TARIFF_APPROVE')).toBe(true);
    });

    it('is decided on every call, never cached — the same policy resolves differently for different principals', async () => {
      attached = [
        { roleId: SUPER_ADMIN, policy: { id: 1, statements: [allow('TARIFF_APPROVE')] } },
        { roleId: FINANCE, policy: { id: 2, statements: [allow('TARIFF_APPROVE')] } },
      ];

      expect(await service.rolesHaveActionViaPolicy([SUPER_ADMIN], 'TARIFF_APPROVE')).toBe(false);
      expect(await service.rolesHaveActionViaPolicy([FINANCE], 'TARIFF_APPROVE')).toBe(true);
      expect(await service.rolesHaveActionViaPolicy([SUPER_ADMIN], 'TARIFF_APPROVE')).toBe(false);
    });

    it('asks the roles table about the SUPER_ADMIN role by id only, one small query, and not at all for an empty principal', async () => {
      await service.getActionCodesGrantedByPoliciesForRoles([]);
      expect(rolesRepo.find).not.toHaveBeenCalled();

      await service.getActionCodesGrantedByPoliciesForRoles([FINANCE]);
      expect(rolesRepo.find).toHaveBeenCalledTimes(1);
      const options = rolesRepo.find.mock.calls[0][0];
      expect(options.where.id).toEqual(In([FINANCE]));
      expect(options.select).toEqual({ id: true, roleName: true });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('ensureAdminPolicyGrants — startup, reseed and migrations never restore a business approval (SUPER_ADMIN keeps its permitted set: everything else)', () => {
    const realActions = ACTIONS.map((action, index) => ({ id: index + 1, code: action.code, isActive: true }));
    const realResources = RESOURCES.map((resource, index) => ({ id: index + 1, code: resource.code }));
    const resourceIdOf = (actionCode: string) =>
      realResources.find((resource) => RESOURCES.find((r) => r.code === resource.code)!.actionCodes.includes(actionCode))!.id;

    // A SUPER_ADMIN system policy the way an OLDER version of the sync left it: approvals included.
    const olderSystemPolicy = () => ({
      id: 100,
      name: 'SUPER_ADMIN Policy',
      isSystem: true,
      description: 'System policy granting "SUPER_ADMIN" every active, supported resource and action. Missing permissions are added automatically, never removed.',
      statements: [
        { id: 1, resourceId: resourceIdOf('TARIFF_VIEW'), effect: 'Allow', actions: ['TARIFF_VIEW', 'TARIFF_APPROVE', 'TARIFF_REJECT'] },
        { id: 2, resourceId: resourceIdOf('METER_READING_APPROVE'), effect: 'Allow', actions: ['METER_READING_APPROVE'] },
        { id: 3, resourceId: resourceIdOf('BILL_RUN_VIEW'), effect: 'Allow', actions: ['BILL_RUN_VIEW', 'BILL_RUN_APPROVE', 'BILL_RUN_HISTORICAL_APPROVE'] },
        { id: 4, resourceId: resourceIdOf('WORKFLOW_MANAGE_APPROVERS'), effect: 'Allow', actions: ['WORKFLOW_VIEW', 'WORKFLOW_MANAGE_APPROVERS'] },
      ] as Statement[],
    });

    // Wires the repositories to ONE in-memory policy, so a second boot sees exactly what the first boot wrote.
    function wireSystemPolicy(policy: ReturnType<typeof olderSystemPolicy>, extraAttached: unknown[] = []) {
      let nextId = 1000;
      rolesRepo.find.mockImplementation(() => Promise.resolve([{ id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' }]));
      resourcesRepo.find.mockResolvedValue(realResources);
      actionsRepo.find.mockResolvedValue(realActions);
      statementsRepo.create.mockImplementation((data: object) => ({ ...data }));
      statementsRepo.save.mockImplementation(async (statement: Statement) => {
        if (statement.id === undefined) {
          statement.id = nextId++;
          policy.statements.push(statement);
        }
        return statement;
      });
      statementsRepo.delete.mockImplementation(async (id: number) => {
        policy.statements = policy.statements.filter((s) => s.id !== id);
      });
      statementsRepo.find.mockImplementation(async () => policy.statements);
      rolePoliciesRepo.find.mockImplementation(async () => [{ roleId: SUPER_ADMIN, policy }, ...extraAttached]);
    }

    const heldBy = (policy: { statements: Statement[] }) => policy.statements.flatMap((s) => s.actions);

    // The codes a SUPER_ADMIN system policy may end up holding: the active codes of its permitted set that belong to a catalogue resource.
    const activePermittedCodes = () =>
      [...new Set(RESOURCES.flatMap((r) => r.actionCodes).filter((code) => ACTIONS.some((a) => a.code === code) && isSuperAdminPermittedActionCode(code)))];

    it('strips EVERY business APPROVAL an older sync left in the system policy, deletes the statements left empty, keeps the other business codes, and grants exactly the permitted set', async () => {
      const policy = olderSystemPolicy();
      wireSystemPolicy(policy);

      await service.ensureAdminPolicyGrants();

      for (const code of BUSINESS_APPROVAL_ACTION_CODES) expect(heldBy(policy)).not.toContain(code);
      // the plain business VIEW / configuration codes the older sync granted are PERMITTED now (SUPER_ADMIN is the cross-scope owner): they stay
      for (const code of ['TARIFF_VIEW', 'BILL_RUN_VIEW', 'WORKFLOW_VIEW', 'WORKFLOW_MANAGE_APPROVERS']) expect(heldBy(policy)).toContain(code);
      // the statement that held nothing but an approval (id 2: METER_READING_APPROVE) lost it; its resource also carries the PERMITTED reprocess code, which the sync adds, so the statement stays and now
      // holds only that. The other three keep their non-approval codes.
      expect(policy.statements.find((s) => s.id === 2)?.actions).toEqual(['METER_READING_REPROCESS']);
      for (const id of [1, 3, 4]) expect(policy.statements.find((s) => s.id === id)).toBeDefined();
      // and what the policy holds now is exactly the active permitted set
      expect([...new Set(heldBy(policy))].sort()).toEqual(activePermittedCodes().sort());
    });

    it('rewrites the stored description of the system policy so it tells the truth: every permission except the business approvals', async () => {
      const policy = olderSystemPolicy();
      wireSystemPolicy(policy);

      await service.ensureAdminPolicyGrants();

      expect(policiesRepo.update).toHaveBeenCalledWith({ id: 100 }, { description: expect.stringContaining('except the business-approval actions') });
      const description = policiesRepo.update.mock.calls[0][1].description as string;
      expect(description.length).toBeLessThanOrEqual(500); // policies.description is varchar(500)
      expect(description).toContain('the platform permissions, the common ones and the business ones');
      expect(description).not.toContain('It grants no business permission'); // the old, platform-only wording
    });

    it('restart after restart changes nothing more — and a reseed or migration that puts a business approval back is undone by the next boot', async () => {
      const policy = olderSystemPolicy();
      wireSystemPolicy(policy);

      await service.ensureAdminPolicyGrants(); // first boot after the upgrade

      statementsRepo.save.mockClear();
      statementsRepo.delete.mockClear();
      policiesRepo.update.mockClear();
      await service.ensureAdminPolicyGrants(); // an ordinary restart
      expect(statementsRepo.save).not.toHaveBeenCalled();
      expect(statementsRepo.delete).not.toHaveBeenCalled();
      expect(policiesRepo.update).not.toHaveBeenCalled();
      for (const code of BUSINESS_APPROVAL_ACTION_CODES) expect(heldBy(policy)).not.toContain(code);

      // a later migration / hand edit puts an approval back (into a statement it still has)…
      policy.statements.find((s) => s.resourceId === resourceIdOf('PLATFORM_ADMIN_VIEW'))!.actions.push('TARIFF_APPROVE');
      await service.ensureAdminPolicyGrants(); // …and the next boot removes it again
      for (const code of BUSINESS_APPROVAL_ACTION_CODES) expect(heldBy(policy)).not.toContain(code);
      expect([...new Set(heldBy(policy))].sort()).toEqual(activePermittedCodes().sort());
    });

    it('throws instead of reporting success when a business approval is STILL in the system policy after the sync', async () => {
      const policy = olderSystemPolicy();
      wireSystemPolicy(policy);
      // the strip "succeeds" but a fresh read of the rows still finds one — a write that did not persist
      statementsRepo.find.mockResolvedValue([{ id: 1, effect: 'Allow', actions: ['TARIFF_APPROVE'] }]);

      await expect(service.ensureAdminPolicyGrants()).rejects.toThrow(
        /business-approval code\(s\) still in its system policy: TARIFF_APPROVE/,
      );
    });

    it('edits ONLY the system-managed policy: another policy attached to SUPER_ADMIN is left alone, and the boot says so', async () => {
      const policy = olderSystemPolicy();
      const other = { id: 55, name: 'Old finance policy', isSystem: false, statements: [{ id: 90, effect: 'Allow', actions: ['TARIFF_APPROVE', 'TARIFF_VIEW'] }] };
      wireSystemPolicy(policy, [{ roleId: SUPER_ADMIN, policy: other }]);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await service.ensureAdminPolicyGrants();

      expect(other.statements[0].actions).toEqual(['TARIFF_APPROVE', 'TARIFF_VIEW']);
      // only the approval is worth a warning: TARIFF_VIEW is a permitted code now
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('another policy attached to SUPER_ADMIN lists business-approval code(s) TARIFF_APPROVE'));
    });

    it('a role merely called ADMIN is just another role: the boot sync creates no Policy for it and grants it nothing', async () => {
      // SUPER_ADMIN is the ONLY predefined role; nothing here may look any other role up, whatever it is called.
      rolesRepo.find.mockImplementation(() => Promise.resolve([{ id: 9, roleName: 'ADMIN' }]));
      resourcesRepo.find.mockResolvedValue(realResources);
      actionsRepo.find.mockResolvedValue(realActions);
      rolePoliciesRepo.find.mockReset();

      await service.ensureAdminPolicyGrants();

      expect(rolePoliciesRepo.find).not.toHaveBeenCalled();
      expect(policiesRepo.save).not.toHaveBeenCalled();
      expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
      expect(statementsRepo.save).not.toHaveBeenCalled();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('writes: SUPER_ADMIN cannot be handed a business APPROVAL through a policy — and a policy attaches to a role of its own scope only', () => {
    describe('attachPolicyToRole', () => {
      const approvalPolicy = { id: 7, name: 'Billing approvers' };

      beforeEach(() => {
        policiesRepo.findOne.mockResolvedValue(approvalPolicy);
        rolePoliciesRepo.findOne.mockResolvedValue(null);
      });

      it('refuses to attach a policy that lists a business APPROVAL to SUPER_ADMIN — naming it — and attaches nothing (SUPER_ADMIN administers the installation and never approves)', async () => {
        rolesRepo.findOne.mockResolvedValue({ id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' });
        statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['BILL_RUN_VIEW', 'BILL_RUN_APPROVE'] }]);

        await expect(service.attachPolicyToRole(SUPER_ADMIN, 7, 99)).rejects.toThrow(
          /SUPER_ADMIN administers the installation and never approves a business record, so it cannot be granted business-approval permissions \(BILL_RUN_APPROVE\)/,
        );

        expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
        expect(auditService.record).not.toHaveBeenCalled();
      });

      it('a policy that lists business permissions is a BUSINESS policy: it cannot be attached to SUPER_ADMIN, a platform role — only a platform policy (platform and common permissions) can', async () => {
        rolesRepo.findOne.mockResolvedValue({ id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' });

        statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['TARIFF_VIEW'] }]);
        await expect(service.attachPolicyToRole(SUPER_ADMIN, 7, 99)).rejects.toThrow(BadRequestException);

        statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['VIEW_USER', 'TARIFF_VIEW', 'VIEW_USER'] }]);
        await expect(service.attachPolicyToRole(SUPER_ADMIN, 7, 99)).rejects.toThrow(/TARIFF_VIEW, VIEW_USER/); // named sorted, each once

        expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
      });

      it('still attaches a policy with only permitted codes to SUPER_ADMIN: the platform administrators\' accounts, system attributes, lookup values, the platform codes', async () => {
        rolesRepo.findOne.mockResolvedValue({ id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' });
        // ...and the shared Role / Policy codes: they are COMMON (one set for both administration areas), so a policy that lists them is no business policy
        statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['PLATFORM_ADMIN_VIEW', 'VIEW_ATTRIBUTE', 'LOV_VIEW', 'EMAIL_PLATFORM_MANAGE', 'VIEW_ROLE', 'EDIT_POLICY'] }]);

        await service.attachPolicyToRole(SUPER_ADMIN, 7, 99);

        expect(rolePoliciesRepo.save).toHaveBeenCalledWith({ roleId: SUPER_ADMIN, policyId: 7 });
      });

      it('attaches the same approval policy to a business role without any restriction', async () => {
        rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'FINANCE' });
        statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['BILL_RUN_APPROVE'] }]);

        await service.attachPolicyToRole(FINANCE, 7, 99);

        expect(rolePoliciesRepo.save).toHaveBeenCalledWith({ roleId: FINANCE, policyId: 7 });
      });
    });

    describe('updatePolicy', () => {
      const RESOURCE_TARIFF = { id: 10, code: 'TARIFF' };
      const policy = { id: 7, name: 'Tariff team', description: 'd', isSystem: false };
      const dto = (...actionCodes: string[]) => ({ name: 'Tariff team', description: 'd', statements: [{ resourceCode: 'TARIFF', actionCodes }] });

      beforeEach(() => {
        policiesRepo.findOne.mockImplementation(({ where }: { where: { id?: number; name?: string } }) =>
          Promise.resolve(where.name !== undefined ? null : { ...policy }),
        );
        resourcesRepo.find.mockResolvedValue([RESOURCE_TARIFF]);
        actionsRepo.find.mockResolvedValue(
          ['TARIFF_VIEW', 'TARIFF_APPROVE'].map((code, i) => ({ id: i + 1, code, isActive: true })),
        );
        jest.spyOn(service, 'findOnePolicy').mockResolvedValue({ id: 7 } as never);
      });

      it('refuses an edit that adds a business-approval code to a policy attached to SUPER_ADMIN — before opening a transaction', async () => {
        attached = [{ roleId: SUPER_ADMIN, policyId: 7 }, { roleId: FINANCE, policyId: 7 }];

        await expect(service.updatePolicy(7, dto('TARIFF_VIEW', 'TARIFF_APPROVE'), 99)).rejects.toThrow(BadRequestException);

        expect(dataSource.transaction).not.toHaveBeenCalled();
      });

      it('allows the same edit when the policy is attached only to business roles', async () => {
        attached = [{ roleId: FINANCE, policyId: 7 }];

        await service.updatePolicy(7, dto('TARIFF_VIEW', 'TARIFF_APPROVE'), 99);

        expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      });
    });

    describe('assertNoBusinessApprovalForSuperAdmin', () => {
      it('refuses an inline grant for a USER who holds SUPER_ADMIN', async () => {
        dataSource.query.mockResolvedValue([{ role_name: 'AUDITOR' }, { role_name: 'SUPER_ADMIN' }]);

        await expect(service.assertNoBusinessApprovalForSuperAdmin(['TARIFF_APPROVE'], { userId: 42 })).rejects.toThrow(BadRequestException);
        expect(dataSource.query.mock.calls[0][1]).toEqual([42]);
      });

      it('allows it for a user without SUPER_ADMIN, and a look-alike role name is not SUPER_ADMIN', async () => {
        dataSource.query.mockResolvedValue([{ role_name: 'Super_Admin' }, { role_name: 'FINANCE' }]);

        await expect(service.assertNoBusinessApprovalForSuperAdmin(['TARIFF_APPROVE'], { userId: 42 })).resolves.toBeUndefined();
      });

      it('refuses a role inline grant for the SUPER_ADMIN role', async () => {
        await expect(service.assertNoBusinessApprovalForSuperAdmin(['METER_READING_APPROVE'], { roleIds: [SUPER_ADMIN] })).rejects.toThrow(
          /METER_READING_APPROVE/,
        );
      });

      it('names the approvals only, and says why: SUPER_ADMIN administers the installation and never approves a business record', async () => {
        await expect(service.assertNoBusinessApprovalForSuperAdmin(['TARIFF_VIEW', 'TARIFF_APPROVE'], { roleIds: [SUPER_ADMIN] })).rejects.toThrow(
          /SUPER_ADMIN administers the installation and never approves a business record, so it cannot be granted business-approval permissions \(TARIFF_APPROVE\)/,
        );
      });

      it('does NOT refuse a plain business code: the SUPER_ADMIN is the cross-scope owner, so only the nine business approvals are restricted', async () => {
        await expect(service.assertNoBusinessApprovalForSuperAdmin(['TARIFF_VIEW', 'VIEW_ROLE'], { roleIds: [SUPER_ADMIN] })).resolves.toBeUndefined();
        expect(rolesRepo.find).not.toHaveBeenCalled();
      });

      it('asks the database nothing when no restricted code is involved', async () => {
        await service.assertNoBusinessApprovalForSuperAdmin(['PLATFORM_ADMIN_VIEW', 'VIEW_ATTRIBUTE', 'READING_SOURCE_CONNECTION_MANAGE', 'TARIFF_VIEW'], { roleIds: [SUPER_ADMIN], userId: 42 });

        expect(rolesRepo.find).not.toHaveBeenCalled();
        expect(dataSource.query).not.toHaveBeenCalled();
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('getRoleIdsHoldingAnyAction — who may be configured as an approver (the one eligibility predicate)', () => {
    it('is every live, non-SUPER_ADMIN role whose attached policies OR own inline policies grant the code', async () => {
      attached = [
        { roleId: FINANCE, policy: { id: 1, statements: [allow('TARIFF_VIEW', 'TARIFF_APPROVE')] } },
        { roleId: SUPER_ADMIN, policy: { id: 2, statements: [allow('TARIFF_APPROVE')] } }, // legacy data: still never eligible
        { roleId: 99, policy: { id: 3, statements: [allow('TARIFF_APPROVE')] } }, // a deleted role's leftover row
        { roleId: AUDITOR, policy: { id: 4, statements: [{ effect: 'Deny', actions: ['TARIFF_APPROVE'] }] } }, // not a grant
      ];
      roleInline = [{ roleId: OPERATIONS, statements: [allow('TARIFF_APPROVE')] }];

      expect((await service.getRoleIdsHoldingAnyAction(['TARIFF_APPROVE'])).sort()).toEqual([FINANCE, OPERATIONS]);
    });

    it('matches ANY of several codes, and a role holding none of them is not eligible', async () => {
      attached = [
        { roleId: FINANCE, policy: { id: 1, statements: [allow('BILL_RUN_APPROVE')] } },
        { roleId: OPERATIONS, policy: { id: 2, statements: [allow('BILL_RUN_VIEW')] } },
      ];

      expect(await service.getRoleIdsHoldingAnyAction(['BILL_RUN_APPROVE', 'TARIFF_APPROVE'])).toEqual([FINANCE]);
    });

    it('reflects a revocation on the very next call — nothing is cached', async () => {
      attached = [{ roleId: FINANCE, policy: { id: 1, statements: [allow('TARIFF_APPROVE')] } }];
      expect(await service.getRoleIdsHoldingAnyAction(['TARIFF_APPROVE'])).toEqual([FINANCE]);

      attached = []; // the policy was detached from the role
      expect(await service.getRoleIdsHoldingAnyAction(['TARIFF_APPROVE'])).toEqual([]);
    });

    it('answers an empty code list without touching the database', async () => {
      expect(await service.getRoleIdsHoldingAnyAction([])).toEqual([]);
      expect(rolePoliciesRepo.find).not.toHaveBeenCalled();
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('assertApproverEligibilityKept — a policy change may not strand a configured approver', () => {
    // Active workflow levels as the SQL would return them for the roles and workflow types asked about.
    let levels: { role_id: number; role_name: string; workflow_type: string; level_order: number }[];

    beforeEach(() => {
      levels = [
        { role_id: FINANCE, role_name: 'FINANCE', workflow_type: 'TARIFF', level_order: 1 },
        { role_id: FINANCE, role_name: 'FINANCE', workflow_type: 'BILL_RUN', level_order: 0 },
      ];
      // Like the real query: only the roles and workflow types asked about, ordered by workflow type then level.
      manager.query.mockImplementation((_sql: string, params: unknown[]) =>
        Promise.resolve(
          levels
            .filter((l) => params.includes(l.role_id) && params.includes(l.workflow_type))
            .sort((a, b) => a.workflow_type.localeCompare(b.workflow_type) || a.level_order - b.level_order),
        ),
      );
    });

    it('does nothing — and runs no query — when the removed codes are not workflow approve codes', async () => {
      await service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_VIEW', 'VIEW_USER'], 'This edit');

      expect(manager.query).not.toHaveBeenCalled();
    });

    it('throws 409 naming the role, the level and the workflow when the approver no longer holds the approve code', async () => {
      attached = [{ roleId: FINANCE, policy: { id: 1, statements: [allow('TARIFF_VIEW')] } }]; // TARIFF_APPROVE already removed

      const error = await service
        .assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_APPROVE'], 'Detaching this policy')
        .catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toBe(
        'Detaching this policy would remove the approve permission from role "FINANCE" at Level 2 of the TARIFF workflow. ' +
          "Change that workflow's approver first, or keep the permission.",
      );
    });

    it('reads the role through the TRANSACTION manager, so it judges its own uncommitted change', async () => {
      attached = [];

      await service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_APPROVE'], 'x').catch(() => undefined);

      expect(manager.getRepository).toHaveBeenCalledWith(RolePolicy);
      expect(manager.getRepository).toHaveBeenCalledWith(RoleInlinePolicy);
    });

    it('passes when another attached policy or an inline policy still grants the code', async () => {
      attached = [{ roleId: FINANCE, policy: { id: 2, statements: [allow('TARIFF_APPROVE')] } }];
      await expect(service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_APPROVE'], 'x')).resolves.toBeUndefined();

      attached = [];
      roleInline = [{ roleId: FINANCE, statements: [allow('TARIFF_APPROVE')] }];
      await expect(service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_APPROVE'], 'x')).resolves.toBeUndefined();
    });

    it('only examines workflows whose approve code was removed — losing BILL_RUN_APPROVE never blocks over the TARIFF level', async () => {
      attached = [{ roleId: FINANCE, policy: { id: 1, statements: [allow('BILL_RUN_APPROVE')] } }]; // TARIFF_APPROVE long gone

      await expect(service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_VIEW', 'BILL_RUN_APPROVE'], 'x')).resolves.toBeUndefined();

      expect(manager.query.mock.calls[0][1]).toEqual([FINANCE, 'BILL_RUN']);
    });

    it('lists every stranded level when several are affected', async () => {
      attached = [];

      await expect(service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_APPROVE', 'BILL_RUN_APPROVE'], 'This edit')).rejects.toThrow(
        /role "FINANCE" at Level 1 of the BILL_RUN workflow; role "FINANCE" at Level 2 of the TARIFF workflow/,
      );
    });

    it('ignores a SUPER_ADMIN level — it is never eligible, which is reported where the workflow is published', async () => {
      levels = [{ role_id: SUPER_ADMIN, role_name: 'SUPER_ADMIN', workflow_type: 'TARIFF', level_order: 0 }];
      attached = [];

      await expect(service.assertApproverEligibilityKept(manager as never, [SUPER_ADMIN], ['TARIFF_APPROVE'], 'x')).resolves.toBeUndefined();
    });

    it('queries only ACTIVE definitions and live levels', async () => {
      attached = [{ roleId: FINANCE, policy: { id: 1, statements: [allow('TARIFF_APPROVE')] } }];

      await service.assertApproverEligibilityKept(manager as never, [FINANCE], ['TARIFF_APPROVE'], 'x');

      const sql = manager.query.mock.calls[0][0] as string;
      expect(sql).toMatch(/d\.status = 'ACTIVE'/);
      expect(sql).toMatch(/d\.deleted_at IS NULL/);
      expect(sql).toMatch(/l\.deleted_at IS NULL/);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('the revoking paths run that check', () => {
    it('detaching a policy with an approve code runs the removal in a transaction and lets the 409 roll it back', async () => {
      rolePoliciesRepo.findOne.mockResolvedValue({ id: 1, roleId: FINANCE, policyId: 7 });
      rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'FINANCE' });
      statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['TARIFF_VIEW', 'TARIFF_APPROVE'] }]);
      const guard = jest.spyOn(service, 'assertApproverEligibilityKept').mockRejectedValue(new ConflictException('would strand an approver'));

      await expect(service.detachPolicyFromRole(FINANCE, 7, 99)).rejects.toThrow(ConflictException);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(guard).toHaveBeenCalledWith(manager, [FINANCE], ['TARIFF_APPROVE'], 'Detaching this policy');
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('detaching a policy without any approve code is the plain removal it always was — no transaction, no check', async () => {
      const attachment = { id: 1, roleId: FINANCE, policyId: 7 };
      rolePoliciesRepo.findOne.mockResolvedValue(attachment);
      rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'FINANCE' });
      statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['TARIFF_VIEW', 'BILL_RUN_VIEW'] }]);
      const guard = jest.spyOn(service, 'assertApproverEligibilityKept');

      await service.detachPolicyFromRole(FINANCE, 7, 99);

      expect(rolePoliciesRepo.remove).toHaveBeenCalledWith(attachment);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(guard).not.toHaveBeenCalled();
      expect(auditService.record).toHaveBeenCalledTimes(1);
    });

    describe('editing a managed policy', () => {
      beforeEach(() => {
        policiesRepo.findOne.mockImplementation(({ where }: { where: { name?: string } }) =>
          Promise.resolve(where.name !== undefined ? null : { id: 7, name: 'Tariff team', description: 'd', isSystem: false }),
        );
        resourcesRepo.find.mockResolvedValue([{ id: 10, code: 'TARIFF' }]);
        actionsRepo.find.mockResolvedValue(['TARIFF_VIEW', 'TARIFF_APPROVE'].map((code, i) => ({ id: i + 1, code, isActive: true })));
        statementsRepo.find.mockResolvedValue([{ resourceId: 10, effect: 'Allow', actions: ['TARIFF_VIEW', 'TARIFF_APPROVE'] }]);
        attached = [{ roleId: FINANCE, policyId: 7 }, { roleId: OPERATIONS, policyId: 7 }];
        jest.spyOn(service, 'findOnePolicy').mockResolvedValue({ id: 7 } as never);
      });

      const edit = (...actionCodes: string[]) => ({ name: 'Tariff team', description: 'd', statements: [{ resourceCode: 'TARIFF', actionCodes }] });

      it('dropping an approve code checks every role the policy is attached to, inside the editing transaction', async () => {
        const guard = jest.spyOn(service, 'assertApproverEligibilityKept').mockResolvedValue(undefined);

        await service.updatePolicy(7, edit('TARIFF_VIEW'), 99);

        expect(guard).toHaveBeenCalledWith(manager, [FINANCE, OPERATIONS], ['TARIFF_APPROVE'], 'This policy edit');
      });

      it('a 409 from that check aborts the edit before it is audited', async () => {
        jest.spyOn(service, 'assertApproverEligibilityKept').mockRejectedValue(new ConflictException('would strand an approver'));

        await expect(service.updatePolicy(7, edit('TARIFF_VIEW'), 99)).rejects.toThrow(ConflictException);

        expect(auditService.record).not.toHaveBeenCalled();
      });

      it('an edit that keeps the approve code never runs the check', async () => {
        const guard = jest.spyOn(service, 'assertApproverEligibilityKept');

        await service.updatePolicy(7, edit('TARIFF_VIEW', 'TARIFF_APPROVE'), 99);

        expect(guard).not.toHaveBeenCalled();
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  describe('policy statement validation — managed, role-inline and user-inline policies share one rule set', () => {
    // All three accept the same CreatePolicyDto/UpdatePolicyDto, so one pipe check covers all three routes.
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    // The pipe reports each violated rule in the 400 body's `message` list.
    const violations = async (body: unknown): Promise<string[]> => {
      try {
        await pipe.transform(body, { type: 'body', metatype: CreatePolicyDto });
        return [];
      } catch (error) {
        return ((error as BadRequestException).getResponse() as { message: string[] }).message;
      }
    };

    it('rejects a statement that carries an effect — Allow is the only effect and it is never client-chosen', async () => {
      const body = { name: 'P', statements: [{ resourceCode: 'TARIFF', actionCodes: ['TARIFF_VIEW'], effect: 'Deny' }] };

      expect(await violations(body)).toContain('statements.0.property effect should not exist');
    });

    it('rejects a payload that tries to smuggle in system-only fields', async () => {
      const body = { name: 'P', isSystem: true, statements: [{ resourceCode: 'TARIFF', actionCodes: ['TARIFF_VIEW'] }] };

      expect(await violations(body)).toContain('property isSystem should not exist');
    });

    it('rejects a statement with no action codes, and non-string action codes', async () => {
      expect(await violations({ name: 'P', statements: [{ resourceCode: 'TARIFF', actionCodes: [] }] })).not.toEqual([]);
      expect(await violations({ name: 'P', statements: [{ resourceCode: 'TARIFF', actionCodes: [42] }] })).not.toEqual([]);
    });

    it('accepts the well-formed payload', async () => {
      expect(await violations({ name: 'P', statements: [{ resourceCode: 'TARIFF', actionCodes: ['TARIFF_VIEW'] }] })).toEqual([]);
    });

    describe('validateStatements (what all three write paths call)', () => {
      beforeEach(() => {
        resourcesRepo.find.mockResolvedValue([{ id: 10, code: 'TARIFF' }, { id: 11, code: 'BILL_RUN' }]);
        actionsRepo.find.mockResolvedValue(['TARIFF_VIEW', 'TARIFF_APPROVE', 'BILL_RUN_VIEW'].map((code, i) => ({ id: i + 1, code, isActive: true })));
      });

      it('rejects an unknown action code, an inactive one (only active codes are loaded) and a code of another resource', async () => {
        await expect(service.validateStatements([{ resourceCode: 'TARIFF', actionCodes: ['NOPE'] }])).rejects.toThrow('Unknown action code "NOPE"');
        await expect(service.validateStatements([{ resourceCode: 'TARIFF', actionCodes: ['TARIFF_DEPRECATE'] }])).rejects.toThrow(
          'Unknown action code "TARIFF_DEPRECATE"',
        );
        await expect(service.validateStatements([{ resourceCode: 'TARIFF', actionCodes: ['BILL_RUN_VIEW'] }])).rejects.toThrow(
          'Action "BILL_RUN_VIEW" does not belong to resource "TARIFF"',
        );
      });

      it('rejects the same resource in two statements, and an unknown resource', async () => {
        await expect(
          service.validateStatements([
            { resourceCode: 'TARIFF', actionCodes: ['TARIFF_VIEW'] },
            { resourceCode: 'TARIFF', actionCodes: ['TARIFF_APPROVE'] },
          ]),
        ).rejects.toThrow(/appears in more than one statement/);
        await expect(service.validateStatements([{ resourceCode: 'NOPE', actionCodes: ['TARIFF_VIEW'] }])).rejects.toThrow('Unknown resource code "NOPE"');
      });

      it('de-duplicates repeated codes inside one statement and returns resolved resource ids', async () => {
        const resolved = await service.validateStatements([{ resourceCode: 'TARIFF', actionCodes: ['TARIFF_VIEW', 'TARIFF_VIEW', 'TARIFF_APPROVE'] }]);

        expect(resolved).toEqual([{ resourceId: 10, actions: ['TARIFF_VIEW', 'TARIFF_APPROVE'] }]);
      });
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────
  // The mirror image of the SUPER_ADMIN allow-list: the PLATFORM permissions (the system permission catalogue — the nav-only VIEW_RESOURCE —, the reading
  // sources' connection and its tests, the platform e-mail; administration-permissions.ts) belong to SUPER_ADMIN alone. Users, Roles, Policies and a reading
  // source's business side are NOT among them: they are delegated to the BUSINESS_ADMIN and the roles it creates, bounded by the assignment boundary and the policy scope.
  describe('platform permissions belong to the PLATFORM scope: SUPER_ADMIN, SYSTEM_ADMIN and the platform roles hold them — no business role does', () => {
    const ALL_PLATFORM = [...ADMINISTRATION_ACTION_CODES];

    it('the platform set is the system permission catalogue code, the reading sources\' connection and tests, and the platform e-mail', () => {
      for (const platform of ['VIEW_RESOURCE', 'READING_SOURCE_CONNECTION_MANAGE', 'READING_SOURCE_TEST', 'EMAIL_PLATFORM_MANAGE']) expect(ALL_PLATFORM).toContain(platform);
      for (const business of ['READING_SOURCE_VIEW', 'READING_SOURCE_MANAGE', 'READING_SOURCE_TRIGGER', 'READING_SOURCE_RAW_VIEW', 'READING_SOURCE_METER_IMPORT', 'READING_SOURCE_METER_RESOLVE', 'EMAIL_TEMPLATE_MANAGE']) {
        expect(ALL_PLATFORM).not.toContain(business);
      }
      for (const delegated of ['VIEW_USER', 'EDIT_ROLE', 'EDIT_POLICY']) expect(ALL_PLATFORM).not.toContain(delegated);
    });

    describe('the permission resolver', () => {
      it('never gives them to a principal without SUPER_ADMIN, whichever policy, role inline policy or personal inline policy lists them', async () => {
        attached = [{ roleId: FINANCE, policy: { id: 2, statements: [allow(...ALL_PLATFORM, 'TARIFF_VIEW')] } }];
        roleInline = [{ roleId: FINANCE, statements: [allow('VIEW_RESOURCE', 'VIEW_CUSTOMER')] }];
        userInline = [{ userId: 7, statements: [allow('VIEW_RESOURCE', 'BILL_RUN_VIEW')] }];

        const codes = await service.getActionCodesGrantedByPoliciesForRoles([FINANCE], 7);

        expect([...codes].sort()).toEqual(['BILL_RUN_VIEW', 'TARIFF_VIEW', 'VIEW_CUSTOMER']);
      });

      it.each(ALL_PLATFORM)('a role that lists %s is still refused it', async (code) => {
        attached = [{ roleId: FINANCE, policy: { id: 2, statements: [allow(code)] } }];

        expect(await service.rolesHaveActionViaPolicy([FINANCE], code)).toBe(false);
      });

      it('leaves them all to SUPER_ADMIN (the cross-scope owner: it also keeps a plain business code, and still takes no business approval)', async () => {
        attached = [{ roleId: SUPER_ADMIN, policy: { id: 1, statements: [allow(...ALL_PLATFORM, 'TARIFF_APPROVE', 'TARIFF_VIEW')] } }];

        const codes = await service.getActionCodesGrantedByPoliciesForRoles([SUPER_ADMIN]);

        expect([...codes].sort()).toEqual([...ALL_PLATFORM, 'TARIFF_VIEW'].sort());
      });

      it('a SYSTEM_ADMIN holds them too — they are the platform scope\'s — and still takes no business code, whichever policy lists it', async () => {
        attached = [{ roleId: SYSTEM_ADMIN, policy: { id: 4, statements: [allow(...ALL_PLATFORM, 'TARIFF_APPROVE', 'TARIFF_VIEW')] } }];

        const codes = await service.getActionCodesGrantedByPoliciesForRoles([SYSTEM_ADMIN]);

        expect([...codes].sort()).toEqual([...ALL_PLATFORM].sort());
      });

      it('a user who holds SUPER_ADMIN AND another role keeps them, whichever role lists them — and, as the owner, every other code of the other role except a business approval', async () => {
        attached = [{ roleId: FINANCE, policy: { id: 2, statements: [allow('VIEW_RESOURCE', 'TARIFF_VIEW', 'TARIFF_APPROVE')] } }];

        const codes = await service.getActionCodesGrantedByPoliciesForRoles([FINANCE, SUPER_ADMIN]);

        expect([...codes].sort()).toEqual(['TARIFF_VIEW', 'VIEW_RESOURCE']);
      });

      it('matches the EXACT reserved role name — a look-alike such as "Super_Admin" does not get them', async () => {
        attached = [{ roleId: LOOKALIKE, policy: { id: 9, statements: [allow('VIEW_RESOURCE', 'TARIFF_VIEW')] } }];

        expect(await service.rolesHaveActionViaPolicy([LOOKALIKE], 'VIEW_RESOURCE')).toBe(false);
        expect(await service.rolesHaveActionViaPolicy([LOOKALIKE], 'TARIFF_VIEW')).toBe(true);
      });

      it('DELEGATES user, role and policy management: a role that lists them holds them (the business administrator hands them out)', async () => {
        attached = [{ roleId: FINANCE, policy: { id: 2, statements: [allow('VIEW_USER', 'CREATE_USER', 'RESET_USER_PASSWORD', 'VIEW_ROLE', 'EDIT_ROLE', 'VIEW_POLICY', 'EDIT_POLICY', 'READING_SOURCE_VIEW', 'READING_SOURCE_CONNECTION_MANAGE')] } }];

        const codes = await service.getActionCodesGrantedByPoliciesForRoles([FINANCE]);

        // a reading source's CONNECTION is a platform permission: it is dropped; the access-management codes and the source's business side are not
        expect([...codes].sort()).toEqual(['CREATE_USER', 'EDIT_POLICY', 'EDIT_ROLE', 'READING_SOURCE_VIEW', 'RESET_USER_PASSWORD', 'VIEW_POLICY', 'VIEW_ROLE', 'VIEW_USER']);
      });

      it('has no effect on a principal that holds nothing platform — ordinary business codes pass through unchanged', async () => {
        attached = [{ roleId: OPERATIONS, policy: { id: 3, statements: [allow('METER_VIEW', 'TARIFF_VIEW')] } }];

        const codes = await service.getActionCodesGrantedByPoliciesForRoles([OPERATIONS]);

        expect([...codes].sort()).toEqual(['METER_VIEW', 'TARIFF_VIEW']);
      });
    });

    describe('policy writes', () => {
      beforeEach(() => {
        resourcesRepo.find.mockResolvedValue([
          { id: 10, code: 'USER' },
          { id: 11, code: 'POLICY' },
          { id: 12, code: 'CUSTOMER' },
        ]);
        actionsRepo.find.mockResolvedValue(['VIEW_USER', 'CREATE_USER', 'VIEW_POLICY', 'VIEW_RESOURCE', 'VIEW_CUSTOMER'].map((code, index) => ({ id: index + 1, code, isActive: true })));
      });

      it('validateStatements refuses a statement that lists a platform code, naming it — for managed, role-inline and user-inline policies alike', async () => {
        await expect(service.validateStatements([{ resourceCode: 'USER', actionCodes: ['VIEW_RESOURCE'] }])).rejects.toThrow(BadRequestException);
        await expect(service.validateStatements([{ resourceCode: 'USER', actionCodes: ['VIEW_RESOURCE'] }])).rejects.toThrow(
          /VIEW_RESOURCE is a platform permission: they belong to the platform administrator \(SUPER_ADMIN\) alone/,
        );
      });

      it('accepts the Users and Policy resources — they are business permissions now', async () => {
        await expect(service.validateStatements([{ resourceCode: 'USER', actionCodes: ['VIEW_USER', 'CREATE_USER'] }])).resolves.toEqual([{ resourceId: 10, actions: ['VIEW_USER', 'CREATE_USER'] }]);
        await expect(service.validateStatements([{ resourceCode: 'POLICY', actionCodes: ['VIEW_POLICY'] }])).resolves.toEqual([{ resourceId: 11, actions: ['VIEW_POLICY'] }]);
      });

      it('still accepts a business resource', async () => {
        await expect(service.validateStatements([{ resourceCode: 'CUSTOMER', actionCodes: ['VIEW_CUSTOMER'] }])).resolves.toEqual([{ resourceId: 12, actions: ['VIEW_CUSTOMER'] }]);
      });

      it('createPolicy therefore refuses a platform code, before any write', async () => {
        policiesRepo.findOne.mockResolvedValue(null);

        await expect(service.createPolicy({ name: 'Catalogue readers', statements: [{ resourceCode: 'USER', actionCodes: ['VIEW_RESOURCE'] }] }, 99)).rejects.toThrow(BadRequestException);

        expect(dataSource.transaction).not.toHaveBeenCalled();
        expect(statementsRepo.save).not.toHaveBeenCalled();
      });

      describe('attachPolicyToRole', () => {
        beforeEach(() => {
          policiesRepo.findOne.mockResolvedValue({ id: 7, name: 'Catalogue readers' });
          rolePoliciesRepo.findOne.mockResolvedValue(null);
          // a policy written before this rule existed
          statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['VIEW_RESOURCE', 'VIEW_CUSTOMER'] }]);
        });

        it('refuses to attach a policy that lists a platform code to any role but SUPER_ADMIN, naming it — and attaches nothing', async () => {
          rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'FINANCE' });

          await expect(service.attachPolicyToRole(FINANCE, 7, 99)).rejects.toThrow(/VIEW_RESOURCE is a platform permission/);

          expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
          expect(auditService.record).not.toHaveBeenCalled();
        });

        it('a role merely NAMED like SUPER_ADMIN (a look-alike) gets no exception either', async () => {
          rolesRepo.findOne.mockResolvedValue({ id: LOOKALIKE, roleName: 'Super_Admin' });

          await expect(service.attachPolicyToRole(LOOKALIKE, 7, 99)).rejects.toThrow(BadRequestException);
        });

        it('attaches a policy of platform codes to SUPER_ADMIN — but not the business code (VIEW_CUSTOMER) that this one also lists', async () => {
          rolesRepo.findOne.mockResolvedValue({ id: SUPER_ADMIN, roleName: 'SUPER_ADMIN' });

          // the policy written before this rule existed also lists a business code: SUPER_ADMIN is the platform administrator and refuses it
          await expect(service.attachPolicyToRole(SUPER_ADMIN, 7, 99)).rejects.toThrow(/VIEW_CUSTOMER/);
          expect(rolePoliciesRepo.save).not.toHaveBeenCalled();

          statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['VIEW_RESOURCE', 'PLATFORM_ADMIN_VIEW'] }]);
          await service.attachPolicyToRole(SUPER_ADMIN, 7, 99);

          expect(rolePoliciesRepo.save).toHaveBeenCalledWith({ roleId: SUPER_ADMIN, policyId: 7 });
        });

        it('attaches a policy with business codes only to any role', async () => {
          rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'FINANCE' });
          statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['VIEW_CUSTOMER', 'TARIFF_VIEW', 'VIEW_USER'] }]);

          await service.attachPolicyToRole(FINANCE, 7, 99);

          expect(rolePoliciesRepo.save).toHaveBeenCalledWith({ roleId: FINANCE, policyId: 7 });
        });

        // The predefined business administrator role has exactly one policy — its system policy. Nothing is ever attached to it, or detached from it, by anyone.
        it('refuses to attach ANY policy to the predefined BUSINESS_ADMIN role — even for a policy of business codes', async () => {
          rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'BUSINESS_ADMIN' });
          statementsRepo.find.mockResolvedValue([{ effect: 'Allow', actions: ['VIEW_CUSTOMER'] }]);

          await expect(service.attachPolicyToRole(FINANCE, 7, 99)).rejects.toThrow(/BUSINESS_ADMIN is a system-managed role/);

          expect(rolePoliciesRepo.save).not.toHaveBeenCalled();
        });

        it('refuses to detach a policy from the predefined BUSINESS_ADMIN role — its essential permissions can never be removed', async () => {
          rolePoliciesRepo.findOne.mockResolvedValue({ roleId: FINANCE, policyId: 7 });
          rolesRepo.findOne.mockResolvedValue({ id: FINANCE, roleName: 'BUSINESS_ADMIN' });

          await expect(service.detachPolicyFromRole(FINANCE, 7, 99)).rejects.toThrow(/Cannot detach a policy from BUSINESS_ADMIN/);

          expect(rolePoliciesRepo.remove).not.toHaveBeenCalled();
        });
      });
    });

    describe('the resource catalogue', () => {
      it('offers no resource without an active action, and carries no reserved flag (the picker is bounded by scope on the server)', async () => {
        resourcesRepo.find.mockResolvedValue([
          { id: 10, code: 'USER', name: 'Users', displayOrder: 1 },
          { id: 11, code: 'POLICY', name: 'Policies', displayOrder: 26 },
          { id: 12, code: 'CUSTOMER', name: 'Customers', displayOrder: 11 },
        ]);
        actionsRepo.find.mockResolvedValue(['VIEW_USER', 'VIEW_POLICY'].map((code, index) => ({ id: index + 1, code, name: code, isActive: true })));

        const resources = await service.findAllResourcesWithActions();

        expect(resources.map((resource) => resource.code)).toEqual(['USER', 'POLICY']);
        expect(resources.some((resource) => 'reservedForSuperAdmin' in resource)).toBe(false);
      });
    });
  });
});
