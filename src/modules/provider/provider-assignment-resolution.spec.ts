import { ConflictException, NotFoundException } from '@nestjs/common';
import { ProviderAssignmentService } from './provider-assignment.service';
import { ProviderAssignment } from './entities/provider-assignment.entity';
import { ProviderRole } from './entities/provider-role.entity';
import { CspAssignmentMode } from './entities/csp-assignment-settings.entity';
import { AuditService } from '../../audit/audit.service';
import { ProviderService } from './provider.service';
import { CspAssignmentSettingsService } from './csp-assignment-settings.service';
import { Property } from '../property/entities/property.entity';

// Isolated unit tests for ProviderAssignmentService.resolveForProperty — the deterministic
// resolution strategy (Property override > Community-wide > ambiguous/not-found, NEVER an
// arbitrary pick) required for MULTIPLE mode, where more than one active CSP can exist per
// Community. Every dependency mocked, no real database connection.
describe('ProviderAssignmentService.resolveForProperty', () => {
  let service: ProviderAssignmentService;
  let assignmentRepo: { createQueryBuilder: jest.Mock };
  let dataSource: { getRepository: jest.Mock; transaction: jest.Mock };

  const PROPERTY = { id: 5, community: { id: 10 } } as Property;

  function mockAssignmentFindMany(propertyLevelResult: unknown[], communityLevelResult: unknown[]) {
    let call = 0;
    assignmentRepo.createQueryBuilder.mockImplementation(() => {
      const qb: any = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getMany: jest.fn(() => {
          call += 1;
          // First getMany() call per resolveForProperty invocation is the property-level query,
          // the second (if reached) is the community-level query.
          return Promise.resolve(call % 2 === 1 ? propertyLevelResult : communityLevelResult);
        }),
      };
      return qb;
    });
  }

  beforeEach(() => {
    assignmentRepo = { createQueryBuilder: jest.fn() };
    dataSource = {
      getRepository: jest.fn().mockReturnValue({ findOne: jest.fn().mockResolvedValue(PROPERTY) }),
      transaction: jest.fn(),
    };

    service = new ProviderAssignmentService(
      assignmentRepo as any,
      { holdsRole: jest.fn() } as unknown as ProviderService,
      { getMode: jest.fn().mockResolvedValue(CspAssignmentMode.MULTIPLE) } as unknown as CspAssignmentSettingsService,
      { record: jest.fn() } as unknown as AuditService,
      dataSource as any,
    );
  });

  const PROVIDER_A = { providerId: 1, provider: { name: 'Empower', code: 'EMP' } } as unknown as ProviderAssignment;
  const PROVIDER_B = { providerId: 2, provider: { name: 'Tabreed', code: 'TAB' } } as unknown as ProviderAssignment;

  it('a Property-level override always wins over any Community-wide assignment', async () => {
    mockAssignmentFindMany([PROVIDER_A], [PROVIDER_B]);

    const result = await service.resolveForProperty(5, ProviderRole.CSP);
    expect(result.providerId).toBe(1);
    expect(result.resolvedAt).toBe('property');
  });

  it('falls back to the single active Community-wide assignment when no Property override exists', async () => {
    mockAssignmentFindMany([], [PROVIDER_B]);

    const result = await service.resolveForProperty(5, ProviderRole.CSP);
    expect(result.providerId).toBe(2);
    expect(result.resolvedAt).toBe('community');
  });

  it('throws NotFoundException (never guesses) when nothing is assigned at either level', async () => {
    mockAssignmentFindMany([], []);
    await expect(service.resolveForProperty(5, ProviderRole.CSP)).rejects.toThrow(NotFoundException);
  });

  it('throws a clear ambiguity error (never arbitrarily picks one) when MULTIPLE community-wide assignments exist with no override', async () => {
    mockAssignmentFindMany([], [PROVIDER_A, PROVIDER_B]);

    const error: ConflictException = await service.resolveForProperty(5, ProviderRole.CSP).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/no property-level override/);
  });

  it('throws when more than one Property-level override exists (a data-integrity violation, not a normal case)', async () => {
    mockAssignmentFindMany([PROVIDER_A, PROVIDER_B], []);
    await expect(service.resolveForProperty(5, ProviderRole.CSP)).rejects.toThrow(ConflictException);
  });

  it('raises NotFoundException for a property that does not exist', async () => {
    dataSource.getRepository.mockReturnValue({ findOne: jest.fn().mockResolvedValue(null) });
    await expect(service.resolveForProperty(999, ProviderRole.CSP)).rejects.toThrow(NotFoundException);
  });
});
