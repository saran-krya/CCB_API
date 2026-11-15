import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ProviderAssignmentService } from './provider-assignment.service';
import { ProviderAssignment } from './entities/provider-assignment.entity';
import { ProviderRole } from './entities/provider-role.entity';
import { CspAssignmentMode } from './entities/csp-assignment-settings.entity';
import { AuditService } from '../../audit/audit.service';
import { ProviderService } from './provider.service';
import { CspAssignmentSettingsService } from './csp-assignment-settings.service';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';

// Isolated unit tests for ProviderAssignmentService.create's SINGLE-mode conflict enforcement —
// the confirmed requirement: "only one conflicting active CSP assignment may exist for the same
// Community and applicable scope... backend validation is mandatory... concurrent requests must
// not bypass the restriction." Every dependency mocked, no real database connection.
describe('ProviderAssignmentService.create — SINGLE mode', () => {
  let service: ProviderAssignmentService;
  let assignmentRepo: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  let providerService: { holdsRole: jest.Mock };
  let cspSettings: { getMode: jest.Mock };
  let auditService: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };

  let communityLock: jest.Mock;
  let propertyLock: jest.Mock;
  let conflictQuery: { andWhere: jest.Mock; getOne: jest.Mock };
  let managerCreate: jest.Mock;
  let managerSave: jest.Mock;
  let getRepository: jest.Mock;

  const PROVIDER_ID = 1;
  const COMMUNITY_ID = 10;
  const SAVED_ASSIGNMENT = { id: 999 } as ProviderAssignment;

  function buildLockQb(result: unknown) {
    return {
      leftJoinAndSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      setLock: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(result),
    };
  }

  beforeEach(() => {
    assignmentRepo = { findOne: jest.fn().mockResolvedValue({ id: 999, provider: {}, community: {}, property: null }), createQueryBuilder: jest.fn() };
    providerService = { holdsRole: jest.fn().mockResolvedValue(true) };
    cspSettings = { getMode: jest.fn().mockResolvedValue(CspAssignmentMode.SINGLE) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    communityLock = jest.fn().mockResolvedValue({ id: COMMUNITY_ID } as Community);
    propertyLock = jest.fn().mockResolvedValue(null);
    conflictQuery = {
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null), // no conflict by default
    };
    managerCreate = jest.fn((_entity, data) => data);
    managerSave = jest.fn().mockImplementation((_entity, data) => Promise.resolve({ ...data, id: SAVED_ASSIGNMENT.id }));

    getRepository = jest.fn().mockImplementation((entity) => {
      if (entity === Community) return { createQueryBuilder: jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: communityLock }) };
      if (entity === Property) return { createQueryBuilder: jest.fn().mockReturnValue(buildLockQb(null)), findOne: propertyLock };
      if (entity === ProviderAssignment) {
        return {
          createQueryBuilder: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnThis(),
            andWhere: conflictQuery.andWhere,
            getOne: conflictQuery.getOne,
          }),
        };
      }
      throw new Error(`Unexpected entity in test: ${entity}`);
    });

    const manager = { getRepository, create: managerCreate, save: managerSave };
    dataSource = { transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)) };

    service = new ProviderAssignmentService(
      assignmentRepo as any,
      providerService as unknown as ProviderService,
      cspSettings as unknown as CspAssignmentSettingsService,
      auditService as unknown as AuditService,
      dataSource as any,
    );
  });

  const baseDto = {
    providerId: PROVIDER_ID,
    role: ProviderRole.CSP,
    communityId: COMMUNITY_ID,
    effectiveFrom: '2026-01-01',
  };

  it('the first assignment for a brand-new scope succeeds', async () => {
    const result = await service.create(baseDto);
    expect(managerSave).toHaveBeenCalled();
    expect(result.id).toBe(SAVED_ASSIGNMENT.id);
    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({ moduleName: 'providers', action: 'CREATE' }),
      expect.anything(),
    );
  });

  it('rejects a second, conflicting active assignment for the same community+role under SINGLE policy', async () => {
    conflictQuery.getOne.mockResolvedValue({ id: 1 } as ProviderAssignment); // an overlapping active row exists

    await expect(service.create(baseDto)).rejects.toThrow(ConflictException);
    expect(managerSave).not.toHaveBeenCalled();
  });

  it('an EXPIRED assignment does not block a new one (expired rows are excluded by the overlap query itself)', async () => {
    // The overlap query filters on status=active AND date-range overlap at the DB/query-builder
    // level — an expired row's effectiveTo < the new effectiveFrom means it simply isn't returned.
    // This test documents that contract: with no overlapping row returned, creation succeeds.
    conflictQuery.getOne.mockResolvedValue(null);

    await expect(service.create(baseDto)).resolves.toBeDefined();
  });

  it('an INACTIVE assignment does not block a new one (status=active is part of the overlap query)', async () => {
    conflictQuery.getOne.mockResolvedValue(null); // an inactive row is excluded by the query's own status filter
    await expect(service.create(baseDto)).resolves.toBeDefined();
  });

  it('locks the Community row (PESSIMISTIC_WRITE) before checking for conflicts — closes the "first assignment ever" race', async () => {
    await service.create(baseDto);
    expect(communityLock).toHaveBeenCalledTimes(1);
    expect(conflictQuery.getOne).toHaveBeenCalledTimes(1);
  });

  it('a Property-level override is conflict-checked even when the global policy is MULTIPLE (overrides are always single)', async () => {
    cspSettings.getMode.mockResolvedValue(CspAssignmentMode.MULTIPLE);
    propertyLock = jest.fn();
    getRepository.mockImplementation((entity) => {
      if (entity === Community) return { createQueryBuilder: jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: communityLock }) };
      if (entity === Property) {
        return {
          createQueryBuilder: jest.fn().mockReturnValue({
            leftJoinAndSelect: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            setLock: jest.fn().mockReturnThis(),
            getOne: jest.fn().mockResolvedValue({ id: 5, community: { id: COMMUNITY_ID } }),
          }),
        };
      }
      if (entity === ProviderAssignment) {
        return { createQueryBuilder: jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), andWhere: conflictQuery.andWhere, getOne: conflictQuery.getOne }) };
      }
      throw new Error('unexpected');
    });
    conflictQuery.getOne.mockResolvedValue({ id: 1 });

    await expect(service.create({ ...baseDto, propertyId: 5 })).rejects.toThrow(ConflictException);
  });

  it('rejects when the provider does not hold the role being assigned', async () => {
    providerService.holdsRole.mockResolvedValue(false);
    await expect(service.create(baseDto)).rejects.toThrow(BadRequestException);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rejects an effectiveTo earlier than effectiveFrom before any DB work', async () => {
    await expect(service.create({ ...baseDto, effectiveTo: '2025-01-01' })).rejects.toThrow(BadRequestException);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('rejects when the community does not exist', async () => {
    communityLock.mockResolvedValue(null);
    await expect(service.create(baseDto)).rejects.toThrow(NotFoundException);
  });

  it('rejects a property-scoped assignment whose property belongs to a DIFFERENT community', async () => {
    getRepository.mockImplementation((entity) => {
      if (entity === Community) return { createQueryBuilder: jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), setLock: jest.fn().mockReturnThis(), getOne: communityLock }) };
      if (entity === Property) {
        return {
          createQueryBuilder: jest.fn().mockReturnValue({
            leftJoinAndSelect: jest.fn().mockReturnThis(),
            where: jest.fn().mockReturnThis(),
            setLock: jest.fn().mockReturnThis(),
            getOne: jest.fn().mockResolvedValue({ id: 5, community: { id: 999999 } }),
          }),
        };
      }
      throw new Error('unexpected');
    });

    await expect(service.create({ ...baseDto, propertyId: 5 })).rejects.toThrow(ConflictException);
  });
});
