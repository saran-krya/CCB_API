import { CommunityService } from './community.service';
import { CommunityStatus } from './entities/community.entity';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { StatusSource } from '../../common/entities/status-source.enum';

/**
 * Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md):
 * CommunityService.updateStatus() now (1) stamps `statusSource = MANUAL` — the only write path for status
 * that exists today — and (2) records the richer ACTIVATE/DEACTIVATE audit action (already defined in
 * audit.constants.ts, previously used only by the Meter module) instead of the generic UPDATE every other
 * field change still uses. Both are purely additive: every other field CommunityService.updateStatus()
 * already wrote (status itself, the audit module/entityId/oldValue/newValue/performedBy) is unchanged.
 */
describe('CommunityService.updateStatus — statusSource and audit action (Phase 1)', () => {
  let service: CommunityService;
  let communities: { findOne: jest.Mock; save: jest.Mock };
  let audit: { record: jest.Mock };

  const existing = (status: CommunityStatus) => ({ id: 2, name: 'Azizi Pearl', code: 'AZP', status, statusSource: null });

  beforeEach(() => {
    communities = { findOne: jest.fn(), save: jest.fn((e) => e) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new CommunityService(communities as never, {} as never, audit as never, {} as never);
  });

  it('stamps statusSource = MANUAL when activating', async () => {
    communities.findOne.mockResolvedValue(existing(CommunityStatus.INACTIVE));

    const saved = await service.updateStatus(2, { status: CommunityStatus.ACTIVE }, 42);

    expect(saved.statusSource).toBe(StatusSource.MANUAL);
    expect(communities.save).toHaveBeenCalledWith(expect.objectContaining({ status: CommunityStatus.ACTIVE, statusSource: StatusSource.MANUAL }));
  });

  it('records AUDIT_ACTION.ACTIVATE when the new status is ACTIVE', async () => {
    communities.findOne.mockResolvedValue(existing(CommunityStatus.INACTIVE));

    await service.updateStatus(2, { status: CommunityStatus.ACTIVE }, 42);

    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ moduleName: AUDIT_MODULE.COMMUNITIES, action: AUDIT_ACTION.ACTIVATE, performedBy: 42 }),
    );
  });

  it('records AUDIT_ACTION.DEACTIVATE for any non-ACTIVE new status (inactive, pending, or archived)', async () => {
    for (const target of [CommunityStatus.INACTIVE, CommunityStatus.PENDING, CommunityStatus.ARCHIVED]) {
      audit.record.mockClear();
      communities.findOne.mockResolvedValue(existing(CommunityStatus.ACTIVE));

      await service.updateStatus(2, { status: target }, 42);

      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: AUDIT_ACTION.DEACTIVATE }));
    }
  });

  it('still records the unchanged oldValue/newValue shape', async () => {
    communities.findOne.mockResolvedValue(existing(CommunityStatus.ACTIVE));

    await service.updateStatus(2, { status: CommunityStatus.INACTIVE }, 42);

    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ oldValue: { status: CommunityStatus.ACTIVE }, newValue: { status: CommunityStatus.INACTIVE } }),
    );
  });
});
