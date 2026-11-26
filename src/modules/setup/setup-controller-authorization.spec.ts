import { BadRequestException, ExecutionContext, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CreateBusinessAdminDto, CreateSystemAdminDto } from './dto/setup.dto';
import { SetupController } from './setup.controller';

/**
 * WHO CAN REACH THE INITIAL SETUP — read off the REAL controller metadata and decided by the REAL RolesGuard (no re-statement of the rule in the test):
 *   - two routes are public (the status the sign-in page reads and the token-gated first SUPER_ADMIN);
 *   - every other route, the initial SYSTEM_ADMIN's and the BUSINESS_ADMIN's alike, names SUPER_ADMIN and no other role — so a business administrator can never create a system
 *     administrator (or anything else here), a system administrator cannot reach its own creation, and holding every Users permission changes nothing.
 * And what a request may CARRY: through a ValidationPipe built with the exact options main.ts installs, the system administrator's DTO has no role, no policy, no adoption flag.
 */
describe('SetupController — who reaches the initial setup', () => {
  let guard: RolesGuard;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({ providers: [RolesGuard] }).compile();
    guard = moduleRef.get(RolesGuard);
  });

  const handlerNames = Object.getOwnPropertyNames(SetupController.prototype).filter((name) => name !== 'constructor');
  const handlerOf = (name: string) => (SetupController.prototype as unknown as Record<string, () => void>)[name];
  const isPublic = (name: string) => Reflect.getMetadata(IS_PUBLIC_KEY, handlerOf(name)) === true;
  const guarded = handlerNames.filter((name) => !isPublic(name));

  const contextFor = (name: string, user: unknown): ExecutionContext =>
    ({
      getHandler: () => handlerOf(name),
      getClass: () => SetupController,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    }) as unknown as ExecutionContext;

  const staff = (roleNames: string[], extra: Record<string, unknown> = {}) => ({
    sub: 9,
    email: 'someone@example.com',
    roleId: 1,
    roleName: roleNames[0],
    roleIds: roleNames.map((_name, index) => index + 1),
    roleNames,
    type: 'staff',
    ...extra,
  });
  const SUPER_ADMIN = staff(['SUPER_ADMIN']);
  const BUSINESS_ADMIN = staff(['BUSINESS_ADMIN']);
  const SYSTEM_ADMIN = staff(['SYSTEM_ADMIN'], { platformScope: true });
  /** A delegated administrator: an ordinary dynamic role that holds every Users / Roles / Policies permission — still no way in. */
  const DELEGATED_ADMIN = staff(['ADMIN']);
  const CUSTOMER = { sub: 5, type: 'customer' };

  it('the system administrator\'s routes exist (so everything below covers them): create, resend / cancel / re-issue the invitation, correct the address', () => {
    for (const name of ['createSystemAdmin', 'resendSystemAdminInvitation', 'cancelSystemAdminInvitation', 'reissueSystemAdminInvitation', 'changeSystemAdminEmail']) {
      expect(handlerNames).toContain(name);
    }
  });

  it('only the first-launch status and the token-gated first SUPER_ADMIN are public', () => {
    expect(handlerNames.filter(isPublic).sort()).toEqual(['createInitialSuperAdmin', 'status']);
  });

  it('every other route names SUPER_ADMIN and no other role', () => {
    expect(guarded.length).toBeGreaterThan(10);
    for (const name of guarded) {
      expect({ [name]: Reflect.getMetadata(ROLES_KEY, handlerOf(name)) }).toEqual({ [name]: ['SUPER_ADMIN'] });
    }
  });

  it.each([
    ['a BUSINESS_ADMIN', BUSINESS_ADMIN],
    ['a SYSTEM_ADMIN', SYSTEM_ADMIN],
    ['a delegated administrator holding every Users permission', DELEGATED_ADMIN],
    ['a customer session', CUSTOMER],
    ['nobody signed in', undefined],
  ])('%s is refused on EVERY protected route — the system administrator\'s and the business administrator\'s alike', (_who, principal) => {
    for (const name of guarded) {
      expect({ [name]: guard.canActivate(contextFor(name, principal)) }).toEqual({ [name]: false });
    }
  });

  it('a BUSINESS_ADMIN who also holds other roles is still refused — the live role names decide, and SUPER_ADMIN is not among them', () => {
    const principal = staff(['BUSINESS_ADMIN', 'ADMIN']);
    expect(guard.canActivate(contextFor('createSystemAdmin', principal))).toBe(false);
  });

  it('the SUPER_ADMIN passes every protected route — including creating the system administrator', () => {
    for (const name of guarded) {
      expect({ [name]: guard.canActivate(contextFor(name, SUPER_ADMIN)) }).toEqual({ [name]: true });
    }
  });
});

describe('CreateSystemAdminDto — what a request may carry (the global ValidationPipe options)', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const validate = (metatype: new () => unknown, body: unknown) => pipe.transform(body, { type: 'body', metatype });
  const person = { firstName: 'Sara', lastName: 'Haddad', email: 'sara@example.com' };

  async function rejection(metatype: new () => unknown, body: unknown): Promise<string> {
    const error = await validate(metatype, body).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    const { message } = (error as BadRequestException).getResponse() as { message: string | string[] };
    return (Array.isArray(message) ? message : [message]).join(' | ');
  }

  it('accepts the person\'s details, with an invitation (no password) or a temporary password, and a language', async () => {
    await expect(validate(CreateSystemAdminDto, person)).resolves.toMatchObject(person);
    await expect(validate(CreateSystemAdminDto, { ...person, language: 'ar' })).resolves.toMatchObject({ language: 'ar' });
    await expect(validate(CreateSystemAdminDto, { ...person, password: 'A-Long-Initial-Passw0rd!' })).resolves.toMatchObject({ password: 'A-Long-Initial-Passw0rd!' });
  });

  it.each([
    ['roleIds', { roleIds: [1] }],
    ['roleId', { roleId: 1 }],
    ['policyIds', { policyIds: [3] }],
    ['policy', { policy: 'SYSTEM_ADMIN Policy' }],
    ['adoptExistingRole', { adoptExistingRole: true }],
    ['active', { active: true }],
    ['mustChangePassword', { mustChangePassword: false }],
    ['reportingManagerId', { reportingManagerId: 4 }],
  ])('a request carrying %s is a 400 — there is no role, policy or account flag to choose', async (field, extra) => {
    expect(await rejection(CreateSystemAdminDto, { ...person, ...extra })).toContain(`property ${field} should not exist`);
  });

  it('needs the first name, the last name and an e-mail address, and refuses a malformed one', async () => {
    expect(await rejection(CreateSystemAdminDto, { lastName: 'Haddad', email: 'sara@example.com' })).toMatch(/firstName/);
    expect(await rejection(CreateSystemAdminDto, { firstName: 'Sara', email: 'sara@example.com' })).toMatch(/lastName/);
    expect(await rejection(CreateSystemAdminDto, { firstName: 'Sara', lastName: 'Haddad' })).toMatch(/email/);
    expect(await rejection(CreateSystemAdminDto, { ...person, email: 'not-an-address' })).toMatch(/email/);
  });

  it('refuses a temporary password that does not meet the password policy', async () => {
    expect(await rejection(CreateSystemAdminDto, { ...person, password: 'short' })).toMatch(/password/i);
  });

  it('the business administrator\'s DTO is unchanged: it still takes the adoption confirmation, and has no role field either', async () => {
    await expect(validate(CreateBusinessAdminDto, { ...person, adoptExistingRole: true })).resolves.toMatchObject({ adoptExistingRole: true });
    expect(await rejection(CreateBusinessAdminDto, { ...person, roleIds: [1] })).toContain('property roleIds should not exist');
  });
});
