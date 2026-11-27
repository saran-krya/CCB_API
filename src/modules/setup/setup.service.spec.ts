import { ConflictException, ForbiddenException } from '@nestjs/common';
import { SYSTEM_ACTOR } from '../../common/security/actor';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AccountInvitation } from '../account-invitation/entities/account-invitation.entity';
import { Attribute } from '../attribute/entities/attribute.entity';
import { Role } from '../role/entities/role.entity';
import { User } from '../user/entities/user.entity';
import { ChangeAdministratorEmailDto, CreateBusinessAdminDto, InitialSuperAdminDto } from './dto/setup.dto';
import { SetupService } from './setup.service';

// The released-holder rename needs the real metadata of a database connection; here it is just recorded.
jest.mock('../../common/utils/release-soft-deleted-unique', () => ({ releaseSoftDeletedUnique: jest.fn(async () => 0) }));

const STRONG = 'A-Long-Initial-Passw0rd!';
const principal: AuthenticatedUser = { sub: 1, email: 'root@example.com', roleId: 1, roleName: 'SUPER_ADMIN', roleIds: [1], roleNames: ['SUPER_ADMIN'], type: 'staff' };

interface World {
  /** Accounts that hold a role, by role id. */
  holders: Record<number, Array<{ id: number; firstName: string; lastName: string; email: string; active: boolean }>>;
  superAdminRole: { id: number; roleName: string } | null;
  emailTaken: boolean;
  setupMarker: boolean;
  businessAdminRole: { exists: boolean; systemManaged: boolean; roleId: number | null; holderCount: number };
  /** The account row the e-mail change locks and reads: whether it is still waiting to be set up. */
  account: { id: number; email: string; active: boolean; passwordHash: string | null } | null;
  /** The invitation row of that account. */
  invitation: { status: string } | null;
}

function build(overrides: Partial<World> = {}) {
  const world: World = {
    superAdminRole: { id: 1, roleName: 'SUPER_ADMIN' },
    emailTaken: false,
    setupMarker: false,
    businessAdminRole: { exists: false, systemManaged: false, roleId: null, holderCount: 0 },
    account: { id: 61, email: 'omar@example.com', active: false, passwordHash: null },
    invitation: null,
    ...overrides,
    holders: { ...overrides.holders },
  };
  const userUpdate = jest.fn(async (_id: number, _values: object) => ({ affected: 1 }));
  const saved: any[] = [];
  const queryFor = () => {
    let roleId = 0;
    const qb: any = {
      innerJoin: () => qb,
      where: (_sql: string, params: { roleId: number }) => {
        roleId = params.roleId;
        return qb;
      },
      orderBy: () => qb,
      getCount: async () => (world.holders[roleId] ?? []).length,
      getMany: async () => world.holders[roleId] ?? [],
    };
    return qb;
  };
  const attributeRepo = {
    findOne: jest.fn(async () => ({ value: world.setupMarker ? 'true' : 'false' })),
    update: jest.fn(async () => ({ affected: 1 })),
    count: jest.fn(async () => 0),
  };
  const manager: any = {
    createQueryBuilder: () => queryFor(),
    getRepository: (entity: unknown) => {
      if (entity === Role) {
        return {
          find: async () => (world.superAdminRole ? [world.superAdminRole] : []),
          findOne: async () => world.superAdminRole,
        };
      }
      if (entity === User) {
        return {
          findOne: async () => (world.emailTaken ? { id: 99 } : null),
          update: userUpdate,
          // the locked read of the account the e-mail change makes (addSelect → where → setLock → getOne)
          createQueryBuilder: () => {
            const account: any = { addSelect: () => account, where: () => account, setLock: () => account, getOne: async () => world.account };
            return account;
          },
          create: (data: object) => ({ ...data }),
          save: async (data: object) => {
            const row = { ...data, id: 41 };
            saved.push(row);
            return row;
          },
        };
      }
      if (entity === Attribute) return attributeRepo;
      if (entity === AccountInvitation) return { findOne: async () => world.invitation };
      return { count: async () => 0, findOne: async () => null };
    },
  };
  const dataSource = {
    manager,
    transaction: async (work: (m: unknown) => unknown) => work(manager),
    getRepository: (entity: unknown) => manager.getRepository(entity),
  };
  const tokens = { verify: jest.fn().mockReturnValue(true), consume: jest.fn(), announce: jest.fn() };
  const provisioning = {
    status: jest.fn(async () => world.businessAdminRole),
    ensureBusinessAdminRole: jest.fn(async () => ({ state: 'created', role: { id: 50, roleName: 'BUSINESS_ADMIN' }, holderCount: 0 })),
  };
  const users = { create: jest.fn(async (dto: any) => ({ id: 60, firstName: dto.firstName, lastName: dto.lastName, email: dto.email })) };
  const userRoles = { addRolesToUser: jest.fn().mockResolvedValue([]) };
  const invitations = {
    inviteStaff: jest.fn(async (dto: any) => ({ sent: true, user: { id: 61, firstName: dto.firstName, lastName: dto.lastName, email: dto.email } })),
    // the invitation of each administrator, by account id (none by default: an account created with a temporary password has no invitation)
    viewsForStaff: jest.fn(async (_ids: readonly number[]) => new Map<number, any>()),
    resendForInitialAdministrator: jest.fn(async () => ({ invitation: { status: 'PENDING' }, delivery: { sent: true } })),
    cancelForInitialAdministrator: jest.fn(async () => ({ status: 'CANCELLED' })),
    reissueForInitialAdministrator: jest.fn(async () => ({ invitation: { status: 'PENDING' }, delivery: { sent: true } })),
  };
  const mail = { isConfigured: jest.fn().mockReturnValue(true) };
  const health = { check: jest.fn().mockResolvedValue({ database: { status: 'up', serverVersion: '8.0' }, redis: { status: 'up' }, api: { environment: 'test' } }) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new SetupService(
    dataSource as never,
    tokens as never,
    provisioning as never,
    users as never,
    userRoles as never,
    invitations as never,
    mail as never,
    health as never,
    audit as never,
  );
  return { service, world, tokens, provisioning, users, userRoles, invitations, audit, saved, attributeRepo, health, mail, userUpdate };
}

const firstAdmin = (over: Partial<InitialSuperAdminDto> = {}) =>
  ({ setupToken: 'a-valid-setup-token-123', firstName: 'Mona', lastName: 'Saleh', email: 'mona@example.com', password: STRONG, ...over }) as InitialSuperAdminDto;
const businessAdminDto = (over: Partial<CreateBusinessAdminDto> = {}) => ({ firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', ...over }) as CreateBusinessAdminDto;

describe('SetupService — the first SUPER_ADMIN (public, token-gated)', () => {
  it('refuses a wrong token before touching anything, with an answer that does not say why', async () => {
    const { service, tokens, saved, audit } = build();
    tokens.verify.mockReturnValue(false);

    await expect(service.createInitialSuperAdmin(firstAdmin())).rejects.toThrow(new ForbiddenException('The setup token is not valid.'));

    expect(saved).toEqual([]);
    expect(audit.record).not.toHaveBeenCalled();
    expect(tokens.consume).not.toHaveBeenCalled();
  });

  it('refuses a weak password under the usual policy', async () => {
    const { service, saved } = build();

    await expect(service.createInitialSuperAdmin(firstAdmin({ password: 'short' }))).rejects.toBeInstanceOf(ConflictException);
    expect(saved).toEqual([]);
  });

  it('is closed for good once ANY SUPER_ADMIN exists (active or not) — and the token is not spent by the refusal', async () => {
    const { service, tokens, saved } = build({ holders: { 1: [{ id: 3, firstName: 'A', lastName: 'B', email: 'a@b.c', active: false }] } });

    // the same 403 as a wrong token — the database (not a process's memory) says setup is closed, so every API process answers alike, and nothing says which of the two it was
    await expect(service.createInitialSuperAdmin(firstAdmin())).rejects.toThrow('The setup token is not valid.');
    expect(saved).toEqual([]);
    expect(tokens.consume).not.toHaveBeenCalled();
  });

  it('refuses when the SUPER_ADMIN role does not exist yet, and when the e-mail address is taken', async () => {
    await expect(build({ superAdminRole: null }).service.createInitialSuperAdmin(firstAdmin())).rejects.toThrow(/role does not exist yet/);
    await expect(build({ emailTaken: true }).service.createInitialSuperAdmin(firstAdmin())).rejects.toThrow(/already exists/);
  });

  it('creates the account active with the password the person chose (hashed, nothing to change), assigns SUPER_ADMIN as the system, audits it and spends the token', async () => {
    const { service, saved, userRoles, audit, tokens } = build();

    const result = await service.createInitialSuperAdmin(firstAdmin());

    expect(result).toEqual({ id: 41, email: 'mona@example.com' });
    expect(saved[0]).toMatchObject({ firstName: 'Mona', active: true, mustChangePassword: false });
    expect(saved[0].passwordHash).toMatch(/^\$2[aby]\$/);
    expect(saved[0].passwordHash).not.toContain(STRONG);
    expect(userRoles.addRolesToUser).toHaveBeenCalledWith(41, [1], expect.anything(), SYSTEM_ACTOR);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: 'setup', action: 'INITIAL_SUPER_ADMIN_CREATED', entityId: 41 }), expect.anything());
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(STRONG);
    expect(tokens.consume).toHaveBeenCalledTimes(1);
  });
});

describe('SetupService — the first BUSINESS_ADMIN (SUPER_ADMIN)', () => {
  it('provisions the predefined role itself and gives the account THAT role — the request has no role field and none is trusted', async () => {
    const { service, provisioning, invitations, users } = build();

    const result = await service.createBusinessAdmin({ ...businessAdminDto(), roleIds: [1] } as never, principal);

    expect(provisioning.ensureBusinessAdminRole).toHaveBeenCalledWith({ adoptExisting: false, actorId: 1 });
    const call = invitations.inviteStaff.mock.calls[0] as unknown as [{ roleIds: number[] }];
    expect(call[0].roleIds).toEqual([50]);
    expect(users.create).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: true, invited: true, role: 'BUSINESS_ADMIN', email: 'omar@example.com' });
  });

  it('with a temporary password: creates the account active, with that role, and forces a change at the first sign-in (an installation with no e-mail)', async () => {
    const { service, users, invitations } = build();

    await service.createBusinessAdmin(businessAdminDto({ password: STRONG }), principal);

    expect(invitations.inviteStaff).not.toHaveBeenCalled();
    // The BUSINESS_ADMIN role is handed out by the SYSTEM (provisioning) on the super administrator's behalf — the setup route itself is @Roles(SUPER_ADMIN): the owner never approves, so it could not
    // pass the assignment boundary for a role that holds the business approvals, and no role field of the request is trusted.
    expect(users.create).toHaveBeenCalledWith(expect.objectContaining({ roleIds: [50], password: STRONG, active: true, mustChangePassword: true }), expect.objectContaining({ kind: 'system' }));
  });

  it('needs the super administrator\'s confirmation before it adopts a pre-existing, unmanaged role of that name', async () => {
    const { service, provisioning, users, invitations } = build();
    provisioning.ensureBusinessAdminRole.mockResolvedValueOnce({ state: 'needs-adoption', role: { id: 7, roleName: 'BUSINESS_ADMIN' }, holderCount: 3 } as never);

    await expect(service.createBusinessAdmin(businessAdminDto(), principal)).rejects.toMatchObject({ response: { code: 'BUSINESS_ADMIN_ROLE_NEEDS_ADOPTION', holderCount: 3 } });
    expect(users.create).not.toHaveBeenCalled();
    expect(invitations.inviteStaff).not.toHaveBeenCalled();
  });

  it('passes the confirmation through to the provisioning', async () => {
    const { service, provisioning } = build();

    await service.createBusinessAdmin(businessAdminDto({ adoptExistingRole: true }), principal);

    expect(provisioning.ensureBusinessAdminRole).toHaveBeenCalledWith({ adoptExisting: true, actorId: 1 });
  });

  it('is retry-safe: the same address again returns the account and creates nothing twice', async () => {
    const { service, users, invitations } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'Omar@Example.com', active: false }] },
    });

    const result = await service.createBusinessAdmin(businessAdminDto(), principal);

    expect(result).toMatchObject({ id: 60, created: false });
    expect(users.create).not.toHaveBeenCalled();
    expect(invitations.inviteStaff).not.toHaveBeenCalled();
  });

  it('refuses a second, different business administrator through the setup — further ones are the business administrator\'s own business', async () => {
    const { service, users } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: true }] },
    });

    await expect(service.createBusinessAdmin(businessAdminDto({ email: 'someone.else@example.com' }), principal)).rejects.toThrow(/already has a business administrator/);
    expect(users.create).not.toHaveBeenCalled();
  });
});

describe('SetupService — overview and completion', () => {
  it('cannot complete while the business administrator is missing, and says which required step is open', async () => {
    const { service } = build();

    const overview = await service.overview();

    expect(overview.canComplete).toBe(false);
    const businessStep = overview.steps.find((step) => step.key === 'business-admin')!;
    expect(businessStep.status).toBe('action-required');
    expect(businessStep.checks.map((check) => [check.key, check.status])).toEqual([
      ['businessAdminRole', 'action-required'],
      ['businessAdminAccount', 'action-required'],
    ]);
    await expect(service.complete(principal)).rejects.toThrow(/cannot be completed yet/);
  });

  it('optional pieces (SMTP, Redis) are warnings and never block completion', async () => {
    const { service, mail, health } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: true }] },
    });
    mail.isConfigured.mockReturnValue(false);
    health.check.mockResolvedValue({ database: { status: 'up', serverVersion: '8.0' }, redis: { status: 'down' }, api: { environment: 'test' } });

    const overview = await service.overview();

    expect(overview.steps.find((step) => step.key === 'infrastructure')!.status).toBe('warning');
    expect(overview.canComplete).toBe(true);
  });

  it('a database that is down blocks completion', async () => {
    const { service, health } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: true }] },
    });
    health.check.mockResolvedValue({ database: { status: 'down', serverVersion: null }, redis: { status: 'up' }, api: { environment: 'test' } });

    expect((await service.overview()).canComplete).toBe(false);
  });

  it('completes once every required step is done: writes the marker, audits it, and is idempotent', async () => {
    const { service, world, attributeRepo, audit } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: true }] },
    });

    await service.complete(principal);

    expect(attributeRepo.update).toHaveBeenCalledWith({ key: 'INITIAL_SETUP_COMPLETED' }, { value: 'true' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'SETUP_COMPLETED', performedBy: 1 }), expect.anything());

    world.setupMarker = true;
    attributeRepo.update.mockClear();
    const again = await service.complete(principal);
    expect(again.completed).toBe(true);
    expect(attributeRepo.update).not.toHaveBeenCalled();
  });

  /** General Settings are in place (the database is up) and the business administrator can sign in — the whole of what the setup requires. */
  const readyBusiness = () => ({
    businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
    holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: true }] },
  });

  describe('system administrators are not part of the setup', () => {
    it('the overview has no system-administrator step, list or role warning — only the platform checks, the e-mail check and the business administrator', async () => {
      const { service } = build(readyBusiness());

      const overview = await service.overview();

      expect(overview.steps.map((step) => step.key)).toEqual(['application', 'security', 'infrastructure', 'global-settings', 'business-admin', 'review']);
      expect(overview).not.toHaveProperty('systemAdministrators');
      expect(overview).not.toHaveProperty('systemAdminRoleBlocked');
      const checkKeys = overview.steps.flatMap((step) => step.checks.map((check) => check.key));
      expect(checkKeys.filter((key) => /system/i.test(key))).toEqual([]);
    });

    it('completes with an active business administrator and NO system administrator at all: the marker is written and the setup then reads complete', async () => {
      const { service, world, attributeRepo, audit } = build(readyBusiness());
      expect((await service.overview()).canComplete).toBe(true);

      await service.complete(principal);

      expect(attributeRepo.update).toHaveBeenCalledWith({ key: 'INITIAL_SETUP_COMPLETED' }, { value: 'true' });
      // what the audit row records of the administrators: the business administrators only
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'SETUP_COMPLETED', newValue: { businessAdministrators: 1 } }), expect.anything());
      world.setupMarker = true;
      expect((await service.overview()).completed).toBe(true);
    });

    it('a marker written earlier reads complete again once an active business administrator exists — an installation the old system-administrator step held open is released', async () => {
      const { service } = build({ ...readyBusiness(), setupMarker: true });

      expect((await service.overview()).completed).toBe(true);
    });

    it('the one requirement left is still enforced: without an active business administrator the setup is open, marker or not', async () => {
      const { service } = build({ setupMarker: true });

      const overview = await service.overview();

      expect(overview.completed).toBe(false);
      expect(overview.canComplete).toBe(false);
    });
  });

  describe('the e-mail server is optional', () => {
    it('a missing SMTP server is a warning on a check that is not required', async () => {
      const { service, mail } = build(readyBusiness());
      mail.isConfigured.mockReturnValue(false);

      const smtp = (await service.overview()).steps.find((step) => step.key === 'infrastructure')!.checks.find((check) => check.key === 'smtp')!;

      expect(smtp).toMatchObject({ status: 'warning', required: false });
    });

    it('completes, and then reads complete, with no e-mail server configured', async () => {
      const { service, world, mail, attributeRepo } = build(readyBusiness());
      mail.isConfigured.mockReturnValue(false);

      await expect(service.complete(principal)).resolves.toBeDefined();
      expect(attributeRepo.update).toHaveBeenCalledWith({ key: 'INITIAL_SETUP_COMPLETED' }, { value: 'true' });

      world.setupMarker = true;
      const overview = await service.overview();
      expect(overview.completed).toBe(true);
      expect(overview.steps.find((step) => step.key === 'infrastructure')!.status).toBe('warning');
    });
  });
});

describe('SetupService — the first BUSINESS_ADMIN\'s invitation', () => {
  const pendingAdmin = { id: 61, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: false };
  const withPendingAdmin = () =>
    build({ businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 }, holders: { 50: [pendingAdmin] } });
  const sent = new Date('2026-11-20T08:00:00Z');
  const view = (over: Record<string, unknown> = {}) => ({
    id: 5,
    principalType: 'staff',
    principalId: 61,
    email: 'omar@example.com',
    recipientName: 'Omar Nasser',
    status: 'PENDING',
    expiresAt: new Date('2026-11-21T08:00:00Z'),
    createdAt: sent,
    lastSentAt: sent,
    sentCount: 1,
    sendStatus: 'SENT',
    lastSendError: null,
    invitedBy: 'Root Admin',
    acceptedAt: null,
    cancelledAt: null,
    cancelReason: null,
    ...over,
  });

  it('the overview carries each administrator\'s invitation (status and dates) — and no token', async () => {
    const { service, invitations } = withPendingAdmin();
    invitations.viewsForStaff.mockResolvedValue(new Map([[61, view()]]));

    const overview = await service.overview();

    // one read for the administrators the page lists — the business administrator's id, and no one else's
    expect(invitations.viewsForStaff).toHaveBeenCalledWith([61]);
    expect(overview.businessAdministrators).toEqual([
      expect.objectContaining({
        id: 61,
        active: false,
        invitation: expect.objectContaining({ status: 'PENDING', createdAt: sent, lastSentAt: sent, acceptedAt: null, invitedBy: 'Root Admin' }),
      }),
    ]);
    const json = JSON.stringify(overview);
    expect(json).not.toMatch(/token/i);
    // the invitation row's internals are not passed on
    expect(overview.businessAdministrators[0].invitation).not.toHaveProperty('principalId');
  });

  it('an administrator created with a temporary password has no invitation (null)', async () => {
    const { service } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ ...pendingAdmin, active: true }] },
    });
    expect((await service.overview()).businessAdministrators[0].invitation).toBeNull();
  });

  it('an invitation that has not been accepted leaves the business administrator step open and the setup incomplete — pending, expired or cancelled alike', async () => {
    for (const status of ['PENDING', 'EXPIRED', 'CANCELLED']) {
      const { service, invitations } = withPendingAdmin();
      invitations.viewsForStaff.mockResolvedValue(new Map([[61, view({ status })]]));
      const overview = await service.overview();
      const step = overview.steps.find((entry) => entry.key === 'business-admin')!;
      expect(step.status).toBe('action-required');
      expect(step.checks.find((check) => check.key === 'businessAdminAccount')).toMatchObject({ status: 'action-required', required: true, detail: 'awaiting-acceptance' });
      expect(overview.canComplete).toBe(false);
      expect(overview.completed).toBe(false);
    }
  });

  it('cannot be completed while the administrator has not accepted — and says the step is open', async () => {
    const { service, attributeRepo } = withPendingAdmin();
    await expect(service.complete(principal)).rejects.toThrow(/cannot be completed yet/);
    expect(attributeRepo.update).not.toHaveBeenCalled();
  });

  it('a setup marked complete while the administrator was still pending (or one cancelled since) reads as incomplete, and complete again — with no second click — once an administrator is active', async () => {
    const pending = build({
      setupMarker: true,
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [pendingAdmin] },
    });
    expect((await pending.service.overview()).completed).toBe(false);
    await expect(pending.service.complete(principal)).rejects.toThrow(/cannot be completed yet/);

    const accepted = build({
      setupMarker: true,
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ ...pendingAdmin, active: true }] },
    });
    const overview = await accepted.service.overview();
    expect(overview.completed).toBe(true);
    expect(overview.businessAdministrators[0].active).toBe(true);
  });

  it('an active administrator — accepted the invitation, or created with a temporary password — satisfies the step', async () => {
    const { service } = build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [{ ...pendingAdmin, active: true }] },
    });
    const overview = await service.overview();
    const step = overview.steps.find((entry) => entry.key === 'business-admin')!;
    expect(step.status).toBe('ok');
    expect(step.checks.find((check) => check.key === 'businessAdminAccount')).toMatchObject({ status: 'ok', detail: '1' });
    expect(overview.canComplete).toBe(true);
  });

  it('resend, cancel and re-issue reach only an account that holds BUSINESS_ADMIN — any other account is a 404 and the invitation service is never asked', async () => {
    const { service, invitations } = withPendingAdmin();
    await expect(service.resendBusinessAdminInvitation(999, principal)).rejects.toThrow(/not a business administrator/);
    await expect(service.cancelBusinessAdminInvitation(999, principal)).rejects.toThrow(/not a business administrator/);
    await expect(service.reissueBusinessAdminInvitation(999, principal)).rejects.toThrow(/not a business administrator/);
    expect(invitations.resendForInitialAdministrator).not.toHaveBeenCalled();
    expect(invitations.cancelForInitialAdministrator).not.toHaveBeenCalled();
    expect(invitations.reissueForInitialAdministrator).not.toHaveBeenCalled();
  });

  describe('correcting the e-mail address after a cancellation', () => {
    const dto = (email: string) => ({ email }) as ChangeAdministratorEmailDto;
    const cancelled = () => withPendingAdmin();

    it('changes only the address — of an account still waiting to be set up, whose invitation is cancelled — and audits who changed it, from what to what', async () => {
      const { service, world, userUpdate, audit } = cancelled();
      world.invitation = { status: 'CANCELLED' };

      const result = await service.changeBusinessAdminEmail(61, dto('omar.nasser@example.com'), principal);

      expect(result).toEqual({ id: 61, email: 'omar.nasser@example.com', changed: true });
      expect(userUpdate).toHaveBeenCalledTimes(1);
      expect(userUpdate).toHaveBeenCalledWith(61, { email: 'omar.nasser@example.com' });
      const entries = audit.record.mock.calls.map(([entry]) => entry as { moduleName: string; action: string; oldValue: unknown; newValue: unknown; performedBy: number });
      expect(entries).toEqual([
        expect.objectContaining({ moduleName: 'users', action: 'UPDATE', oldValue: { email: 'omar@example.com' }, newValue: { email: 'omar.nasser@example.com' }, performedBy: 1 }),
        expect.objectContaining({ moduleName: 'setup', action: 'BUSINESS_ADMIN_EMAIL_CHANGED', oldValue: { email: 'omar@example.com' }, newValue: { email: 'omar.nasser@example.com' }, performedBy: 1 }),
      ]);
      expect(JSON.stringify(entries)).not.toMatch(/password|token/i);
    });

    it.each(['PENDING', 'EXPIRED', 'ACCEPTED'])('refuses while the invitation is %s — only a cancelled one lets the address change', async (status) => {
      const { service, world, userUpdate } = cancelled();
      world.invitation = { status };
      await expect(service.changeBusinessAdminEmail(61, dto('new@example.com'), principal)).rejects.toThrow(/after the invitation has been cancelled/);
      expect(userUpdate).not.toHaveBeenCalled();
    });

    it('refuses an account with no invitation at all', async () => {
      const { service, userUpdate } = cancelled();
      await expect(service.changeBusinessAdminEmail(61, dto('new@example.com'), principal)).rejects.toThrow(/after the invitation has been cancelled/);
      expect(userUpdate).not.toHaveBeenCalled();
    });

    it('refuses an account that was already set up (active, or with a password) — its address is the person\'s own', async () => {
      for (const account of [
        { id: 61, email: 'omar@example.com', active: true, passwordHash: null },
        { id: 61, email: 'omar@example.com', active: false, passwordHash: '$2b$12$hash' },
      ]) {
        const { service, world, userUpdate } = cancelled();
        world.invitation = { status: 'CANCELLED' };
        world.account = account;
        await expect(service.changeBusinessAdminEmail(61, dto('new@example.com'), principal)).rejects.toThrow(/already been set up/);
        expect(userUpdate).not.toHaveBeenCalled();
      }
    });

    it('refuses an address another account already holds', async () => {
      const { service, world, userUpdate } = cancelled();
      world.invitation = { status: 'CANCELLED' };
      world.emailTaken = true;
      await expect(service.changeBusinessAdminEmail(61, dto('taken@example.com'), principal)).rejects.toThrow('Email already exists');
      expect(userUpdate).not.toHaveBeenCalled();
    });

    it('the same address again (any letter case) changes and audits nothing', async () => {
      const { service, world, userUpdate, audit } = cancelled();
      world.invitation = { status: 'CANCELLED' };
      await expect(service.changeBusinessAdminEmail(61, dto(' OMAR@example.com '), principal)).resolves.toEqual({ id: 61, email: 'omar@example.com', changed: false });
      expect(userUpdate).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('reaches only a business administrator, and only for a super administrator', async () => {
      const { service, world, userUpdate } = cancelled();
      world.invitation = { status: 'CANCELLED' };
      await expect(service.changeBusinessAdminEmail(999, dto('new@example.com'), principal)).rejects.toThrow(/not a business administrator/);
      const businessAdmin: AuthenticatedUser = { ...principal, roleName: 'BUSINESS_ADMIN', roleNames: ['BUSINESS_ADMIN'] };
      await expect(service.changeBusinessAdminEmail(61, dto('new@example.com'), businessAdmin)).rejects.toBeInstanceOf(ForbiddenException);
      expect(userUpdate).not.toHaveBeenCalled();
    });
  });

  it('hands the business administrator\'s own invitation to the invitation service, with the caller (who is checked there again)', async () => {
    const { service, invitations } = withPendingAdmin();

    await service.resendBusinessAdminInvitation(61, principal);
    await service.cancelBusinessAdminInvitation(61, principal);
    await service.reissueBusinessAdminInvitation(61, principal);

    expect(invitations.resendForInitialAdministrator).toHaveBeenCalledWith(61, principal);
    expect(invitations.cancelForInitialAdministrator).toHaveBeenCalledWith(61, principal);
    expect(invitations.reissueForInitialAdministrator).toHaveBeenCalledWith(61, principal);
  });
});
