import 'reflect-metadata';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ROLES } from '../../common/constants/global';
import { SecurityPolicyController } from './security-policy.controller';

describe('SecurityPolicyController — RBAC gate', () => {
  it('is gated with @Roles(SUPER_ADMIN) at the class level — the same non-delegable gate used for every other sensitive admin action, not a grantable permission code', () => {
    expect(Reflect.getMetadata(ROLES_KEY, SecurityPolicyController)).toEqual([ROLES.SUPER_ADMIN]);
  });

  it('delegates straight through to the service, with no extra authorization logic of its own to drift from the guard', async () => {
    const service = { getPolicy: jest.fn().mockResolvedValue({ ok: true }), updatePolicy: jest.fn().mockResolvedValue({ ok: true }) };
    const controller = new SecurityPolicyController(service as never);
    const user = { sub: 1, email: 'a@b.com', roleId: 1, roleName: 'SUPER_ADMIN' };

    await controller.getPolicy();
    expect(service.getPolicy).toHaveBeenCalledTimes(1);

    const dto = { passwordMinLength: 14 };
    await controller.updatePolicy(dto as never, user as never);
    expect(service.updatePolicy).toHaveBeenCalledWith(dto, user);
  });
});
