import { ConflictException, ForbiddenException } from '@nestjs/common';
import { SYSTEM_ACTOR } from '../../common/security/actor';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { AccountInvitation } from '../account-invitation/entities/account-invitation.entity';
import { Attribute } from '../attribute/entities/attribute.entity';
import { Role } from '../role/entities/role.entity';
import { User } from '../user/entities/user.entity';
import { ChangeAdministratorEmailDto, CreateBusinessAdminDto, CreateSystemAdminDto, InitialSuperAdminDto } from './dto/setup.dto';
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
  /** The predefined SYSTEM_ADMIN role as the provisioning reports it (`permissionCount`: how many permissions its system policy grants). */
  systemAdminRole: { exists: boolean; systemManaged: boolean; roleId: number | null; holderCount: number; permissionCount: number };
  /** The account row the e-mail change locks and reads: whether it is still waiting to be set up. */
  account: { id: number; email: string; active: boolean; passwordHash: string | null } | null;
  /** The invitation row of that account. */
  invitation: { status: string } | null;
}

/** The system administrator every world starts with — ready and able to sign in — so a test about the BUSINESS administrator is about that alone; the system administrator's own tests replace it. */
const SYSTEM_ROLE_ID = 70;
const READY_SYSTEM_ROLE = { exists: true, systemManaged: true, roleId: SYSTEM_ROLE_ID, holderCount: 1, permissionCount: 120 };
const ACTIVE_SYSTEM_ADMIN = { id: 71, firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com', active: true };

function build(overrides: Partial<World> = {}) {
  const world: World = {
    superAdminRole: { id: 1, roleName: 'SUPER_ADMIN' },
    emailTaken: false,
    setupMarker: false,
    businessAdminRole: { exists: false, systemManaged: false, roleId: null, holderCount: 0 },
    systemAdminRole: READY_SYSTEM_ROLE,
    account: { id: 61, email: 'omar@example.com', active: false, passwordHash: null },
    invitation: null,
    ...overrides,
    // merged, not replaced: a test that names the business administrator's holders keeps the ready system administrator
    holders: { [SYSTEM_ROLE_ID]: [ACTIVE_SYSTEM_ADMIN], ...overrides.holders },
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
  const systemProvisioning = {
    status: jest.fn(async () => world.systemAdminRole),
    ensureSystemAdminRole: jest.fn(async () => ({
      state: 'synced',
      role: { id: SYSTEM_ROLE_ID, roleName: 'SYSTEM_ADMIN' },
      policy: { id: 72, name: 'SYSTEM_ADMIN Policy', isSystem: true },
      holderCount: 0,
      grantedCodeCount: 120,
      changed: false,
    })),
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
    systemProvisioning as never,
    users as never,
    userRoles as never,
    invitations as never,
    mail as never,
    health as never,
    audit as never,
  );
  return { service, world, tokens, provisioning, systemProvisioning, users, userRoles, invitations, audit, saved, attributeRepo, health, mail, userUpdate };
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

    // one read for both kinds of administrator: the business administrator's id, then the (ready, active) system administrator's
    expect(invitations.viewsForStaff).toHaveBeenCalledWith([61, ACTIVE_SYSTEM_ADMIN.id]);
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

// ── the initial SYSTEM_ADMIN ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const systemAdminDto = (over: Partial<CreateSystemAdminDto> = {}) => ({ firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com', ...over }) as CreateSystemAdminDto;

/** The state the initial setup starts from: the role is provisioned (the boot does it) and nobody holds it yet. */
const noSystemAdminYet = (over: Partial<World> = {}) =>
  build({ systemAdminRole: { ...READY_SYSTEM_ROLE, holderCount: 0 }, ...over, holders: { [SYSTEM_ROLE_ID]: [], ...over.holders } });

describe('SetupService — the first SYSTEM_ADMIN (SUPER_ADMIN)', () => {
  it('verifies the predefined role BEFORE the account exists, and gives the account THAT role — the request has no role field and none is trusted', async () => {
    const { service, systemProvisioning, invitations, users } = noSystemAdminYet();

    const result = await service.createSystemAdmin({ ...systemAdminDto(), roleIds: [1, 50], roleId: 50, policyIds: [9] } as never, principal);

    expect(systemProvisioning.ensureSystemAdminRole).toHaveBeenCalledWith({ actorId: 1 });
    const call = invitations.inviteStaff.mock.calls[0] as unknown as [Record<string, unknown>, unknown, { provisioning: boolean }];
    expect(call[0].roleIds).toEqual([SYSTEM_ROLE_ID]);
    expect(call[0]).not.toHaveProperty('roleId');
    expect(call[0]).not.toHaveProperty('policyIds');
    expect(call[2]).toEqual({ provisioning: true });
    expect(users.create).not.toHaveBeenCalled();
    // the role was checked first, the account made second
    expect(systemProvisioning.ensureSystemAdminRole.mock.invocationCallOrder[0]).toBeLessThan(invitations.inviteStaff.mock.invocationCallOrder[0]);
    expect(result).toMatchObject({ created: true, invited: true, role: 'SYSTEM_ADMIN', email: 'sara@example.com' });
  });

  it('with a temporary password: creates the account active with that ONE role, handed out by the system, and forces a change at the first sign-in (an installation with no e-mail)', async () => {
    const { service, users, invitations, audit } = noSystemAdminYet();

    const result = await service.createSystemAdmin(systemAdminDto({ password: STRONG }), principal);

    expect(invitations.inviteStaff).not.toHaveBeenCalled();
    expect(users.create).toHaveBeenCalledWith(
      expect.objectContaining({ roleIds: [SYSTEM_ROLE_ID], password: STRONG, active: true, mustChangePassword: true }),
      expect.objectContaining({ kind: 'system' }),
    );
    expect(result).toMatchObject({ created: true, invited: false, active: true, role: 'SYSTEM_ADMIN' });
    // the audit row names who did what — and never the password
    const entry = audit.record.mock.calls[0][0] as { moduleName: string; action: string; performedBy: number; newValue: Record<string, unknown> };
    expect(entry).toMatchObject({ moduleName: 'setup', action: 'SYSTEM_ADMIN_CREATED', performedBy: 1, newValue: expect.objectContaining({ email: 'sara@example.com', roleName: 'SYSTEM_ADMIN', invited: false }) });
    expect(JSON.stringify(entry)).not.toContain(STRONG);
    expect(JSON.stringify(entry)).not.toMatch(/password|token/i);
  });

  it('picks the person\'s details field by field — nothing else a request carries (active, a reporting manager, a role) reaches the account', async () => {
    const { service, users } = noSystemAdminYet();

    await service.createSystemAdmin({ ...systemAdminDto({ password: STRONG }), active: false, mustChangePassword: false, reportingManagerId: 4, roleIds: [1] } as never, principal);

    const payload = users.create.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).toMatchObject({ firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com', roleIds: [SYSTEM_ROLE_ID], active: true, mustChangePassword: true });
    expect(payload).not.toHaveProperty('reportingManagerId');
  });

  it('never asks the business provisioning for anything — the system administrator\'s role and the business administrator\'s are separate records', async () => {
    const { service, provisioning } = noSystemAdminYet();

    await service.createSystemAdmin(systemAdminDto(), principal);

    expect(provisioning.ensureBusinessAdminRole).not.toHaveBeenCalled();
  });

  it('is refused — and creates nothing — while a role of that name exists that is not system-managed: the role is never adopted', async () => {
    const { service, systemProvisioning, users, invitations, audit } = noSystemAdminYet();
    systemProvisioning.ensureSystemAdminRole.mockResolvedValueOnce({ state: 'needs-adoption', role: { id: 7, roleName: 'SYSTEM_ADMIN' }, policy: null, holderCount: 3, grantedCodeCount: 0, changed: false } as never);

    await expect(service.createSystemAdmin(systemAdminDto(), principal)).rejects.toMatchObject({ response: { code: 'SYSTEM_ADMIN_ROLE_UNAVAILABLE', holderCount: 3 } });
    expect(users.create).not.toHaveBeenCalled();
    expect(invitations.inviteStaff).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('has no way to ask for adoption: the provisioning is never told to adopt, whatever the request says', async () => {
    const { service, systemProvisioning } = noSystemAdminYet();

    await service.createSystemAdmin({ ...systemAdminDto(), adoptExistingRole: true } as never, principal);

    expect(systemProvisioning.ensureSystemAdminRole).toHaveBeenCalledWith({ actorId: 1 });
  });

  it.each([
    ['grants no permission yet', { state: 'synced', role: { id: SYSTEM_ROLE_ID, roleName: 'SYSTEM_ADMIN' }, policy: { id: 72 }, holderCount: 0, grantedCodeCount: 0, changed: false }],
    ['is missing altogether', { state: 'synced', role: { id: SYSTEM_ROLE_ID, roleName: 'SYSTEM_ADMIN' }, policy: null, holderCount: 0, grantedCodeCount: 0, changed: false }],
  ])('is refused — and creates nothing — while the system policy %s', async (_case, provisioned) => {
    const { service, systemProvisioning, users, invitations, audit } = noSystemAdminYet();
    systemProvisioning.ensureSystemAdminRole.mockResolvedValueOnce(provisioned as never);

    await expect(service.createSystemAdmin(systemAdminDto(), principal)).rejects.toMatchObject({ response: { code: 'SYSTEM_ADMIN_POLICY_INCOMPLETE' } });
    expect(users.create).not.toHaveBeenCalled();
    expect(invitations.inviteStaff).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('is retry-safe: the same address again (any letter case) returns the account and creates nothing twice', async () => {
    const { service, users, invitations, audit } = build({
      systemAdminRole: READY_SYSTEM_ROLE,
      holders: { [SYSTEM_ROLE_ID]: [{ id: 71, firstName: 'Sara', lastName: 'Haddad', email: 'Sara@Example.com', active: false }] },
    });

    const result = await service.createSystemAdmin(systemAdminDto(), principal);

    expect(result).toMatchObject({ id: 71, created: false, role: 'SYSTEM_ADMIN' });
    expect(users.create).not.toHaveBeenCalled();
    expect(invitations.inviteStaff).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('refuses a second, different system administrator through the setup — further ones are the super administrator\'s work under System users', async () => {
    const { service, users, invitations } = build();

    await expect(service.createSystemAdmin(systemAdminDto({ email: 'someone.else@example.com' }), principal)).rejects.toThrow(/already has a system administrator/);
    expect(users.create).not.toHaveBeenCalled();
    expect(invitations.inviteStaff).not.toHaveBeenCalled();
  });

  it('a taken e-mail address is refused by the account creation itself (409) — no audit row, nothing else written', async () => {
    const { service, users, audit } = noSystemAdminYet();
    users.create.mockRejectedValueOnce(new ConflictException('Email already exists'));

    await expect(service.createSystemAdmin(systemAdminDto({ password: STRONG }), principal)).rejects.toThrow('Email already exists');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('a failed invitation e-mail is not a failed creation: the account and its invitation exist and the result says how the delivery went', async () => {
    const { service, invitations } = noSystemAdminYet();
    invitations.inviteStaff.mockResolvedValueOnce({ sent: false, error: 'SMTP is not configured', user: { id: 71, firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com' } } as never);

    const result = await service.createSystemAdmin(systemAdminDto(), principal);

    expect(result).toMatchObject({ created: true, invited: true, active: false, delivery: expect.objectContaining({ sent: false }) });
  });
});

describe('SetupService — the system administrator in the overview and in the completion', () => {
  const READY_BUSINESS = {
    businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
    holders: { 50: [{ id: 60, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: true }] },
  };
  const systemAdmin = (active: boolean) => ({ id: 71, firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com', active });
  /** A ready business administrator and one system administrator, active or still waiting. */
  const withSystemAdmin = (active: boolean, over: Partial<World> = {}) =>
    build({ ...READY_BUSINESS, ...over, holders: { ...READY_BUSINESS.holders, [SYSTEM_ROLE_ID]: [systemAdmin(active)], ...over.holders } });
  /** A ready business administrator and no system administrator. */
  const withoutSystemAdmin = (over: Partial<World> = {}) =>
    build({ ...READY_BUSINESS, systemAdminRole: { ...READY_SYSTEM_ROLE, holderCount: 0 }, ...over, holders: { ...READY_BUSINESS.holders, [SYSTEM_ROLE_ID]: [], ...over.holders } });
  const sent = new Date('2026-11-20T08:00:00Z');
  const invitationOf = (status: string) => ({
    id: 6,
    principalType: 'staff',
    principalId: 71,
    email: 'sara@example.com',
    recipientName: 'Sara Haddad',
    status,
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
  });
  const stepOf = (overview: Awaited<ReturnType<SetupService['overview']>>) => overview.steps.find((entry) => entry.key === 'system-admin')!;

  it('a fresh installation: the system administrator step is open — the role is ready (the boot provisions it), the account is missing — and the setup cannot be completed', async () => {
    const { service } = withoutSystemAdmin();

    const overview = await service.overview();

    expect(stepOf(overview).status).toBe('action-required');
    expect(stepOf(overview).checks.map((check) => [check.key, check.status, check.required])).toEqual([
      ['systemAdminRole', 'ok', true],
      ['systemAdminAccount', 'action-required', true],
    ]);
    expect(overview.systemAdministrators).toEqual([]);
    expect(overview.canComplete).toBe(false);
    await expect(service.complete(principal)).rejects.toThrow(/cannot be completed yet/);
  });

  it('the steps run in order — the system administrator before the business administrator', async () => {
    const { service } = withSystemAdmin(true);
    expect((await service.overview()).steps.map((entry) => entry.key)).toEqual(['application', 'security', 'infrastructure', 'global-settings', 'system-admin', 'business-admin', 'review']);
  });

  it('an invitation that has not been accepted leaves the system administrator step open and the setup incomplete — pending, expired or cancelled alike', async () => {
    for (const status of ['PENDING', 'EXPIRED', 'CANCELLED']) {
      const { service, invitations } = withSystemAdmin(false, { setupMarker: true });
      invitations.viewsForStaff.mockResolvedValue(new Map([[71, invitationOf(status)]]));

      const overview = await service.overview();

      expect(stepOf(overview).status).toBe('action-required');
      expect(stepOf(overview).checks.find((check) => check.key === 'systemAdminAccount')).toMatchObject({ status: 'action-required', required: true, detail: 'awaiting-acceptance' });
      expect(overview.canComplete).toBe(false);
      // even a marker written earlier does not read as a finished setup
      expect(overview.completed).toBe(false);
    }
  });

  it('an active system administrator — accepted the invitation, or created with a temporary password — satisfies the step', async () => {
    const { service } = withSystemAdmin(true);

    const overview = await service.overview();

    expect(stepOf(overview).status).toBe('ok');
    expect(stepOf(overview).checks.find((check) => check.key === 'systemAdminAccount')).toMatchObject({ status: 'ok', detail: '1' });
    expect(overview.canComplete).toBe(true);
  });

  it.each([
    ['another role holds the name and is not system-managed', { exists: true, systemManaged: false, roleId: SYSTEM_ROLE_ID, holderCount: 2, permissionCount: 0 }, 'unmanaged-role', { holderCount: 2 }],
    ['the role\'s system policy grants nothing', { exists: true, systemManaged: true, roleId: SYSTEM_ROLE_ID, holderCount: 1, permissionCount: 0 }, 'no-permissions', null],
    ['the role does not exist yet', { exists: false, systemManaged: false, roleId: null, holderCount: 0, permissionCount: 0 }, null, null],
  ])('the role check is not satisfied when %s — the setup cannot be completed, whoever holds an account', async (_case, role, detail, blocked) => {
    const { service } = withSystemAdmin(true, { systemAdminRole: role });

    const overview = await service.overview();

    expect(stepOf(overview).checks.find((check) => check.key === 'systemAdminRole')).toMatchObject({ status: 'action-required', required: true, detail });
    expect(overview.systemAdminRoleBlocked).toEqual(blocked);
    expect(overview.canComplete).toBe(false);
  });

  it('a marker written before the system administrator step existed reads as incomplete until a system administrator can sign in — and complete again, with no second click, once one can', async () => {
    const legacy = withoutSystemAdmin({ setupMarker: true });
    expect((await legacy.service.overview()).completed).toBe(false);
    await expect(legacy.service.complete(principal)).rejects.toThrow(/cannot be completed yet/);

    const accepted = withSystemAdmin(true, { setupMarker: true });
    const overview = await accepted.service.overview();
    expect(overview.completed).toBe(true);
    expect(overview.systemAdministrators[0].active).toBe(true);
  });

  it('is complete only when BOTH administrators can sign in: an active business administrator alone is not enough, nor is an active system administrator alone', async () => {
    const onlySystem = build({ setupMarker: true });
    expect((await onlySystem.service.overview()).completed).toBe(false);

    const onlyBusiness = withoutSystemAdmin({ setupMarker: true });
    expect((await onlyBusiness.service.overview()).completed).toBe(false);

    const both = withSystemAdmin(true, { setupMarker: true });
    expect((await both.service.overview()).completed).toBe(true);
  });

  it('completes once both are done: writes the marker and audits how many of each', async () => {
    const { service, attributeRepo, audit } = withSystemAdmin(true);

    await service.complete(principal);

    expect(attributeRepo.update).toHaveBeenCalledWith({ key: 'INITIAL_SETUP_COMPLETED' }, { value: 'true' });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'SETUP_COMPLETED', performedBy: 1, newValue: { systemAdministrators: 1, businessAdministrators: 1 } }),
      expect.anything(),
    );
  });

  it('the overview lists the system administrators apart from the business administrators — each with its invitation (status and dates) and no token', async () => {
    const { service, invitations } = withSystemAdmin(false);
    invitations.viewsForStaff.mockResolvedValue(new Map([[71, invitationOf('PENDING')]]));

    const overview = await service.overview();

    expect(overview.systemAdministrators).toEqual([
      expect.objectContaining({ id: 71, active: false, invitation: expect.objectContaining({ status: 'PENDING', createdAt: sent, lastSentAt: sent, acceptedAt: null, invitedBy: 'Root Admin' }) }),
    ]);
    expect(overview.businessAdministrators.map((admin) => admin.id)).toEqual([60]);
    expect(JSON.stringify(overview)).not.toMatch(/token/i);
    expect(overview.systemAdministrators[0].invitation).not.toHaveProperty('principalId');
  });

  it('the business administrator\'s own check is untouched by the new step', async () => {
    const { service } = withSystemAdmin(true);
    const business = (await service.overview()).steps.find((entry) => entry.key === 'business-admin')!;
    expect(business.checks.map((check) => [check.key, check.status])).toEqual([
      ['businessAdminRole', 'ok'],
      ['businessAdminAccount', 'ok'],
    ]);
  });
});

describe('SetupService — the system administrator\'s invitation', () => {
  const pendingSystemAdmin = { id: 71, firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com', active: false };
  const businessAdmin = { id: 61, firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com', active: false };
  const world = () =>
    build({
      businessAdminRole: { exists: true, systemManaged: true, roleId: 50, holderCount: 1 },
      holders: { 50: [businessAdmin], [SYSTEM_ROLE_ID]: [pendingSystemAdmin] },
    });

  it('resend, cancel and re-issue reach only an account that holds SYSTEM_ADMIN — any other account, a business administrator\'s included, is a 404 and the invitation service is never asked', async () => {
    const { service, invitations } = world();
    for (const userId of [999, businessAdmin.id]) {
      await expect(service.resendSystemAdminInvitation(userId, principal)).rejects.toThrow(/not a system administrator/);
      await expect(service.cancelSystemAdminInvitation(userId, principal)).rejects.toThrow(/not a system administrator/);
      await expect(service.reissueSystemAdminInvitation(userId, principal)).rejects.toThrow(/not a system administrator/);
    }
    expect(invitations.resendForInitialAdministrator).not.toHaveBeenCalled();
    expect(invitations.cancelForInitialAdministrator).not.toHaveBeenCalled();
    expect(invitations.reissueForInitialAdministrator).not.toHaveBeenCalled();
  });

  it('and the other way round: the business routes refuse a system administrator\'s id', async () => {
    const { service, invitations } = world();
    await expect(service.resendBusinessAdminInvitation(pendingSystemAdmin.id, principal)).rejects.toThrow(/not a business administrator/);
    await expect(service.cancelBusinessAdminInvitation(pendingSystemAdmin.id, principal)).rejects.toThrow(/not a business administrator/);
    await expect(service.reissueBusinessAdminInvitation(pendingSystemAdmin.id, principal)).rejects.toThrow(/not a business administrator/);
    expect(invitations.resendForInitialAdministrator).not.toHaveBeenCalled();
  });

  it('hands the system administrator\'s own invitation to the invitation service, with the caller (who is checked there again)', async () => {
    const { service, invitations } = world();

    await service.resendSystemAdminInvitation(71, principal);
    await service.cancelSystemAdminInvitation(71, principal);
    await service.reissueSystemAdminInvitation(71, principal);

    expect(invitations.resendForInitialAdministrator).toHaveBeenCalledWith(71, principal);
    expect(invitations.cancelForInitialAdministrator).toHaveBeenCalledWith(71, principal);
    expect(invitations.reissueForInitialAdministrator).toHaveBeenCalledWith(71, principal);
  });

  describe('correcting the e-mail address after a cancellation', () => {
    const dto = (email: string) => ({ email }) as ChangeAdministratorEmailDto;
    const cancelled = () => {
      const state = world();
      state.world.account = { id: 71, email: 'sara@example.com', active: false, passwordHash: null };
      state.world.invitation = { status: 'CANCELLED' };
      return state;
    };

    it('changes only the address, and audits it under the system administrator\'s own setup action — who changed it, from what to what', async () => {
      const { service, userUpdate, audit } = cancelled();

      const result = await service.changeSystemAdminEmail(71, dto('sara.haddad@example.com'), principal);

      expect(result).toEqual({ id: 71, email: 'sara.haddad@example.com', changed: true });
      expect(userUpdate).toHaveBeenCalledTimes(1);
      expect(userUpdate).toHaveBeenCalledWith(71, { email: 'sara.haddad@example.com' });
      const entries = audit.record.mock.calls.map(([entry]) => entry as { moduleName: string; action: string; oldValue: unknown; newValue: unknown; performedBy: number });
      expect(entries).toEqual([
        expect.objectContaining({ moduleName: 'users', action: 'UPDATE', oldValue: { email: 'sara@example.com' }, newValue: { email: 'sara.haddad@example.com' }, performedBy: 1 }),
        expect.objectContaining({ moduleName: 'setup', action: 'SYSTEM_ADMIN_EMAIL_CHANGED', oldValue: { email: 'sara@example.com' }, newValue: { email: 'sara.haddad@example.com' }, performedBy: 1 }),
      ]);
      expect(JSON.stringify(entries)).not.toMatch(/password|token/i);
    });

    it.each(['PENDING', 'EXPIRED', 'ACCEPTED'])('refuses while the invitation is %s — only a cancelled one lets the address change', async (status) => {
      const { service, world: state, userUpdate } = cancelled();
      state.invitation = { status };
      await expect(service.changeSystemAdminEmail(71, dto('new@example.com'), principal)).rejects.toThrow(/after the invitation has been cancelled/);
      expect(userUpdate).not.toHaveBeenCalled();
    });

    it('refuses an address another account already holds', async () => {
      const { service, world: state, userUpdate } = cancelled();
      state.emailTaken = true;
      await expect(service.changeSystemAdminEmail(71, dto('taken@example.com'), principal)).rejects.toThrow('Email already exists');
      expect(userUpdate).not.toHaveBeenCalled();
    });

    it('reaches only a system administrator, and only for a super administrator', async () => {
      const { service, userUpdate } = cancelled();
      // a business administrator's account is not a system administrator's
      await expect(service.changeSystemAdminEmail(businessAdmin.id, dto('new@example.com'), principal)).rejects.toThrow(/not a system administrator/);
      // neither a business administrator nor a system administrator may change it
      for (const roleName of ['BUSINESS_ADMIN', 'SYSTEM_ADMIN']) {
        const caller: AuthenticatedUser = { ...principal, roleName, roleNames: [roleName] };
        await expect(service.changeSystemAdminEmail(71, dto('new@example.com'), caller)).rejects.toBeInstanceOf(ForbiddenException);
      }
      expect(userUpdate).not.toHaveBeenCalled();
    });
  });
});
