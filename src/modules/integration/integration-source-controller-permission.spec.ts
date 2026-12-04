import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { isAdministrationActionCode } from '../iam/administration-permissions';
import { IntegrationSourceController } from './integration-source.controller';

/**
 * Integration sources, split by responsibility (docs/INTEGRATION_RESPONSIBILITIES.md). There is no class-level rule: every route names the permission it needs, so a route added later without
 * one is refused by the permission guard (deny by default) instead of inheriting a broad one. The CONNECTION routes (test, webhook secret) take the platform permission OR the business MANAGE code —
 * full access to the integration part includes its Connection step, and neither VIEW nor SYNC reaches them; the registration routes carry the business permission alone — the platform code
 * cannot register or delete a source.
 */
describe('IntegrationSourceController authorization', () => {
  const route = (name: keyof IntegrationSourceController) => IntegrationSourceController.prototype[name] as unknown as () => unknown;
  const permissionsOf = (name: keyof IntegrationSourceController) => Reflect.getMetadata(PERMISSION_KEY, route(name));

  it('has no class-level @Permission and no @Roles: access follows the permission of each route', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, IntegrationSourceController)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, IntegrationSourceController)).toBeUndefined();
  });

  it('classifies the codes: the connection permission is a PLATFORM code, the three integration codes are BUSINESS codes', () => {
    expect(isAdministrationActionCode(ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)).toBe(true);
    for (const code of [ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.INTEGRATION_SOURCE_SYNC]) {
      expect(isAdministrationActionCode(code)).toBe(false);
    }
  });

  it('every route carries its own @Permission and no @Roles', () => {
    // `withHealth` is a private helper, not a route.
    for (const name of Object.getOwnPropertyNames(IntegrationSourceController.prototype).filter((n) => n !== 'constructor' && n !== 'withHealth')) {
      const method = route(name as keyof IntegrationSourceController);
      expect(Reflect.getMetadata(ROLES_KEY, method)).toBeUndefined();
      expect((Reflect.getMetadata(PERMISSION_KEY, method) as string[] | undefined)?.length).toBeGreaterThan(0);
    }
  });

  it('reading the list / one source: the business (VIEW) or the platform administrator (the registered list and the connection health)', () => {
    for (const name of ['findAll', 'findOne'] as const) {
      expect(permissionsOf(name)).toEqual([ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE]);
    }
  });

  it('registering and deleting a source are the business\'s alone (MANAGE) — the platform permission cannot register or delete', () => {
    for (const name of ['create', 'remove'] as const) {
      expect(permissionsOf(name)).toEqual([ACTION_CODES.INTEGRATION_SOURCE_MANAGE]);
    }
  });

  it('updating takes either side — the service then lets each change only its own fields', () => {
    expect(permissionsOf('update')).toEqual([ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE]);
  });

  it('the connection routes — the connection test and the webhook secret — take the platform permission or full access (MANAGE); neither VIEW nor SYNC reaches them', () => {
    for (const name of ['testConnection', 'validateSyncContract', 'validateStoredSyncContract', 'regenerateWebhookSecret'] as const) {
      const codes = permissionsOf(name) as string[];
      expect(codes).toEqual([ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE]);
      expect(codes).not.toContain(ACTION_CODES.INTEGRATION_SOURCE_VIEW);
      expect(codes).not.toContain(ACTION_CODES.INTEGRATION_SOURCE_SYNC);
    }
  });

  it('the connection test is rate-limited per client (it is a real outbound request to a host the caller names); the other routes keep the global limit', () => {
    const limitOf = (name: keyof IntegrationSourceController) => Reflect.getMetadata('THROTTLER:LIMITdefault', route(name)) as (() => number) | undefined;
    // every route that sends the provider a request on behalf of the caller is metered the same way: the connection test and the two sync contract validations
    for (const name of ['testConnection', 'validateSyncContract', 'validateStoredSyncContract'] as const) expect(limitOf(name)?.()).toBe(20);
    for (const name of ['findAll', 'findOne', 'create', 'update', 'remove'] as const) expect(limitOf(name)).toBeUndefined();
  });

  it('every CRUD route exists', () => {
    for (const name of ['findAll', 'findOne', 'create', 'update', 'remove']) {
      expect(typeof IntegrationSourceController.prototype[name as keyof IntegrationSourceController]).toBe('function');
    }
  });
});
