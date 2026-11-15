import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { MfaEnforcementGuard, MFA_ENROLLMENT_REQUIRED_CODE } from './mfa-enforcement.guard';
import { ENV_KEY } from '../../common/constants/env.constants';

function build(allowPending = false) {
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(allowPending) };
  const guard = new MfaEnforcementGuard(reflector as any);
  const context = (user?: Record<string, unknown>) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
      getHandler: () => ({}),
      getClass: () => ({}),
    }) as unknown as ExecutionContext;
  return { guard, context, reflector };
}

const SUPER_ADMIN_NO_MFA = { type: 'staff', roleNames: ['SUPER_ADMIN'], mfaEnabled: false };
const SUPER_ADMIN_WITH_MFA = { type: 'staff', roleNames: ['SUPER_ADMIN'], mfaEnabled: true };
const ORDINARY_STAFF_NO_MFA = { type: 'staff', roleNames: ['OPERATIONS'], mfaEnabled: false };
const CUSTOMER = { type: 'customer' };

describe('MfaEnforcementGuard — X1: MFA required for SUPER_ADMIN only when MFA_ENFORCE_FOR_SUPER_ADMIN=true', () => {
  const originalEnv = process.env[ENV_KEY.MFA_ENFORCE_FOR_SUPER_ADMIN];
  afterEach(() => {
    if (originalEnv === undefined) delete process.env[ENV_KEY.MFA_ENFORCE_FOR_SUPER_ADMIN];
    else process.env[ENV_KEY.MFA_ENFORCE_FOR_SUPER_ADMIN] = originalEnv;
  });

  describe('enforcement OFF (unset — the default, so an upgrading installation is never locked out)', () => {
    it('passes a SUPER_ADMIN with no MFA enrolled', () => {
      delete process.env[ENV_KEY.MFA_ENFORCE_FOR_SUPER_ADMIN];
      const { guard, context } = build();
      expect(guard.canActivate(context(SUPER_ADMIN_NO_MFA))).toBe(true);
    });
  });

  describe('enforcement ON', () => {
    beforeEach(() => {
      process.env[ENV_KEY.MFA_ENFORCE_FOR_SUPER_ADMIN] = 'true';
    });

    it('refuses (403, MFA_ENROLLMENT_REQUIRED) a SUPER_ADMIN who has not enrolled MFA', () => {
      const { guard, context } = build(false);
      expect(() => guard.canActivate(context(SUPER_ADMIN_NO_MFA))).toThrow(ForbiddenException);
      try {
        guard.canActivate(context(SUPER_ADMIN_NO_MFA));
      } catch (error) {
        expect((error as ForbiddenException).getResponse()).toMatchObject({ code: MFA_ENROLLMENT_REQUIRED_CODE });
      }
    });

    it('passes a SUPER_ADMIN who HAS enrolled MFA', () => {
      const { guard, context } = build(false);
      expect(guard.canActivate(context(SUPER_ADMIN_WITH_MFA))).toBe(true);
    });

    it('passes an @AllowPendingMfaEnrollment route even for an unenrolled SUPER_ADMIN', () => {
      const { guard, context } = build(true);
      expect(guard.canActivate(context(SUPER_ADMIN_NO_MFA))).toBe(true);
    });

    it('never touches an ORDINARY staff role without MFA — the finding is scoped to SUPER_ADMIN', () => {
      const { guard, context } = build(false);
      expect(guard.canActivate(context(ORDINARY_STAFF_NO_MFA))).toBe(true);
    });

    it('never touches a customer session', () => {
      const { guard, context } = build(false);
      expect(guard.canActivate(context(CUSTOMER))).toBe(true);
    });

    it('passes an unauthenticated request (no principal) through — @Public routes have no user to check', () => {
      const { guard, context } = build(false);
      expect(guard.canActivate(context(undefined))).toBe(true);
    });
  });
});
