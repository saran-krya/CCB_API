import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { SyncController } from './sync.controller';

/**
 * The manual-action and monitoring surface of an integration source (Sync Now / Full Sync / Incremental Sync / Sync Selected Entities, Retry Failed Records, the history reads and conflict
 * resolution) is the BUSINESS side of the source (docs/INTEGRATION_RESPONSIBILITIES.md): a sync writes real Community / Property / Unit data and its history is operational data. The
 * routes that start or change something take INTEGRATION_SOURCE_SYNC, the reads take INTEGRATION_SOURCE_VIEW, and the platform permission (the connection) opens none of them. There is no
 * class-level rule, and no @Roles — every route names its permission.
 */
describe('SyncController authorization', () => {
  const route = (name: string) => (SyncController.prototype as unknown as Record<string, () => unknown>)[name];

  it('has no class-level @Permission and no @Roles', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, SyncController)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, SyncController)).toBeUndefined();
  });

  it('running, retrying and resolving take INTEGRATION_SOURCE_SYNC alone', () => {
    for (const name of ['triggerSync', 'retryFailed', 'resolveConflict']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, route(name))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_SYNC]);
    }
  });

  it('the history reads take INTEGRATION_SOURCE_VIEW alone', () => {
    for (const name of ['listExecutions', 'getExecution', 'listRecords']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, route(name))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_VIEW]);
    }
  });

  it('the meter review reads take INTEGRATION_SOURCE_VIEW, and deciding a held external meter takes INTEGRATION_SOURCE_SYNC alone (it writes meter inventory)', () => {
    for (const name of ['listMeterReviews', 'getMeterReview']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, route(name))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_VIEW]);
    }
    expect(Reflect.getMetadata(PERMISSION_KEY, route('resolveMeterReview'))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_SYNC]);
  });

  it('previewing a sync, retrying one record and deciding held meters in bulk all take INTEGRATION_SOURCE_SYNC alone', () => {
    for (const name of ['previewSync', 'retryRecord', 'bulkResolveMeterReviews']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, route(name))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_SYNC]);
    }
  });

  it('no route accepts the platform connection permission, and none carries a @Roles', () => {
    for (const name of Object.getOwnPropertyNames(SyncController.prototype)) {
      if (name === 'constructor') continue;
      const method = route(name);
      if (typeof method !== 'function') continue;
      expect(Reflect.getMetadata(ROLES_KEY, method)).toBeUndefined();
      expect(Reflect.getMetadata(PERMISSION_KEY, method) ?? []).not.toContain(ACTION_CODES.PLATFORM_INTEGRATION_MANAGE);
    }
  });

  it('every route method exists', () => {
    for (const name of ['triggerSync', 'retryFailed', 'listExecutions', 'getExecution', 'listRecords', 'resolveConflict', 'listMeterReviews', 'getMeterReview', 'resolveMeterReview', 'previewSync', 'retryRecord', 'bulkResolveMeterReviews']) {
      expect(typeof route(name)).toBe('function');
    }
  });
});
