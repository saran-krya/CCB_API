import { DevelopmentService } from './development.service';
import { DevelopmentStatus } from './entities/development.entity';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { StatusSource } from '../../common/entities/status-source.enum';

/** Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md) — mirrors
 *  community-status-source.spec.ts exactly, for DevelopmentService.updateStatus(). */
describe('DevelopmentService.updateStatus — statusSource and audit action (Phase 1)', () => {
  let service: DevelopmentService;
  let developments: { findOne: jest.Mock; save: jest.Mock };
  let audit: { record: jest.Mock };

  const existing = (status: DevelopmentStatus) => ({ id: 1, name: 'North', code: 'AZR-N', status, statusSource: null });

  beforeEach(() => {
    developments = { findOne: jest.fn(), save: jest.fn((e) => e) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new DevelopmentService(developments as never, {} as never, {} as never, {} as never, audit as never, {} as never);
  });

  it('stamps statusSource = MANUAL on a status change', async () => {
    developments.findOne.mockResolvedValue(existing(DevelopmentStatus.ACTIVE));

    const saved = await service.updateStatus(1, { status: DevelopmentStatus.INACTIVE }, 42);

    expect(saved.statusSource).toBe(StatusSource.MANUAL);
  });

  it('records ACTIVATE when the new status is ACTIVE, DEACTIVATE otherwise', async () => {
    developments.findOne.mockResolvedValue(existing(DevelopmentStatus.INACTIVE));
    await service.updateStatus(1, { status: DevelopmentStatus.ACTIVE }, 42);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: AUDIT_MODULE.DEVELOPMENTS, action: AUDIT_ACTION.ACTIVATE }));

    audit.record.mockClear();
    developments.findOne.mockResolvedValue(existing(DevelopmentStatus.ACTIVE));
    await service.updateStatus(1, { status: DevelopmentStatus.ARCHIVED }, 42);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: AUDIT_ACTION.DEACTIVATE }));
  });
});
