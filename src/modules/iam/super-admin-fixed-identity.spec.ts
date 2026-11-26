import { NotFoundException } from '@nestjs/common';
import { Actor, SYSTEM_ACTOR } from '../../common/security/actor';
import { PolicyAccessService } from './policy-access.service';

/**
 * The SUPER_ADMIN is the installation's ONE fixed top-level administrator: a predefined identity whose permissions the application enforces itself (the resolver's exact-name rule and the system
 * policy synced from the catalogue on every start) — NOT an ordinary role or policy that IAM management lists, opens, attaches to or detaches from (docs/PLATFORM_RBAC.md). For a signed-in user — a
 * super administrator included — the SUPER_ADMIN role and its system policy do not exist in role / policy management; only the system (boot-time provisioning) reaches them.
 * Pure unit tests: every dependency is a small fake; no database.
 */
describe('the SUPER_ADMIN is a fixed identity — the policy access layer', () => {
  const OWNER_POLICY_ID = 1;
  const ORDINARY_POLICY_ID = 2;
  const OWNER_ROLE_ID = 10;
  const BUSINESS_ROLE_ID = 11;

  const user = (roleNames: string[], extra: Partial<Extract<Actor, { kind: 'user' }>> = {}): Actor => ({ kind: 'user', id: 7, roleNames, ...extra });
  const superAdmin = user(['SUPER_ADMIN']);
  const systemAdmin = user(['SYSTEM_ADMIN'], { platform: true });
  const businessAdmin = user(['BUSINESS_ADMIN']);

  const rows = new Map<number, { id: number; roleName: string }>([
    [OWNER_ROLE_ID, { id: OWNER_ROLE_ID, roleName: 'SUPER_ADMIN' }],
    [BUSINESS_ROLE_ID, { id: BUSINESS_ROLE_ID, roleName: 'Finance Officer' }],
  ]);
  let service: PolicyAccessService;

  beforeEach(() => {
    const iam = { isOwnerPolicyId: jest.fn(async (id: number) => id === OWNER_POLICY_ID) };
    const rolesRepo = { findOne: jest.fn(async ({ where }: { where: { id: number } }) => rows.get(where.id) ?? null) };
    service = new PolicyAccessService(iam as never, {} as never, rolesRepo as never);
  });

  describe('the owner\'s system policy ("SUPER_ADMIN Policy")', () => {
    it.each([
      ['a super administrator', superAdmin],
      ['a system administrator', systemAdmin],
      ['a business administrator', businessAdmin],
    ])('is not found by %s — it is not a policy IAM manages', async (_label, actor) => {
      await expect(service.assertPolicyVisibleTo(actor, OWNER_POLICY_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('is reachable by the system alone (boot-time provisioning)', async () => {
      await expect(service.assertPolicyVisibleTo(SYSTEM_ACTOR, OWNER_POLICY_ID)).resolves.toBeUndefined();
    });

    it('an ordinary policy is unaffected', async () => {
      for (const actor of [superAdmin, systemAdmin, businessAdmin]) await expect(service.assertPolicyVisibleTo(actor, ORDINARY_POLICY_ID)).resolves.toBeUndefined();
    });
  });

  describe('the SUPER_ADMIN role', () => {
    it.each([
      ['a super administrator', superAdmin],
      ['a system administrator', systemAdmin],
      ['a business administrator', businessAdmin],
    ])('is not found by %s — nothing attaches to it, nothing detaches from it, no policy list is shown for it', async (_label, actor) => {
      await expect(service.loadRoleFor(actor, OWNER_ROLE_ID)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('is reachable by the system alone', async () => {
      await expect(service.loadRoleFor(SYSTEM_ACTOR, OWNER_ROLE_ID)).resolves.toMatchObject({ roleName: 'SUPER_ADMIN' });
    });

    it('an ordinary role is found as before', async () => {
      await expect(service.loadRoleFor(businessAdmin, BUSINESS_ROLE_ID)).resolves.toMatchObject({ roleName: 'Finance Officer' });
    });

    it('a role that merely LOOKS like SUPER_ADMIN is an ordinary role (the match is the exact stored name)', async () => {
      rows.set(12, { id: 12, roleName: 'Super_Admin' });
      await expect(service.loadRoleFor(businessAdmin, 12)).resolves.toMatchObject({ roleName: 'Super_Admin' });
      rows.delete(12);
    });
  });
});
