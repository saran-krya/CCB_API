import { ConflictException, NotFoundException } from '@nestjs/common';
import { PhaseService } from './phase.service';
import { Phase } from './entities/phase.entity';
import { AuditService } from '../../audit/audit.service';
import { DevelopmentService } from '../development/development.service';

// Isolated unit tests for PhaseService.remove's safety check — same pattern as
// DevelopmentService.remove / RoleService.remove: deletion must be blocked while any non-deleted
// Property is still assigned to this Phase. Every dependency mocked, no real database connection.
describe('PhaseService.remove — safety checks', () => {
  let service: PhaseService;
  let phaseRepo: { findOne: jest.Mock };
  let propertyRepo: { findOne: jest.Mock };
  let developmentService: { findOneEntity: jest.Mock };
  let auditService: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let managerCount: jest.Mock;
  let managerSoftRemove: jest.Mock;
  let qbGetOne: jest.Mock;

  const PHASE = { id: 11, name: 'Phase 1', code: 'AZR-N-P1', status: 'active' } as Phase;

  beforeEach(() => {
    phaseRepo = { findOne: jest.fn().mockResolvedValue(PHASE) };
    propertyRepo = { findOne: jest.fn() };
    developmentService = { findOneEntity: jest.fn() };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    qbGetOne = jest.fn().mockResolvedValue(PHASE);
    managerCount = jest.fn().mockResolvedValue(0);
    managerSoftRemove = jest.fn().mockResolvedValue(PHASE);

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

    service = new PhaseService(
      phaseRepo as any,
      propertyRepo as any,
      developmentService as unknown as DevelopmentService,
      auditService as unknown as AuditService,
      dataSource as any,
    );
  });

  it('rejects deletion when a non-deleted property is still assigned to this phase', async () => {
    managerCount.mockResolvedValue(2);

    const error: ConflictException = await service.remove(11).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/2 active properties/);
    expect(managerSoftRemove).not.toHaveBeenCalled();
  });

  it('pluralizes the active-property count correctly for exactly one', async () => {
    managerCount.mockResolvedValue(1);

    await expect(service.remove(11)).rejects.toThrow(/1 active property assigned/);
  });

  it('soft-deletes and audits once no property depends on it', async () => {
    const result = await service.remove(11, 42);

    expect(managerSoftRemove).toHaveBeenCalledWith(PHASE);
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ moduleName: 'phases', entityId: 11, action: 'DELETE', performedBy: 42 }),
    );
    expect(result).toEqual({ deleted: true });
  });

  it('raises 404 when the phase no longer exists at lock time', async () => {
    qbGetOne.mockResolvedValue(null);

    await expect(service.remove(999)).rejects.toThrow(NotFoundException);
    expect(managerSoftRemove).not.toHaveBeenCalled();
  });
});
