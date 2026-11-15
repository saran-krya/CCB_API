import { UnitService } from './unit.service';
import { UnitStatus, OccupancyStatus } from './entities/unit.entity';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { StatusSource } from '../../common/entities/status-source.enum';

/**
 * Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). Unit is deliberately
 * NOT treated like Community/Development/Phase/Property here: it has no dedicated status-update endpoint
 * (verified — status travels only through this general update() path, gated by EDIT_UNIT alone), so:
 *  - `UpdateUnitDto` keeps accepting `status` (stripping it, as was done for the other four, would remove
 *    the only way to ever change a Unit's status — see update-dto-status-gap.spec.ts's own comment for why
 *    it deliberately excludes Unit).
 *  - `statusSource` is set only when the caller's payload actually includes `status`, not on every update
 *    (most Unit edits touch floor/rent/etc. and never mention status at all).
 *  - The audit action stays the generic UPDATE (not ACTIVATE/DEACTIVATE): this endpoint can change many
 *    fields in one call, so a binary activate/deactivate verb would misrepresent a call that, say, also
 *    changed the monthly rent.
 */
describe('UnitService.update — statusSource is conditional on the payload actually touching status (Phase 1)', () => {
  let service: UnitService;
  let units: { findOne: jest.Mock; save: jest.Mock };
  let properties: { findOneEntity: jest.Mock };
  let audit: { record: jest.Mock };

  const existing = () => ({
    id: 1, unitNumber: '101', floorNumber: 1, unitType: 'apartment',
    occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, statusSource: null,
    property: { id: 5 },
  });

  beforeEach(() => {
    units = { findOne: jest.fn(), save: jest.fn((e) => e) };
    properties = { findOneEntity: jest.fn() };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new UnitService(units as never, {} as never, properties as never, {} as never, audit as never, {} as never);
  });

  it('stamps statusSource = MANUAL when the payload includes status', async () => {
    units.findOne.mockResolvedValue(existing());

    const saved = await service.update(1, { status: UnitStatus.INACTIVE }, 42);

    expect(saved.statusSource).toBe(StatusSource.MANUAL);
  });

  it('leaves statusSource untouched when the payload does not mention status', async () => {
    units.findOne.mockResolvedValue(existing());

    const saved = await service.update(1, { monthlyRent: 5000 }, 42);

    expect(saved.statusSource).toBeNull();
  });

  it('still records the generic UPDATE audit action, not ACTIVATE/DEACTIVATE, even for a status-only change', async () => {
    units.findOne.mockResolvedValue(existing());

    await service.update(1, { status: UnitStatus.INACTIVE }, 42);

    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: AUDIT_MODULE.UNITS, action: AUDIT_ACTION.UPDATE }), undefined, undefined);
  });
});
