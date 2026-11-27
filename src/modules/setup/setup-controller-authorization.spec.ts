import { BadRequestException, ExecutionContext, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IS_PUBLIC_KEY } from '../../common/decorators/public.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { CreateBusinessAdminDto } from './dto/setup.dto';
import { SetupController } from './setup.controller';

/**
 * WHO CAN REACH THE INITIAL SETUP — read off the REAL controller metadata and decided by the REAL RolesGuard (no re-statement of the rule in the test):
 *   - two routes are public (the status the sign-in page reads and the token-gated first SUPER_ADMIN);
 *   - every other route names SUPER_ADMIN and no other role — so a business administrator can never create an administrator (or anything else here), a system administrator cannot reach the
 *     setup at all, and holding every Users permission changes nothing;
 *   - no route creates a system administrator: system administrators are not part of the setup (the super administrator adds them under System Administration, when it wants to delegate).
 * And what a request may CARRY: through a ValidationPipe built with the exact options main.ts installs, the business administrator's DTO has no role, no policy and no account flag.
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

  it('system administrators are not part of the setup: no route creates one, invites one, resends or cancels their invitation, or corrects their address', () => {
    expect(handlerNames.filter((name) => /system/i.test(name))).toEqual([]);
  });

  it('the setup\'s whole surface is the first-launch pair, the overview, the business administrator(s) and the completion — and nothing else', () => {
    expect([...handlerNames].sort()).toEqual([
      'cancelBusinessAdminInvitation',
      'changeBusinessAdminEmail',
      'complete',
      'createAdditionalBusinessAdmin',
      'createBusinessAdmin',
      'createInitialSuperAdmin',
      'overview',
      'reissueBusinessAdminInvitation',
      'resendBusinessAdminInvitation',
      'status',
    ]);
  });

  it('only the first-launch status and the token-gated first SUPER_ADMIN are public', () => {
    expect(handlerNames.filter(isPublic).sort()).toEqual(['createInitialSuperAdmin', 'status']);
  });

  it('every other route names SUPER_ADMIN and no other role', () => {
    expect(guarded).toHaveLength(8);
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
  ])('%s is refused on EVERY protected route', (_who, principal) => {
    for (const name of guarded) {
      expect({ [name]: guard.canActivate(contextFor(name, principal)) }).toEqual({ [name]: false });
    }
  });

  it('a BUSINESS_ADMIN who also holds other roles is still refused — the live role names decide, and SUPER_ADMIN is not among them', () => {
    const principal = staff(['BUSINESS_ADMIN', 'ADMIN']);
    expect(guard.canActivate(contextFor('createBusinessAdmin', principal))).toBe(false);
  });

  it('the SUPER_ADMIN passes every protected route — including creating the business administrator', () => {
    for (const name of guarded) {
      expect({ [name]: guard.canActivate(contextFor(name, SUPER_ADMIN)) }).toEqual({ [name]: true });
    }
  });
});

describe('CreateBusinessAdminDto — what a request may carry (the global ValidationPipe options)', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, transformOptions: { enableImplicitConversion: true } });
  const validate = (metatype: new () => unknown, body: unknown) => pipe.transform(body, { type: 'body', metatype });
  const person = { firstName: 'Omar', lastName: 'Nasser', email: 'omar@example.com' };

  async function rejection(metatype: new () => unknown, body: unknown): Promise<string> {
    const error = await validate(metatype, body).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    const { message } = (error as BadRequestException).getResponse() as { message: string | string[] };
    return (Array.isArray(message) ? message : [message]).join(' | ');
  }

  it('accepts the person\'s details, with an invitation (no password) or a temporary password, a language, and the confirmation to adopt an existing role', async () => {
    await expect(validate(CreateBusinessAdminDto, person)).resolves.toMatchObject(person);
    await expect(validate(CreateBusinessAdminDto, { ...person, language: 'ar' })).resolves.toMatchObject({ language: 'ar' });
    await expect(validate(CreateBusinessAdminDto, { ...person, password: 'A-Long-Initial-Passw0rd!' })).resolves.toMatchObject({ password: 'A-Long-Initial-Passw0rd!' });
    await expect(validate(CreateBusinessAdminDto, { ...person, adoptExistingRole: true })).resolves.toMatchObject({ adoptExistingRole: true });
  });

  it.each([
    ['roleIds', { roleIds: [1] }],
    ['roleId', { roleId: 1 }],
    ['policyIds', { policyIds: [3] }],
    ['policy', { policy: 'BUSINESS_ADMIN Policy' }],
    ['active', { active: true }],
    ['mustChangePassword', { mustChangePassword: false }],
    ['reportingManagerId', { reportingManagerId: 4 }],
  ])('a request carrying %s is a 400 — there is no role, policy or account flag to choose', async (field, extra) => {
    expect(await rejection(CreateBusinessAdminDto, { ...person, ...extra })).toContain(`property ${field} should not exist`);
  });

  it('needs the first name, the last name and an e-mail address, and refuses a malformed one', async () => {
    expect(await rejection(CreateBusinessAdminDto, { lastName: 'Nasser', email: 'omar@example.com' })).toMatch(/firstName/);
    expect(await rejection(CreateBusinessAdminDto, { firstName: 'Omar', email: 'omar@example.com' })).toMatch(/lastName/);
    expect(await rejection(CreateBusinessAdminDto, { firstName: 'Omar', lastName: 'Nasser' })).toMatch(/email/);
    expect(await rejection(CreateBusinessAdminDto, { ...person, email: 'not-an-address' })).toMatch(/email/);
  });

  it('refuses a temporary password that does not meet the password policy', async () => {
    expect(await rejection(CreateBusinessAdminDto, { ...person, password: 'short' })).toMatch(/password/i);
  });
});
