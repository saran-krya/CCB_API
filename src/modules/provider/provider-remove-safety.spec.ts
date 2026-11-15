import { ConflictException } from '@nestjs/common';
import { ProviderService } from './provider.service';
import { Provider } from './entities/provider.entity';
import { AuditService } from '../../audit/audit.service';

// Isolated unit tests for ProviderService.remove's safety check — same dependency-check pattern
// already proven on Development/Phase/Role: deletion must be blocked while any non-deleted
// ProviderAssignment still references this Provider. Every dependency mocked, no real database
// connection.
describe('ProviderService.remove — safety checks', () => {
  let service: ProviderService;
  let providerRepo: { findOne: jest.Mock; softRemove: jest.Mock };
  let roleRepo: { count: jest.Mock };
  let auditService: { record: jest.Mock };
  let dataSource: { query: jest.Mock };

  const PROVIDER = { id: 3, name: 'Empower', code: 'EMP', roles: [] } as unknown as Provider;

  beforeEach(() => {
    providerRepo = { findOne: jest.fn().mockResolvedValue(PROVIDER), softRemove: jest.fn().mockResolvedValue(PROVIDER) };
    roleRepo = { count: jest.fn() };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };
    dataSource = { query: jest.fn().mockResolvedValue([{ count: 0 }]) };

    service = new ProviderService(
      providerRepo as any,
      roleRepo as any,
      auditService as unknown as AuditService,
      dataSource as any,
    );
  });

  it('rejects deletion when active provider assignments still reference this provider', async () => {
    dataSource.query.mockResolvedValue([{ count: 2 }]);

    const error: ConflictException = await service.remove(3).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/2 active assignments/);
    expect(providerRepo.softRemove).not.toHaveBeenCalled();
  });

  it('soft-deletes and audits once no assignment depends on it', async () => {
    const result = await service.remove(3, 42);

    expect(providerRepo.softRemove).toHaveBeenCalledWith(PROVIDER);
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ moduleName: 'providers', entityId: 3, action: 'DELETE', performedBy: 42 }),
    );
    expect(result).toEqual({ deleted: true });
  });

  it('holdsRole reflects the role repository count', async () => {
    roleRepo.count.mockResolvedValue(1);
    await expect(service.holdsRole(3, 'CSP' as any)).resolves.toBe(true);
    roleRepo.count.mockResolvedValue(0);
    await expect(service.holdsRole(3, 'BSP' as any)).resolves.toBe(false);
  });
});
