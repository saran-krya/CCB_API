import { IntegrationAccessService } from './integration-access.service';
import { NO_METER_REVIEW_ACCESS } from './integration-source-access';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

/** The live permission check, as the set of action codes the caller's roles hold right now. */
function permissions(held: string[]) {
  return {
    rolesHaveAction: jest.fn(async (_roleIds: number[], code: string, _userId?: number) => held.includes(code)),
    rolesHaveAnyAction: jest.fn(async (_roleIds: number[], codes: string[], _userId?: number) => codes.some((code) => held.includes(code))),
  };
}
const caller = { sub: 9, roleId: 4, roleIds: [4, 5] } as never;

describe('IntegrationAccessService.meterReview (what a person may do to a held external meter beyond running a sync)', () => {
  it('a caller with no roles may do nothing, and nothing is looked up', async () => {
    const perms = permissions([ACTION_CODES.METER_INVENTORY_CREATE, ACTION_CODES.METER_MAPPING]);

    expect(await new IntegrationAccessService(perms as never).meterReview(undefined)).toEqual(NO_METER_REVIEW_ACCESS);
    expect(await new IntegrationAccessService(perms as never).meterReview({ sub: 1, roleId: undefined, roleIds: [] } as never)).toEqual({ createMeter: false, mapMeter: false });
    expect(perms.rolesHaveAction).not.toHaveBeenCalled();
  });

  it('running a sync — even managing the whole integration source — grants neither meter permission', async () => {
    const perms = permissions([ACTION_CODES.INTEGRATION_SOURCE_SYNC, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE]);

    expect(await new IntegrationAccessService(perms as never).meterReview(caller)).toEqual({ createMeter: false, mapMeter: false });
  });

  it('creating a meter needs METER_INVENTORY_CREATE and linking needs METER_MAPPING — each on its own', async () => {
    expect(await new IntegrationAccessService(permissions([ACTION_CODES.METER_INVENTORY_CREATE]) as never).meterReview(caller)).toEqual({ createMeter: true, mapMeter: false });
    expect(await new IntegrationAccessService(permissions([ACTION_CODES.METER_MAPPING]) as never).meterReview(caller)).toEqual({ createMeter: false, mapMeter: true });
    expect(await new IntegrationAccessService(permissions([ACTION_CODES.METER_INVENTORY_CREATE, ACTION_CODES.METER_MAPPING]) as never).meterReview(caller)).toEqual({ createMeter: true, mapMeter: true });
  });

  it('asks about EVERY role of the caller, as that person, and asks again on the next call (nothing is cached)', async () => {
    const perms = permissions([ACTION_CODES.METER_MAPPING]);
    const service = new IntegrationAccessService(perms as never);

    await service.meterReview(caller);
    await service.meterReview(caller);

    expect(perms.rolesHaveAction).toHaveBeenCalledWith([4, 5], ACTION_CODES.METER_INVENTORY_CREATE, 9);
    expect(perms.rolesHaveAction).toHaveBeenCalledWith([4, 5], ACTION_CODES.METER_MAPPING, 9);
    expect(perms.rolesHaveAction).toHaveBeenCalledTimes(4);
  });
});
