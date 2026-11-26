import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Actor } from '../../common/security/actor';
import { AssignmentBoundaryService } from './assignment-boundary.service';
import { PolicyAccessService } from './policy-access.service';

// The actor-aware rules in front of the Policy routes: the policy SCOPE (only what the caller holds itself) and the PROTECTED roles (SUPER_ADMIN,
// BUSINESS_ADMIN). The scope maths itself is AssignmentBoundaryService.assertCodesWithinScope, run for real here against a stubbed "what the actor holds".
const superAdmin: Actor = { kind: 'user', id: 1, roleNames: ['SUPER_ADMIN'] };
const businessAdmin: Actor = { kind: 'user', id: 2, roleNames: ['BUSINESS_ADMIN'] };

function build(options: { held?: string[]; policyCodes?: Record<number, string[]>; attachedRoles?: Record<number, { id: number; roleName: string }[]>; roles?: Record<number, { id: number; roleName: string }> } = {}) {
  const iam = {
    getPolicyActionCodes: jest.fn(async (policyId: number) => options.policyCodes?.[policyId] ?? []),
    getRolesForPolicy: jest.fn(async (policyId: number) => options.attachedRoles?.[policyId] ?? []),
    getActionCodesGrantedByPoliciesForRoles: jest.fn(async () => new Set(options.held ?? [])),
    // the owner's system policy ("SUPER_ADMIN Policy") is its fixed identity, not a policy IAM manages (super-admin-fixed-identity.spec.ts covers it)
    isOwnerPolicyId: jest.fn(async () => false),
  };
  const userRoles = { find: jest.fn().mockResolvedValue([{ roleId: 5 }]) };
  const boundary = new AssignmentBoundaryService(iam as never, userRoles as never);
  const roles = { findOne: jest.fn(async ({ where }: { where: { id: number } }) => options.roles?.[where.id] ?? null) };
  const service = new PolicyAccessService(iam as never, boundary, roles as never);
  return { service, iam, roles };
}

describe('PolicyAccessService', () => {
  describe('authoring a policy', () => {
    it('lets the actor grant only permissions it holds itself', async () => {
      const { service } = build({ held: ['VIEW_CUSTOMER', 'TARIFF_VIEW'] });

      await expect(service.assertMayAuthor(businessAdmin, [{ actionCodes: ['VIEW_CUSTOMER'] }, { actionCodes: ['TARIFF_VIEW'] }], 'create this policy')).resolves.toBeUndefined();
    });

    it('refuses a policy that grants anything beyond the actor, naming what it lacks', async () => {
      const { service } = build({ held: ['VIEW_CUSTOMER'] });

      await expect(service.assertMayAuthor(businessAdmin, [{ actionCodes: ['VIEW_CUSTOMER', 'TARIFF_APPROVE'] }], 'create this policy')).rejects.toThrow(
        /Cannot create this policy: it grants permissions you do not hold \(TARIFF_APPROVE\)/,
      );
    });

    it('does not bound a super administrator (and does no lookup)', async () => {
      const { service, iam } = build({ held: [] });

      await expect(service.assertMayAuthor(superAdmin, [{ actionCodes: ['ANYTHING'] }], 'create this policy')).resolves.toBeUndefined();
      expect(iam.getActionCodesGrantedByPoliciesForRoles).not.toHaveBeenCalled();
    });
  });

  describe('changing or deleting a policy', () => {
    it('needs the codes it holds NOW to be within the actor\'s scope — a policy that grants more than the actor is out of reach', async () => {
      const { service } = build({ held: ['VIEW_CUSTOMER'], policyCodes: { 7: ['VIEW_CUSTOMER', 'BILL_RUN_APPROVE'] } });

      await expect(service.assertMayChangePolicy(businessAdmin, 7, 'delete this policy')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('also needs the codes it is about to hold to be within scope', async () => {
      const { service } = build({ held: ['VIEW_CUSTOMER'], policyCodes: { 7: ['VIEW_CUSTOMER'] } });

      await expect(service.assertMayChangePolicy(businessAdmin, 7, 'change this policy', [{ actionCodes: ['VIEW_CUSTOMER', 'TARIFF_APPROVE'] }])).rejects.toThrow(/TARIFF_APPROVE/);
      await expect(service.assertMayChangePolicy(businessAdmin, 7, 'change this policy', [{ actionCodes: ['VIEW_CUSTOMER'] }])).resolves.toBeUndefined();
    });

    it('is out of reach when the policy is attached to a protected role — whatever it grants', async () => {
      for (const roleName of ['SUPER_ADMIN', 'BUSINESS_ADMIN']) {
        const { service } = build({ held: ['VIEW_CUSTOMER'], policyCodes: { 7: ['VIEW_CUSTOMER'] }, attachedRoles: { 7: [{ id: 1, roleName }] } });

        await expect(service.assertMayChangePolicy(businessAdmin, 7, 'change this policy')).rejects.toThrow(/system-managed role/);
      }
    });

    it('a super administrator may change one (the absolute rules still apply inside IamService)', async () => {
      const { service } = build({ policyCodes: { 7: ['X'] }, attachedRoles: { 7: [{ id: 1, roleName: 'BUSINESS_ADMIN' }] } });

      await expect(service.assertMayChangePolicy(superAdmin, 7, 'change this policy')).resolves.toBeUndefined();
    });
  });

  describe('attaching or detaching a policy on a role', () => {
    const roles = { 10: { id: 10, roleName: 'BILLING_MANAGER' }, 11: { id: 11, roleName: 'SUPER_ADMIN' }, 12: { id: 12, roleName: 'BUSINESS_ADMIN' } };

    it('works on an ordinary role, within the actor\'s scope', async () => {
      const { service } = build({ held: ['TARIFF_VIEW'], policyCodes: { 7: ['TARIFF_VIEW'] }, roles });

      await expect(service.assertMayChangeRolePolicies(businessAdmin, 10, 7, 'attach this policy')).resolves.toMatchObject({ id: 10 });
    });

    it('refuses a policy beyond the actor\'s scope', async () => {
      const { service } = build({ held: ['TARIFF_VIEW'], policyCodes: { 7: ['TARIFF_VIEW', 'TARIFF_APPROVE'] }, roles });

      await expect(service.assertMayChangeRolePolicies(businessAdmin, 10, 7, 'attach this policy')).rejects.toThrow(/TARIFF_APPROVE/);
    });

    it('does not even confirm the SUPER_ADMIN role exists to anyone else (404)', async () => {
      const { service } = build({ held: [], roles });

      await expect(service.assertMayChangeRolePolicies(businessAdmin, 11, 7, 'attach this policy')).rejects.toBeInstanceOf(NotFoundException);
      await expect(service.loadRoleFor(businessAdmin, 11)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('never lets a delegated administrator change the BUSINESS_ADMIN role\'s permissions — not even with a policy it fully holds', async () => {
      const { service } = build({ held: ['TARIFF_VIEW'], policyCodes: { 7: ['TARIFF_VIEW'] }, roles });

      await expect(service.assertMayChangeRolePolicies(businessAdmin, 12, 7, 'detach this policy')).rejects.toThrow(/system-managed role/);
    });

    it('a missing role is a 404', async () => {
      const { service } = build({ roles });

      await expect(service.loadRoleFor(superAdmin, 999)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
