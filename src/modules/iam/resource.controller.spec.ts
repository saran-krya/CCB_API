import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { IamService } from './iam.service';
import { ResourceController } from './resource.controller';

/**
 * The Policy editor's "Choose a resource" list is the editor's OWN scope, decided from who asks and — for the SUPER_ADMIN, the one cross-scope identity — the context its request names
 * (PermissionGuard records it from the X-CCB-Scope header / `?scope=` on the principal). A client cannot ask for the other scope's list by sending anything else.
 */
describe('ResourceController.findAllWithActions — the scope the picker is built for', () => {
  let iam: { findAllResourcesWithActions: jest.Mock; findAllResources: jest.Mock };
  let controller: ResourceController;

  const staff = (roleName: string, extra: Record<string, unknown> = {}) => ({ sub: 7, roleName, roleNames: [roleName], roleIds: [1], type: 'staff', ...extra }) as never;

  beforeEach(() => {
    iam = { findAllResourcesWithActions: jest.fn().mockResolvedValue([]), findAllResources: jest.fn().mockResolvedValue([]) };
    controller = new ResourceController(iam as unknown as IamService);
  });

  it('a Business administrator is offered the Business list, whatever scope its request names', async () => {
    await controller.findAllWithActions(staff('BUSINESS_ADMIN', { requestedScope: RBAC_SCOPE.SYSTEM }));
    expect(iam.findAllResourcesWithActions).toHaveBeenCalledWith(RBAC_SCOPE.BUSINESS);
  });

  it('a System administrator is offered the System list, whatever scope its request names', async () => {
    await controller.findAllWithActions(staff('SYSTEM_ADMIN', { platformScope: true, requestedScope: RBAC_SCOPE.BUSINESS }));
    expect(iam.findAllResourcesWithActions).toHaveBeenCalledWith(RBAC_SCOPE.SYSTEM);
  });

  it('the SUPER_ADMIN is offered the list of the context its request names — one at a time', async () => {
    await controller.findAllWithActions(staff('SUPER_ADMIN', { requestedScope: RBAC_SCOPE.BUSINESS }));
    expect(iam.findAllResourcesWithActions).toHaveBeenLastCalledWith(RBAC_SCOPE.BUSINESS);

    await controller.findAllWithActions(staff('SUPER_ADMIN', { requestedScope: RBAC_SCOPE.SYSTEM }));
    expect(iam.findAllResourcesWithActions).toHaveBeenLastCalledWith(RBAC_SCOPE.SYSTEM);
  });
});
