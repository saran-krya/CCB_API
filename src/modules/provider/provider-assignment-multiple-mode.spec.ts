import { ProviderAssignmentService } from './provider-assignment.service';
import { ProviderAssignment } from './entities/provider-assignment.entity';
import { ProviderRole } from './entities/provider-role.entity';
import { CspAssignmentMode } from './entities/csp-assignment-settings.entity';
import { AuditService } from '../../audit/audit.service';
import { ProviderService } from './provider.service';
import { CspAssignmentSettingsService } from './csp-assignment-settings.service';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';

// Isolated unit tests for ProviderAssignmentService.create under MULTIPLE policy — the confirmed
// requirement: "multiple CSP assignments may exist for a Community" when the persisted policy is
// MULTIPLE. Every dependency mocked, no real database connection.
describe('ProviderAssignmentService.create — MULTIPLE mode', () => {
  let service: ProviderAssignmentService;
  let assignmentRepo: { findOne: jest.Mock };
  let cspSettings: { getMode: jest.Mock };
  let conflictGetOne: jest.Mock;
  let managerSave: jest.Mock;
  let dataSource: { transaction: jest.Mock };

  beforeEach(() => {
    assignmentRepo = { findOne: jest.fn().mockResolvedValue({ id: 999, provider: {}, community: {}, property: null }) };
    cspSettings = { getMode: jest.fn().mockResolvedValue(CspAssignmentMode.MULTIPLE) };
    conflictGetOne = jest.fn();
    managerSave = jest.fn().mockImplementation((_e, data) => Promise.resolve({ ...data, id: 999 }));

    const getRepository = jest.fn().mockImplementation((entity) => {
      if (entity === Community) return { createQueryBuilder: jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue({ id: 10 }) }) };
      if (entity === Property) return { createQueryBuilder: jest.fn() };
      if (entity === ProviderAssignment) {
        return { createQueryBuilder: jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: conflictGetOne }) };
      }
      throw new Error('unexpected');
    });
    const manager = { getRepository, create: jest.fn((_e, d) => d), save: managerSave };
    dataSource = { transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)) };

    service = new ProviderAssignmentService(
      assignmentRepo as any,
      { holdsRole: jest.fn().mockResolvedValue(true) } as unknown as ProviderService,
      cspSettings as unknown as CspAssignmentSettingsService,
      { record: jest.fn() } as unknown as AuditService,
      dataSource as any,
    );
  });

  const baseDto = { providerId: 1, role: ProviderRole.CSP, communityId: 10, effectiveFrom: '2026-01-01' };

  it('does not run a conflict query at all for a community-scoped CSP assignment under MULTIPLE policy', async () => {
    await service.create(baseDto);
    expect(conflictGetOne).not.toHaveBeenCalled();
    expect(managerSave).toHaveBeenCalled();
  });

  it('a second, third community-scoped CSP assignment for the same community also succeeds (no conflict check runs)', async () => {
    await service.create({ ...baseDto, providerId: 2 });
    await service.create({ ...baseDto, providerId: 3 });
    expect(managerSave).toHaveBeenCalledTimes(2);
  });

  it('BSP assignments remain single-enforced even while the CSP policy is MULTIPLE (BSP has no dynamic policy)', async () => {
    conflictGetOne.mockResolvedValue({ id: 1 }); // an existing active BSP assignment
    await expect(service.create({ ...baseDto, role: ProviderRole.BSP })).rejects.toThrow();
  });
});
