import { ROLES_KEY } from '../../common/decorators/roles.decorator';
import { ADMINISTRATOR_ROLES } from '../../common/security/administrator-roles';
import { IntegrationSourceController } from './integration-source.controller';

/**
 * Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). IntegrationSource can
 * hold a third-party credential, so — same reasoning as EmailTemplateController and AuditLogController — it
 * is gated by a class-level Roles(ADMINISTRATOR_ROLES), not a delegable Permission: a delegated ADMIN (who
 * may hold ordinary create/edit permissions elsewhere) must never reach it. Mirrors
 * email-template-controller-permission.spec.ts exactly.
 */
describe('IntegrationSourceController authorization', () => {
  it('carries a class-level @Roles(SUPER_ADMIN)', () => {
    expect(Reflect.getMetadata(ROLES_KEY, IntegrationSourceController)).toEqual([...ADMINISTRATOR_ROLES]);
  });

  it('no route carries its own @Roles or @Permission: every route is governed by the class-level rule alone', () => {
    for (const name of Object.getOwnPropertyNames(IntegrationSourceController.prototype)) {
      if (name === 'constructor') continue;
      const method = IntegrationSourceController.prototype[name as keyof IntegrationSourceController];
      expect(Reflect.getMetadata(ROLES_KEY, method)).toBeUndefined();
    }
  });

  it('every CRUD route exists', () => {
    for (const name of ['findAll', 'findOne', 'create', 'update', 'remove']) {
      expect(typeof IntegrationSourceController.prototype[name as keyof IntegrationSourceController]).toBe('function');
    }
  });
});
