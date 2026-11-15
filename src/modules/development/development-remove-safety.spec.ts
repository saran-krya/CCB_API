import { ConflictException, NotFoundException } from '@nestjs/common';
import { DevelopmentService } from './development.service';
import { Development } from './entities/development.entity';
import { AuditService } from '../../audit/audit.service';
import { CommunityService } from '../community/community.service';

// Isolated unit tests for DevelopmentService.remove's safety check — the same dependency-check
// pattern already proven on RoleService.remove() (see role-remove-safety.spec.ts): deletion must be
// blocked while any non-soft-deleted Phase still belongs to this Development, since the Development
// row's own FK from `phases` is ON DELETE NO ACTION but is never actually triggered by a soft-delete
// (an UPDATE, not a DELETE) — the application-level check is the only real guard. Every dependency
// mocked, no real database connection.
describe('DevelopmentService.remove — safety checks', () => {
  let service: DevelopmentService;
  let developmentRepo: { findOne: jest.Mock };
  let phaseRepo: { findOne: jest.Mock };
  let communityService: { findOneEntity: jest.Mock };
  let auditService: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let managerCount: jest.Mock;
  let managerSoftRemove: jest.Mock;
  let qbGetOne: jest.Mock;

  const DEVELOPMENT = { id: 5, name: 'North Development', code: 'AZR-N', status: 'active' } as Development;

  beforeEach(() => {
    developmentRepo = { findOne: jest.fn().mockResolvedValue(DEVELOPMENT) };
    phaseRepo = { findOne: jest.fn() };
    communityService = { findOneEntity: jest.fn() };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    qbGetOne = jest.fn().mockResolvedValue(DEVELOPMENT);
    managerCount = jest.fn().mockResolvedValue(0);
    managerSoftRemove = jest.fn().mockResolvedValue(DEVELOPMENT);

    const qb = {
      where: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      getOne: qbGetOne,
    };
    const manager = {
      getRepository: jest.fn().mockReturnValue({
        createQueryBuilder: jest.fn().mockReturnValue(qb),
        count: managerCount,
        softRemove: managerSoftRemove,
      }),
    };

    dataSource = {
      transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)),
    };

    service = new DevelopmentService(
      developmentRepo as any,
      phaseRepo as any,
      {} as any, // communityRepository — unused by remove()'s own safety checks
      communityService as unknown as CommunityService,
      auditService as unknown as AuditService,
      dataSource as any,
    );
  });

  it('rejects deletion when a non-deleted phase still belongs to this development', async () => {
    managerCount.mockResolvedValue(3);

    const error: ConflictException = await service.remove(5).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/3 active phases/);
    expect(managerSoftRemove).not.toHaveBeenCalled();
  });

  it('pluralizes the active-phase count correctly for exactly one', async () => {
    managerCount.mockResolvedValue(1);

    await expect(service.remove(5)).rejects.toThrow(/1 active phase —/);
  });

  it('soft-deletes and audits once no phase depends on it', async () => {
    const result = await service.remove(5, 42);

    expect(managerSoftRemove).toHaveBeenCalledWith(DEVELOPMENT);
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ moduleName: 'developments', entityId: 5, action: 'DELETE', performedBy: 42 }),
    );
    expect(result).toEqual({ deleted: true });
  });

  it('locks the development row before counting dependent phases, both inside one transaction', async () => {
    await service.remove(5);

    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(qbGetOne).toHaveBeenCalledTimes(1);
    expect(managerCount).toHaveBeenCalledTimes(1);
  });

  it('raises 404 when the development no longer exists at lock time', async () => {
    qbGetOne.mockResolvedValue(null);

    await expect(service.remove(999)).rejects.toThrow(NotFoundException);
    expect(managerSoftRemove).not.toHaveBeenCalled();
  });
});
