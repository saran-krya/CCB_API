import { PhaseService } from './phase.service';
import { PhaseStatus } from './entities/phase.entity';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { StatusSource } from '../../common/entities/status-source.enum';

/** Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md) — mirrors
 *  community-status-source.spec.ts exactly, for PhaseService.updateStatus(). */
describe('PhaseService.updateStatus — statusSource and audit action (Phase 1)', () => {
  let service: PhaseService;
  let phases: { findOne: jest.Mock; save: jest.Mock };
  let audit: { record: jest.Mock };

  const existing = (status: PhaseStatus) => ({ id: 1, name: 'Phase 1', code: 'AZR-N-P1', status, statusSource: null });

  beforeEach(() => {
    phases = { findOne: jest.fn(), save: jest.fn((e) => e) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new PhaseService(phases as never, {} as never, {} as never, audit as never, {} as never);
  });

  it('stamps statusSource = MANUAL on a status change', async () => {
    phases.findOne.mockResolvedValue(existing(PhaseStatus.ACTIVE));

    const saved = await service.updateStatus(1, { status: PhaseStatus.INACTIVE }, 42);

    expect(saved.statusSource).toBe(StatusSource.MANUAL);
  });

  it('records ACTIVATE when the new status is ACTIVE, DEACTIVATE otherwise', async () => {
    phases.findOne.mockResolvedValue(existing(PhaseStatus.INACTIVE));
    await service.updateStatus(1, { status: PhaseStatus.ACTIVE }, 42);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: AUDIT_MODULE.PHASES, action: AUDIT_ACTION.ACTIVATE }));

    audit.record.mockClear();
    phases.findOne.mockResolvedValue(existing(PhaseStatus.ACTIVE));
    await service.updateStatus(1, { status: PhaseStatus.ARCHIVED }, 42);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: AUDIT_ACTION.DEACTIVATE }));
  });
});
