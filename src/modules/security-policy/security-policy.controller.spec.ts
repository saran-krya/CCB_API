import 'reflect-metadata';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { isAdministrationActionCode } from '../iam/administration-permissions';
import { SecurityPolicyController } from './security-policy.controller';

describe('SecurityPolicyController — RBAC gate', () => {
  it('is gated with PLATFORM permissions: reading the policy needs PLATFORM_CONFIG_VIEW (or MANAGE), changing it PLATFORM_CONFIG_MANAGE — platform permissions only a platform role can hold, not a business grant', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, SecurityPolicyController)).toEqual([ACTION_CODES.PLATFORM_CONFIG_MANAGE]);
    expect(Reflect.getMetadata(PERMISSION_KEY, SecurityPolicyController.prototype.getPolicy)).toEqual([ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE]);
    for (const code of [ACTION_CODES.PLATFORM_CONFIG_VIEW, ACTION_CODES.PLATFORM_CONFIG_MANAGE]) expect(isAdministrationActionCode(code)).toBe(true);
    expect(Reflect.getMetadata(ROLES_KEY, SecurityPolicyController)).toBeUndefined();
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
