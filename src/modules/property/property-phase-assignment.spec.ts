import { ConflictException } from '@nestjs/common';
import { PropertyService } from './property.service';
import { Property } from './entities/property.entity';
import { AuditService } from '../../audit/audit.service';
import { CommunityService } from '../community/community.service';
import { PhaseService } from '../phase/phase.service';

// PropertyService's optional Phase assignment — the one new validation rule this feature adds: a
// Property's phase (when set) must belong to a Development under the SAME Community as the
// Property itself, never a different one. Every dependency mocked, no real database connection.
describe('PropertyService — optional phase assignment', () => {
  let service: PropertyService;
  let propertyRepo: { findOne: jest.Mock; save: jest.Mock };
  let unitRepo: Record<string, never>;
  let communityService: { findOneEntity: jest.Mock };
  let phaseService: { findOneEntity: jest.Mock };
  let auditService: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };

  const COMMUNITY = { id: 1, name: 'Azizi Rivera' };
  const OTHER_COMMUNITY = { id: 2, name: 'Damac Hills' };
  const PHASE_IN_SAME_COMMUNITY = { id: 7, development: { id: 3, community: { id: 1 } } };
  const PHASE_IN_OTHER_COMMUNITY = { id: 8, development: { id: 4, community: { id: 2 } } };

  beforeEach(() => {
    propertyRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn().mockImplementation((p) => Promise.resolve(p)),
    };
    unitRepo = {};
    communityService = { findOneEntity: jest.fn().mockResolvedValue(COMMUNITY) };
    phaseService = { findOneEntity: jest.fn() };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    const manager = {
      create: jest.fn((_entity, data) => data),
      save: jest.fn().mockImplementation((_entity, data) => Promise.resolve({ id: 100, ...data })),
    };
    dataSource = {
      transaction: jest.fn((cb: (m: unknown) => unknown) => cb(manager)),
    };

    service = new PropertyService(
      propertyRepo as any,
      unitRepo as any,
      communityService as unknown as CommunityService,
      phaseService as unknown as PhaseService,
      auditService as unknown as AuditService,
      dataSource as any,
    );
  });

  it('creates a property with no phase when phaseId is omitted', async () => {
    const saved = await service.create({ communityId: 1, name: 'Tower A', code: 'RIV-A' } as any);

    expect(phaseService.findOneEntity).not.toHaveBeenCalled();
    expect((saved as any).phase).toBeNull();
  });

  it('assigns a phase that belongs to a development under the same community', async () => {
    phaseService.findOneEntity.mockResolvedValue(PHASE_IN_SAME_COMMUNITY);

    const saved = await service.create({ communityId: 1, name: 'Tower A', code: 'RIV-A', phaseId: 7 } as any);

    expect(phaseService.findOneEntity).toHaveBeenCalledWith(7);
    expect((saved as any).phase).toBe(PHASE_IN_SAME_COMMUNITY);
  });

  it('rejects a phase that belongs to a development under a DIFFERENT community', async () => {
    phaseService.findOneEntity.mockResolvedValue(PHASE_IN_OTHER_COMMUNITY);

    const error: ConflictException = await service
      .create({ communityId: 1, name: 'Tower A', code: 'RIV-A', phaseId: 8 } as any)
      .catch((e) => e);

    expect(error).toBeInstanceOf(ConflictException);
    expect(error.message).toMatch(/does not belong to this property's community/);
  });

  it('on update, explicit null clears a previously-assigned phase', async () => {
    propertyRepo.findOne.mockResolvedValue({
      id: 50,
      code: 'RIV-A',
      community: COMMUNITY,
      phase: PHASE_IN_SAME_COMMUNITY,
    } as unknown as Property);

    await service.update(50, { phaseId: null } as any);

    expect(propertyRepo.save).toHaveBeenCalledWith(expect.objectContaining({ phase: null }));
  });

  it('on update, omitting phaseId entirely leaves the current phase assignment untouched', async () => {
    const existing = {
      id: 50,
      code: 'RIV-A',
      community: COMMUNITY,
      phase: PHASE_IN_SAME_COMMUNITY,
    } as unknown as Property;
    propertyRepo.findOne.mockResolvedValue(existing);

    await service.update(50, { name: 'Renamed Tower' } as any);

    expect(phaseService.findOneEntity).not.toHaveBeenCalled();
    expect(propertyRepo.save).toHaveBeenCalledWith(expect.objectContaining({ phase: PHASE_IN_SAME_COMMUNITY }));
  });

  it('on update, re-validates against the property\'s CURRENT community, not a community change in the same call', async () => {
    propertyRepo.findOne.mockResolvedValue({
      id: 50,
      code: 'RIV-A',
      community: COMMUNITY,
      phase: null,
    } as unknown as Property);
    communityService.findOneEntity.mockResolvedValue(OTHER_COMMUNITY);
    phaseService.findOneEntity.mockResolvedValue(PHASE_IN_OTHER_COMMUNITY);

    // Moving the property to community 2 AND assigning a phase that belongs to community 2 in the
    // same call must succeed — the mismatch check uses the property's community AFTER this call's
    // own communityId change is applied, not the stale one it had before the request.
    await service.update(50, { communityId: 2, phaseId: 8 } as any);

    expect(propertyRepo.save).toHaveBeenCalledWith(expect.objectContaining({ phase: PHASE_IN_OTHER_COMMUNITY }));
  });
});
