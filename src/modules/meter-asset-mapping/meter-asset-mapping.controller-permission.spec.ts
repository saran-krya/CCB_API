import { ExecutionContext, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { rolePermissionsMock } from '../../../test/helpers/role-permissions.mock';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { MeterAssetMappingController } from './meter-asset-mapping.controller';

/**
 * Who may do what with the meter asset mapping, proved against the REAL @Permission metadata and the REAL PermissionGuard (not a copy of what the code is believed to say):
 *  - every route that reads needs the meter list codes (METER_VIEW or METER_INVENTORY_VIEW);
 *  - EVERY route that changes anything — importing, previewing (it reads a provider's data through CCB's identity table), resolving, retrying, approving, rejecting — needs the very codes that map a meter
 *    to a unit by hand (METER_MAPPING or METER_INVENTORY_EDIT). A role that cannot map a meter cannot map one through a file;
 *  - a role holding only a view code is refused every one of them.
 */
const VIEW = [ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW];
const WRITE = [ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT];

const proto = MeterAssetMappingController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
const routes = Object.getOwnPropertyNames(proto).filter((name) => name !== 'constructor' && typeof proto[name] === 'function');
const verbOf = (name: string): RequestMethod => Reflect.getMetadata(METHOD_METADATA, proto[name]);
// `candidates` is a GET, but it exists only to resolve a reference — the choice a person makes with the right to map meters — so it needs the same codes as the change itself
const GET_NEEDING_WRITE_CODES = ['candidates'];
const readRoutes = routes.filter((name) => verbOf(name) === RequestMethod.GET && !GET_NEEDING_WRITE_CODES.includes(name));
const writeRoutes = routes.filter((name) => verbOf(name) === RequestMethod.POST || GET_NEEDING_WRITE_CODES.includes(name));

describe('MeterAssetMappingController — permissions', () => {
  let guard: PermissionGuard;
  let rolesHaveAction: jest.Mock;

  beforeEach(async () => {
    rolesHaveAction = jest.fn();
    const moduleRef = await Test.createTestingModule({ providers: [PermissionGuard, { provide: RolePermissionsService, useValue: rolePermissionsMock(rolesHaveAction) }] }).compile();
    guard = moduleRef.get(PermissionGuard);
  });

  const codesOf = (name: string): string[] => Reflect.getMetadata(PERMISSION_KEY, proto[name]) as string[];
  const contextFor = (name: string): ExecutionContext =>
    ({
      getHandler: () => proto[name],
      getClass: () => MeterAssetMappingController,
      switchToHttp: () => ({ getRequest: () => ({ user: { sub: 1, roleId: 3, roleName: 'TEST_ROLE', roleIds: [3], roleNames: ['TEST_ROLE'], type: 'staff' } }) }),
    }) as unknown as ExecutionContext;
  const grantOnly = (...granted: string[]) => rolesHaveAction.mockImplementation((_roleIds: number[], code: string) => Promise.resolve(granted.includes(code)));

  it('the controller really has the routes this suite classifies (a new route cannot slip in unclassified)', () => {
    expect(readRoutes.length).toBeGreaterThanOrEqual(7);
    expect(writeRoutes.length).toBeGreaterThanOrEqual(8);
    expect([...readRoutes, ...writeRoutes].sort()).toEqual([...routes].sort());
  });

  it.each(readRoutes)('%s (a read) needs METER_VIEW or METER_INVENTORY_VIEW — and nothing that changes data', (name) => {
    expect([...codesOf(name)].sort()).toEqual([...VIEW].sort());
  });

  it.each(writeRoutes)('%s (a change, a preview or a retry) needs METER_MAPPING or METER_INVENTORY_EDIT — the codes that map a meter by hand', (name) => {
    expect([...codesOf(name)].sort()).toEqual([...WRITE].sort());
  });

  it.each(writeRoutes)('%s: a role that may only VIEW meters is refused', async (name) => {
    grantOnly(ACTION_CODES.METER_VIEW, ACTION_CODES.METER_INVENTORY_VIEW);
    expect(await guard.canActivate(contextFor(name))).toBe(false);
  });

  it.each(writeRoutes)('%s: a role with no meter permission at all is refused', async (name) => {
    grantOnly();
    expect(await guard.canActivate(contextFor(name))).toBe(false);
  });

  it.each(writeRoutes)('%s: a role that may map meters is let in (either code is enough)', async (name) => {
    grantOnly(ACTION_CODES.METER_MAPPING);
    expect(await guard.canActivate(contextFor(name))).toBe(true);
    grantOnly(ACTION_CODES.METER_INVENTORY_EDIT);
    expect(await guard.canActivate(contextFor(name))).toBe(true);
  });

  it.each(readRoutes)('%s: a role that may only map meters but not list them is refused a read', async (name) => {
    grantOnly(ACTION_CODES.METER_MAPPING);
    expect(await guard.canActivate(contextFor(name))).toBe(false);
  });
});
