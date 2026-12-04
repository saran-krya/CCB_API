import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { ROUTE_SCOPE, ROUTE_SCOPE_KEY } from '../../../common/decorators/route-scope.decorator';
import { IntegrationProviderProfileController } from './provider-profile.controller';
import { ProviderProfileRegistry } from './provider-profile.registry';

describe('IntegrationProviderProfileController — GET /integration/provider-profiles', () => {
  const controller = new IntegrationProviderProfileController(new ProviderProfileRegistry());

  it('lives at integration/provider-profiles, version 1', () => {
    expect(Reflect.getMetadata('path', IntegrationProviderProfileController)).toBe('integration/provider-profiles');
    expect(Reflect.getMetadata('__version__', IntegrationProviderProfileController)).toBe('1');
  });

  it('is readable by whoever can see the integration sources or complete a connection — and by nobody else (deny by default)', () => {
    const route = IntegrationProviderProfileController.prototype.list as unknown as () => unknown;
    expect(Reflect.getMetadata(PERMISSION_KEY, route)).toEqual([ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE]);
    expect(Reflect.getMetadata(ROLES_KEY, route)).toBeUndefined();
    expect(Reflect.getMetadata(PERMISSION_KEY, IntegrationProviderProfileController)).toBeUndefined();
  });

  it('serves both administration areas, like the integration sources it describes (the SUPER_ADMIN must still name its context)', () => {
    expect(Reflect.getMetadata(ROUTE_SCOPE_KEY, IntegrationProviderProfileController)).toBe(ROUTE_SCOPE.SHARED);
  });

  it('exposes nothing but GET list', () => {
    expect(Object.getOwnPropertyNames(IntegrationProviderProfileController.prototype).filter((name) => name !== 'constructor')).toEqual(['list']);
  });

  it('answers the descriptors of the eight catalog providers, newest version each, never an internal profile', () => {
    const descriptors = controller.list();
    expect(descriptors.map((d) => d.key).sort()).toEqual(['custom_epms', 'custom_pms', 'generic_rest_api', 'oracle_erp', 'other_crm', 'other_erp', 'salesforce_crm', 'sap_erp']);
    expect(descriptors.every((d) => d.version >= 1)).toBe(true);
    expect(JSON.stringify(descriptors)).not.toMatch(/internal_manual|internal_test_mock/);
  });

  it('says which can run: the five REST profiles (one connector) yes, the planned vendors no', () => {
    const byKey = Object.fromEntries(controller.list().map((d) => [d.key, [d.status, d.executable]]));
    expect(byKey).toEqual({
      generic_rest_api: ['implemented', true],
      custom_pms: ['implemented', true],
      custom_epms: ['implemented', true],
      other_erp: ['implemented', true],
      other_crm: ['implemented', true],
      salesforce_crm: ['planned', false],
      sap_erp: ['planned', false],
      oracle_erp: ['planned', false],
    });
  });

  it('hands each descriptor the categories of ITS OWN profile: Generic REST API its five, nobody else any (a bare .map(toDescriptor) would have handed it the array index)', () => {
    const descriptors = controller.list();
    const generic = descriptors.find((d) => d.key === 'generic_rest_api');

    expect(generic?.categories.map((option) => [option.category, option.profileKey])).toEqual([
      ['pms', 'custom_pms'],
      ['epms', 'custom_epms'],
      ['erp', 'other_erp'],
      ['crm', 'other_crm'],
      ['other_external', 'generic_rest_api'],
    ]);
    for (const d of descriptors.filter((other) => other.key !== 'generic_rest_api')) expect(d.categories).toEqual([]);
  });

  it('lets the web draw ONE entry for the connector: only Generic REST API and the three planned vendors name no connector, and the four system categories name Generic REST API', () => {
    const descriptors = controller.list();

    expect(descriptors.filter((d) => d.categoryOf === null).map((d) => d.key).sort()).toEqual(['generic_rest_api', 'oracle_erp', 'salesforce_crm', 'sap_erp']);
    expect(descriptors.filter((d) => d.categoryOf === 'generic_rest_api').map((d) => d.key).sort()).toEqual(['custom_epms', 'custom_pms', 'other_crm', 'other_erp']);
  });
});
