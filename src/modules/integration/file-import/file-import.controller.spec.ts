import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../../common/decorators/permission.decorator';
import { ROLES_KEY } from '../../../common/decorators/roles.decorator';
import { ROUTE_SCOPE, ROUTE_SCOPE_KEY } from '../../../common/decorators/route-scope.decorator';
import { FileImportController } from './file-import.controller';

/** The file import writes real data and leaves a history, so it takes the permissions a sync takes: SYNC to preview and import, VIEW to read the column guide. Every route names its own. */
describe('FileImportController authorization', () => {
  const route = (name: keyof FileImportController) => FileImportController.prototype[name] as unknown as () => unknown;
  const permissionsOf = (name: keyof FileImportController) => Reflect.getMetadata(PERMISSION_KEY, route(name));

  it('is a business route with no class-level permission and no roles', () => {
    expect(Reflect.getMetadata(ROUTE_SCOPE_KEY, FileImportController)).toBe(ROUTE_SCOPE.BUSINESS);
    expect(Reflect.getMetadata(PERMISSION_KEY, FileImportController)).toBeUndefined();
    expect(Reflect.getMetadata(ROLES_KEY, FileImportController)).toBeUndefined();
  });

  it('every route carries its own @Permission', () => {
    for (const name of Object.getOwnPropertyNames(FileImportController.prototype).filter((n) => n !== 'constructor')) {
      expect((Reflect.getMetadata(PERMISSION_KEY, route(name as keyof FileImportController)) as string[] | undefined)?.length).toBeGreaterThan(0);
    }
  });

  it('previewing and importing need INTEGRATION_SOURCE_SYNC; the column guide needs INTEGRATION_SOURCE_VIEW', () => {
    expect(permissionsOf('preview')).toEqual([ACTION_CODES.INTEGRATION_SOURCE_SYNC]);
    expect(permissionsOf('import')).toEqual([ACTION_CODES.INTEGRATION_SOURCE_SYNC]);
    expect(permissionsOf('guide')).toEqual([ACTION_CODES.INTEGRATION_SOURCE_VIEW]);
  });
});
