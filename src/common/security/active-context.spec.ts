import { ROLES } from '../constants/global';
import { RBAC_SCOPE } from '../constants/rbac-scope.constants';
import { Actor, SYSTEM_ACTOR, withinActiveContext, workingScope } from './actor';

// withinActiveContext is the ONE test every by-id / write path asks of a signed-in SUPER_ADMIN: is this record (an account, a role, a policy) of the area its request works in?
const superAdmin = (scope?: 'SYSTEM' | 'BUSINESS'): Actor => ({ kind: 'user', id: 1, roleNames: [ROLES.SUPER_ADMIN], ...(scope ? { scope } : {}) });
const systemAdmin: Actor = { kind: 'user', id: 2, roleNames: [ROLES.SYSTEM_ADMIN], platform: true };
const businessAdmin: Actor = { kind: 'user', id: 3, roleNames: [ROLES.BUSINESS_ADMIN] };

describe('withinActiveContext', () => {
  it('SUPER_ADMIN in System: System records only', () => {
    expect(withinActiveContext(superAdmin('SYSTEM'), RBAC_SCOPE.SYSTEM)).toBe(true);
    expect(withinActiveContext(superAdmin('SYSTEM'), RBAC_SCOPE.BUSINESS)).toBe(false);
  });

  it('SUPER_ADMIN in Business: Business records only', () => {
    expect(withinActiveContext(superAdmin('BUSINESS'), RBAC_SCOPE.BUSINESS)).toBe(true);
    expect(withinActiveContext(superAdmin('BUSINESS'), RBAC_SCOPE.SYSTEM)).toBe(false);
  });

  it('is never wider than the context: a SUPER_ADMIN with no context named works in System, as workingScope always said', () => {
    expect(workingScope(superAdmin())).toBe(RBAC_SCOPE.SYSTEM);
    expect(withinActiveContext(superAdmin(), RBAC_SCOPE.BUSINESS)).toBe(false);
  });

  it('is a no-op for everybody else and for the boot-time system — their own scope rules decide, this never replaces them', () => {
    for (const actor of [systemAdmin, businessAdmin, SYSTEM_ACTOR]) {
      expect(withinActiveContext(actor, RBAC_SCOPE.SYSTEM)).toBe(true);
      expect(withinActiveContext(actor, RBAC_SCOPE.BUSINESS)).toBe(true);
    }
  });
});
