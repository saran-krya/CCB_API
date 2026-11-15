import { PropertyService } from './property.service';
import { PropertyStatus } from './entities/property.entity';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { StatusSource } from '../../common/entities/status-source.enum';

/** Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md) — mirrors
 *  community-status-source.spec.ts exactly, for PropertyService.updateStatus(). */
describe('PropertyService.updateStatus — statusSource and audit action (Phase 1)', () => {
  let service: PropertyService;
  let properties: { findOne: jest.Mock; save: jest.Mock };
  let audit: { record: jest.Mock };

  const existing = (status: PropertyStatus) => ({ id: 2, name: 'Rivera Tower A', code: 'AZR-T01', status, statusSource: null });

  beforeEach(() => {
    properties = { findOne: jest.fn(), save: jest.fn((e) => e) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new PropertyService(properties as never, {} as never, {} as never, {} as never, audit as never, {} as never);
  });

  it('stamps statusSource = MANUAL on a status change', async () => {
    properties.findOne.mockResolvedValue(existing(PropertyStatus.ACTIVE));

    const saved = await service.updateStatus(2, { status: PropertyStatus.INACTIVE }, 42);

    expect(saved.statusSource).toBe(StatusSource.MANUAL);
  });

  it('records ACTIVATE when the new status is ACTIVE, DEACTIVATE otherwise', async () => {
    properties.findOne.mockResolvedValue(existing(PropertyStatus.INACTIVE));
    await service.updateStatus(2, { status: PropertyStatus.ACTIVE }, 42);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: AUDIT_MODULE.PROPERTIES, action: AUDIT_ACTION.ACTIVATE }));

    audit.record.mockClear();
    properties.findOne.mockResolvedValue(existing(PropertyStatus.ACTIVE));
    await service.updateStatus(2, { status: PropertyStatus.ARCHIVED }, 42);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: AUDIT_ACTION.DEACTIVATE }));
  });
});
