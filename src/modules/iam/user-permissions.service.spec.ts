import { NotFoundException } from '@nestjs/common';
import { ROLES } from '@app/common/constants/global';
import { UserPermissionsService } from './user-permissions.service';

// The User Details > Permissions table is searched, type-filtered, sorted and paged HERE, not in the browser.
// Inline policies keep the BUSINESS_ADMIN-only boundary they have everywhere else (UserInlinePolicyController): for any other viewer — a
// delegated role, and the platform administrator too — they are neither returned nor offered as a type option. A platform administrator
// (SUPER_ADMIN) sees the permissions of platform administrators only: a business user's account does not exist for it (404).
describe('UserPermissionsService.list', () => {
  const role = (id: number, roleName: string, label: string | null) => ({ role: { id, roleName, userCategory: label ? { label } : null } });

  let service: UserPermissionsService;
  let usersRepo: { exist: jest.Mock };
  let userRolesRepo: { find: jest.Mock };
  let inlineRepo: { find: jest.Mock };

  const superAdmin = { sub: 1, email: 'a@x', roleId: 1, roleName: ROLES.SUPER_ADMIN, roleNames: [ROLES.SUPER_ADMIN] } as any;
  // A platform-ONLY administrator: its principal carries `platformScope` (JwtStrategy sets it from the live roles), which is how actorFrom() recognises one that is not the SUPER_ADMIN.
  const systemAdmin = { sub: 4, email: 'd@x', roleId: 6, roleName: ROLES.SYSTEM_ADMIN, roleNames: [ROLES.SYSTEM_ADMIN], platformScope: true } as any;
  const businessAdmin = { sub: 3, email: 'c@x', roleId: 3, roleName: ROLES.BUSINESS_ADMIN, roleNames: [ROLES.BUSINESS_ADMIN] } as any;
  const staff = { sub: 2, email: 'b@x', roleId: 2, roleName: 'FINANCE', roleNames: ['FINANCE'] } as any;
  const q = (over: Record<string, unknown> = {}) =>
    ({ page: 1, limit: 10, sortBy: 'name', sortOrder: 'ASC', ...over }) as any;

  beforeEach(() => {
    usersRepo = { exist: jest.fn().mockResolvedValue(true) };
    userRolesRepo = {
      find: jest.fn().mockResolvedValue([role(4, 'FINANCE', 'Internal'), role(3, 'OPERATIONS', 'Field'), role(9, 'BILLING', null)]),
    };
    inlineRepo = { find: jest.fn().mockResolvedValue([{ id: 5, name: 'Temp audit access' }]) };
    service = new UserPermissionsService(usersRepo as any, userRolesRepo as any, inlineRepo as any);
  });

  it('404s for a user that does not exist', async () => {
    usersRepo.exist.mockResolvedValue(false);
    await expect(service.list(99, q(), businessAdmin)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('a SYSTEM_ADMIN (platform-only) reading a BUSINESS user\'s permissions gets a 404 — that account does not exist for it — and nothing is loaded', async () => {
    // the target holds business roles only (FINANCE / OPERATIONS / BILLING)
    await expect(service.list(7, q(), systemAdmin)).rejects.toBeInstanceOf(NotFoundException);
    expect(inlineRepo.find).not.toHaveBeenCalled();
  });

  it('a SYSTEM_ADMIN reading ANOTHER system administrator\'s permissions sees the roles — never the inline policies, which are the business administrator\'s', async () => {
    userRolesRepo.find.mockResolvedValue([role(6, 'SYSTEM_ADMIN', 'Internal')]);

    const result = await service.list(7, q(), systemAdmin);

    expect(result.items.map((r) => r.key)).toEqual(['role:6']);
    expect(inlineRepo.find).not.toHaveBeenCalled();
    expect(result.meta.typeOptions).toEqual([{ value: 'role', label: 'Role' }]);
  });

  it("the owner's own account (it holds SUPER_ADMIN) is a 404 for a SYSTEM_ADMIN — it exists for a super administrator alone — and nothing is loaded", async () => {
    userRolesRepo.find.mockResolvedValue([role(1, 'SUPER_ADMIN', 'Internal')]);

    await expect(service.list(1, q(), systemAdmin)).rejects.toBeInstanceOf(NotFoundException);
    expect(inlineRepo.find).not.toHaveBeenCalled();
  });

  it('the SUPER_ADMIN reads the accounts of its ACTIVE CONTEXT: in System the owner\'s roles (no inline policies), in Business a business user\'s roles and inline policies — and not the other area\'s', async () => {
    const inSystem = { ...superAdmin, requestedScope: 'SYSTEM' };
    const inBusiness = { ...superAdmin, requestedScope: 'BUSINESS' };

    userRolesRepo.find.mockResolvedValue([role(1, 'SUPER_ADMIN', 'Internal')]);
    const owner = await service.list(1, q(), inSystem);
    expect(owner.items.map((r) => r.key)).toEqual(['role:1']);
    await expect(service.list(1, q(), inBusiness)).rejects.toThrow(NotFoundException); // a System account is not found in Business Administration

    userRolesRepo.find.mockResolvedValue([role(4, 'FINANCE', 'Internal')]);
    const business = await service.list(7, q(), inBusiness);
    expect(business.items.map((r) => r.key)).toEqual(['role:4', 'inline:5']);
    await expect(service.list(7, q(), inSystem)).rejects.toThrow(NotFoundException); // a business account is not found in System Administration
  });

  it('returns roles and inline policies to a BUSINESS_ADMIN, with both type options', async () => {
    const result = await service.list(7, q(), businessAdmin);
    expect(result.items.map((r) => r.key)).toEqual(['role:9', 'role:4', 'role:3', 'inline:5']);
    expect(result.meta.typeOptions).toEqual([
      { value: 'role', label: 'Role' },
      { value: 'inline', label: 'Inline policy' },
    ]);
  });

  it('never loads or returns inline policies for anyone else, and does not offer the type', async () => {
    const result = await service.list(7, q(), staff);
    expect(inlineRepo.find).not.toHaveBeenCalled();
    expect(result.items.every((r) => r.kind === 'role')).toBe(true);
    expect(result.meta.typeOptions).toEqual([{ value: 'role', label: 'Role' }]);
  });

  it('asking a viewer who is not a BUSINESS_ADMIN for the inline type is an empty list, not an error', async () => {
    const result = await service.list(7, q({ type: 'inline' }), staff);
    expect(result.items).toEqual([]);
    expect(result.pagination.total).toBe(0);
  });

  it('filters by type', async () => {
    const result = await service.list(7, q({ type: 'inline' }), businessAdmin);
    expect(result.items.map((r) => r.key)).toEqual(['inline:5']);
  });

  it('searches the name, type, attached-via and user category (case-insensitive)', async () => {
    expect((await service.list(7, q({ search: 'finan' }), businessAdmin)).items.map((r) => r.key)).toEqual(['role:4']);
    expect((await service.list(7, q({ search: 'FIELD' }), businessAdmin)).items.map((r) => r.key)).toEqual(['role:3']);
    expect((await service.list(7, q({ search: 'inline' }), businessAdmin)).items.map((r) => r.key)).toEqual(['inline:5']);
  });

  it('sorts by the requested column and direction', async () => {
    const desc = await service.list(7, q({ sortOrder: 'DESC' }), businessAdmin);
    expect(desc.items.map((r) => r.name)).toEqual(['Temp audit access', 'OPERATIONS', 'FINANCE', 'BILLING']);
    const byType = await service.list(7, q({ sortBy: 'type' }), businessAdmin);
    // "Inline policy" < "Role" alphabetically, so ascending puts the inline policy first.
    expect(byType.items.map((r) => r.kind)).toEqual(['inline', 'role', 'role', 'role']);
  });

  it('pages the result and reports the total, clamping a page past the end to the last one', async () => {
    const first = await service.list(7, q({ limit: 3 }), businessAdmin);
    expect(first.items).toHaveLength(3);
    expect(first.pagination).toEqual({ page: 1, limit: 3, total: 4, totalPages: 2 });
    const beyond = await service.list(7, q({ limit: 3, page: 9 }), businessAdmin);
    expect(beyond.pagination.page).toBe(2);
    expect(beyond.items.map((r) => r.key)).toEqual(['inline:5']);
  });

  it('skips a role that was soft-deleted after it was assigned', async () => {
    userRolesRepo.find.mockResolvedValue([{ role: null }, role(4, 'FINANCE', 'Internal')]);
    const result = await service.list(7, q({ type: 'role' }), businessAdmin);
    expect(result.items.map((r) => r.key)).toEqual(['role:4']);
  });
});
