import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { ROUTE_SCOPE, ROUTE_SCOPE_KEY } from '../../../common/decorators/route-scope.decorator';
import { ExternalValueMappingController } from './external-value-mapping.controller';

/**
 * The value mappings of an integration source are part of its FIELD MAPPING — a business setting. Reading them takes INTEGRATION_SOURCE_VIEW, changing them INTEGRATION_SOURCE_MANAGE, and the platform
 * permission (the connection) opens none of them. There is no class-level rule and no @Roles: every route names its permission.
 */
describe('ExternalValueMappingController authorization', () => {
  const route = (name: string) => (ExternalValueMappingController.prototype as unknown as Record<string, () => unknown>)[name];

  it('is a business-scope controller with no class-level @Permission and no @Roles', () => {
    expect(Reflect.getMetadata(ROUTE_SCOPE_KEY, ExternalValueMappingController)).toBe(ROUTE_SCOPE.BUSINESS);
    expect(Reflect.getMetadata(PERMISSION_KEY, ExternalValueMappingController)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, ExternalValueMappingController)).toBeUndefined();
  });

  it('reading the mappings and the unmapped words takes INTEGRATION_SOURCE_VIEW alone', () => {
    for (const name of ['listValueMappings', 'listUnmappedValues']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, route(name))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_VIEW]);
    }
  });

  it('creating, changing and deleting a mapping, and dismissing an unmapped word, take INTEGRATION_SOURCE_MANAGE alone', () => {
    for (const name of ['createValueMapping', 'updateValueMapping', 'deleteValueMapping', 'dismissUnmappedValue']) {
      expect(Reflect.getMetadata(PERMISSION_KEY, route(name))).toEqual([ACTION_CODES.INTEGRATION_SOURCE_MANAGE]);
    }
  });

  it('every route names a permission, none accepts the platform connection permission, and none carries a @Roles', () => {
    const names = Object.getOwnPropertyNames(ExternalValueMappingController.prototype).filter((name) => name !== 'constructor' && typeof route(name) === 'function');
    expect(names.sort()).toEqual(['createValueMapping', 'deleteValueMapping', 'dismissUnmappedValue', 'listUnmappedValues', 'listValueMappings', 'updateValueMapping']);
    for (const name of names) {
      const permission = Reflect.getMetadata(PERMISSION_KEY, route(name)) as string[] | undefined;
      expect(permission).toHaveLength(1);
      expect(permission).not.toContain(ACTION_CODES.PLATFORM_INTEGRATION_MANAGE);
      expect(Reflect.getMetadata(ROLES_KEY, route(name))).toBeUndefined();
    }
  });
});
