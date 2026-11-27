import { In } from 'typeorm';
import { ACTOR_KIND } from '../../common/constants/auth.constants';
import { Actor } from '../../common/security/actor';
import { IamService } from './iam.service';

/**
 * The OWNER's system policy is the SUPER_ADMIN's fixed identity: IAM management never lists, opens, attaches or detaches it for a signed-in user. The code used to recognise it by its NAME only
 * ("SUPER_ADMIN Policy"). A real installation whose owner role was once called GLOBAL_ADMIN keeps its system policy under the old name ("GLOBAL_ADMIN Policy" — a system policy cannot be renamed through
 * the API, and the boot-time sync works on whatever policy the role holds), and that policy — which grants every permission — was listed, searched and opened by the business administrator. It is now
 * recognised by what it IS: a system-managed policy attached to the exact SUPER_ADMIN role.
 */
describe('the owner\'s system policy is recognised by what it is, not only by its name', () => {
  const SUPER_ADMIN_ROLE = { id: 2, roleName: 'SUPER_ADMIN' };
  const LEGACY_OWNER_POLICY = { id: 66, name: 'GLOBAL_ADMIN Policy', isSystem: true };
  const BUSINESS_POLICY = { id: 70, name: 'FINANCE Policy', isSystem: false };
  const BUSINESS_ADMIN_POLICY = { id: 82, name: 'BUSINESS_ADMIN Policy', isSystem: true };

  const make = (opts: { roles?: Array<{ id: number; roleName: string }>; attached?: Array<{ roleId: number; policyId: number; policy: { isSystem: boolean } }>; policies?: Array<typeof BUSINESS_POLICY> } = {}) => {
    const roles = { find: jest.fn(async () => opts.roles ?? [SUPER_ADMIN_ROLE]) };
    const rolePolicies = {
      find: jest.fn(async ({ where }: { where: { roleId: unknown } }) => {
        void where;
        return opts.attached ?? [{ roleId: 2, policyId: LEGACY_OWNER_POLICY.id, policy: { isSystem: true } }];
      }),
    };
    const all = opts.policies ?? [LEGACY_OWNER_POLICY, BUSINESS_POLICY, BUSINESS_ADMIN_POLICY];
    const policies = {
      find: jest.fn(async () => all),
      findOne: jest.fn(async ({ where }: { where: { id: number } }) => all.find((policy) => policy.id === where.id) ?? null),
    };
    const service = Object.create(IamService.prototype) as IamService;
    Object.assign(service, { roles, rolePolicies, policies, rbacScope: undefined });
    return { service, roles, rolePolicies, policies };
  };

  const business: Actor = { kind: ACTOR_KIND.USER, id: 6, roleNames: ['BUSINESS_ADMIN'] };
  const superAdmin: Actor = { kind: ACTOR_KIND.USER, id: 1, roleNames: ['SUPER_ADMIN'], scope: 'BUSINESS' } as Actor;

  it('ownerPolicyIds: the system policy attached to the exact SUPER_ADMIN role is the owner\'s, whatever it is called', async () => {
    const { service, rolePolicies } = make();
    expect(await service.ownerPolicyIds()).toEqual(new Set([66]));
    expect(rolePolicies.find).toHaveBeenCalledWith(expect.objectContaining({ where: { roleId: In([2]) } }));
  });

  it('ownerPolicyIds: a look-alike role name (the database compares names case-insensitively) is not the owner role, a non-system policy attached to the owner role is not the owner policy, no owner role means nothing', async () => {
    expect((await make({ roles: [{ id: 9, roleName: 'super_admin' }] }).service.ownerPolicyIds()).size).toBe(0);
    expect((await make({ roles: [] }).service.ownerPolicyIds()).size).toBe(0);
    const attached = [{ roleId: 2, policyId: 70, policy: { isSystem: false } }];
    expect((await make({ attached }).service.ownerPolicyIds()).size).toBe(0);
  });

  it('isOwnerPolicyId: true for the legacy-named owner policy, false for a business policy and for the BUSINESS_ADMIN system policy', async () => {
    const { service } = make();
    expect(await service.isOwnerPolicyId(66)).toBe(true);
    expect(await service.isOwnerPolicyId(70)).toBe(false);
    expect(await service.isOwnerPolicyId(82)).toBe(false);
    expect(await service.isOwnerPolicyId(999)).toBe(false);
  });

  it('isOwnerPolicyId: the exact canonical name still counts (a fresh installation), but only while the policy is system-managed', async () => {
    const canonical = { id: 90, name: 'SUPER_ADMIN Policy', isSystem: true };
    expect(await make({ policies: [canonical], attached: [] }).service.isOwnerPolicyId(90)).toBe(true);
    expect(await make({ policies: [{ ...canonical, isSystem: false }], attached: [] }).service.isOwnerPolicyId(90)).toBe(false);
  });

  it('findAllPolicies: a signed-in user — a business administrator and a super administrator alike — is not listed the owner policy; an internal caller (no viewer) still gets every policy', async () => {
    const { service } = make();
    expect((await service.findAllPolicies(business)).map((policy) => policy.id)).toEqual([70, 82]);
    expect((await service.findAllPolicies(superAdmin)).map((policy) => policy.id)).toEqual([70, 82]);
    expect((await service.findAllPolicies()).map((policy) => policy.id)).toEqual([66, 70, 82]);
  });
});
