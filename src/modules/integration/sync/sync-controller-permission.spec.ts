import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { ADMINISTRATOR_ROLES } from '../../../common/security/administrator-roles';
import { SyncController } from './sync.controller';

/**
 * Phase 2's manual-action and monitoring surface (Sync Now / Full Sync / Incremental Sync / Sync Selected
 * Entities, Retry Failed Records, the Sync Monitoring UI reads, and conflict resolution). Same RBAC as every
 * other Integration Sources route — `@Roles(...ADMINISTRATOR_ROLES)` at the class level, not a delegable
 * Permission (see SyncController's own doc comment). Mirrors
 * integration-source-controller-permission.spec.ts exactly, adapted to SyncController's own route names.
 */
describe('SyncController authorization', () => {
  it('carries a class-level @Roles(SUPER_ADMIN)', () => {
    expect(Reflect.getMetadata(ROLES_KEY, SyncController)).toEqual([...ADMINISTRATOR_ROLES]);
  });

  it('no route carries its own @Roles or @Permission: every route is governed by the class-level rule alone', () => {
    const prototype = SyncController.prototype as unknown as Record<string, () => unknown>;
    for (const name of Object.getOwnPropertyNames(SyncController.prototype)) {
      if (name === 'constructor') continue;
      expect(Reflect.getMetadata(ROLES_KEY, prototype[name])).toBeUndefined();
    }
  });

  it('every route method exists', () => {
    const prototype = SyncController.prototype as unknown as Record<string, () => unknown>;
    for (const name of ['triggerSync', 'retryFailed', 'listExecutions', 'getExecution', 'listRecords', 'resolveConflict']) {
      expect(typeof prototype[name]).toBe('function');
    }
  });
});
