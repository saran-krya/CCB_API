import { ExecutionContext, ForbiddenException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { SourceOnlyMasterData } from '../decorators/source-only-master-data.decorator';
import { CommunityController } from '../../modules/community/community.controller';
import { PropertyController } from '../../modules/property/property.controller';
import { UnitController } from '../../modules/unit/unit.controller';
import {
  MASTER_DATA_SOURCE_ONLY_CODE,
  masterDataSourceOnlyMessage,
  SOURCE_ONLY_MASTER_DATA_KEY,
  SourceOnlyMasterDataGuard,
} from './source-only-master-data.guard';

class SampleController {
  @SourceOnlyMasterData('Widgets')
  create() {
    return 'created';
  }
}

describe('SourceOnlyMasterDataGuard', () => {
  const guard = new SourceOnlyMasterDataGuard(new Reflector());
  const context = {
    getHandler: () => SampleController.prototype.create,
    getClass: () => SampleController,
  } as unknown as ExecutionContext;

  it('refuses every caller with 403 MASTER_DATA_SOURCE_ONLY and names the entity', () => {
    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    try {
      guard.canActivate(context);
    } catch (error) {
      const forbidden = error as ForbiddenException;
      expect(forbidden.getStatus()).toBe(403);
      expect(forbidden.getResponse()).toEqual({
        code: MASTER_DATA_SOURCE_ONLY_CODE,
        message: masterDataSourceOnlyMessage('Widgets'),
      });
    }
    expect(masterDataSourceOnlyMessage('Widgets')).toContain('approved external source integration');
    expect(masterDataSourceOnlyMessage('Widgets')).toContain('Manual creation and Excel/CSV import are disabled');
  });

  it('the decorator carries the entity name and the guard together', () => {
    expect(Reflect.getMetadata(SOURCE_ONLY_MASTER_DATA_KEY, SampleController.prototype.create)).toBe('Widgets');
    expect(Reflect.getMetadata(GUARDS_METADATA, SampleController.prototype.create)).toContain(SourceOnlyMasterDataGuard);
  });
});

// Master data comes from the approved external source integration only. The routes that create records (a create and an
// Excel/CSV import per entity) must therefore stay closed on the SERVER — hiding the buttons in the web app is not a
// restriction. This reads the routes straight from the controllers, so a POST route added later without the guard fails here.
describe('hierarchy controllers: every route that creates records is closed', () => {
  const CONTROLLERS: Array<[string, new (...args: never[]) => object]> = [
    ['Community', CommunityController],
    ['Property', PropertyController],
    ['Unit', UnitController],
  ];

  it.each(CONTROLLERS)('%s: the create route and the import route are both guarded', (_name, controller) => {
    const prototype = controller.prototype as Record<string, unknown>;
    const postRoutes = Object.getOwnPropertyNames(prototype).filter(
      (key) => key !== 'constructor' && typeof prototype[key] === 'function' && Reflect.getMetadata(METHOD_METADATA, prototype[key] as object) === RequestMethod.POST,
    );

    // create + import
    expect(postRoutes).toHaveLength(2);

    // A failure lists the offending routes by name.
    const withoutGuard = postRoutes.filter((route) => !(Reflect.getMetadata(GUARDS_METADATA, prototype[route] as object) ?? []).includes(SourceOnlyMasterDataGuard));
    const withoutEntityName = postRoutes.filter((route) => typeof Reflect.getMetadata(SOURCE_ONLY_MASTER_DATA_KEY, prototype[route] as object) !== 'string');
    expect(withoutGuard).toEqual([]);
    expect(withoutEntityName).toEqual([]);
  });
});
