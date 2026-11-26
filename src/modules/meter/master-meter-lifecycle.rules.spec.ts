import { MeterStatus } from './entities/meter-status.enum';
import {
  INSTALLED_SUB_METER_SQL,
  MASTER_METER_STAGE,
  deactivationBlockedMessage,
  masterMeterLifecycle,
  normaliseDeactivationReason,
} from './master-meter-lifecycle.rules';

describe('masterMeterLifecycle', () => {
  it('an active master meter with no installed sub meter is IN STOCK and may be deactivated', () => {
    expect(masterMeterLifecycle(MeterStatus.ACTIVE, 0)).toEqual({
      stage: MASTER_METER_STAGE.IN_STOCK,
      installedSubMeters: 0,
      canDeactivate: true,
      deactivationBlockedReason: null,
    });
  });

  it('an active master meter that carries installed sub meters is IN SERVICE and may not be deactivated directly', () => {
    const lifecycle = masterMeterLifecycle(MeterStatus.ACTIVE, 3);
    expect(lifecycle.stage).toBe(MASTER_METER_STAGE.IN_SERVICE);
    expect(lifecycle.canDeactivate).toBe(false);
    expect(lifecycle.installedSubMeters).toBe(3);
    expect(lifecycle.deactivationBlockedReason).toBe(deactivationBlockedMessage(3));
    expect(lifecycle.deactivationBlockedReason).toContain('Meter Operations');
  });

  it('an inactive master meter has nothing left to deactivate, whatever is installed under it', () => {
    expect(masterMeterLifecycle(MeterStatus.INACTIVE, 0)).toEqual({
      stage: MASTER_METER_STAGE.INACTIVE,
      installedSubMeters: 0,
      canDeactivate: false,
      deactivationBlockedReason: null,
    });
    expect(masterMeterLifecycle(MeterStatus.INACTIVE, 2)).toMatchObject({ stage: MASTER_METER_STAGE.INACTIVE, installedSubMeters: 2, canDeactivate: false });
  });

  it('reads the count defensively (a raw driver value may be a string, negative or missing)', () => {
    expect(masterMeterLifecycle(MeterStatus.ACTIVE, '2' as unknown as number).installedSubMeters).toBe(2);
    expect(masterMeterLifecycle(MeterStatus.ACTIVE, -4).canDeactivate).toBe(true);
    expect(masterMeterLifecycle(MeterStatus.ACTIVE, undefined as unknown as number).stage).toBe(MASTER_METER_STAGE.IN_STOCK);
  });

  it('words the blocked message for one and for several sub meters', () => {
    expect(deactivationBlockedMessage(1)).toMatch(/^1 sub meter is installed/);
    expect(deactivationBlockedMessage(4)).toMatch(/^4 sub meters are installed/);
  });
});

describe('normaliseDeactivationReason', () => {
  it('trims the reason and keeps the words in it', () => {
    expect(normaliseDeactivationReason('  Faulty  DTU  ')).toBe('Faulty  DTU');
  });

  it('treats a missing, blank or non-text reason as no reason', () => {
    expect(normaliseDeactivationReason(undefined)).toBeNull();
    expect(normaliseDeactivationReason(null)).toBeNull();
    expect(normaliseDeactivationReason('   ')).toBeNull();
    expect(normaliseDeactivationReason(42)).toBeNull();
  });
});

describe('INSTALLED_SUB_METER_SQL', () => {
  it('reads both the current unit pointer and an OPEN assignment, on the alias `s`', () => {
    expect(INSTALLED_SUB_METER_SQL).toContain('s.unit_id IS NOT NULL');
    expect(INSTALLED_SUB_METER_SQL).toContain('ma.sub_meter_id = s.id');
    expect(INSTALLED_SUB_METER_SQL).toContain('ma.effective_to IS NULL');
    expect(INSTALLED_SUB_METER_SQL).toContain('ma.deleted_at IS NULL');
  });
});
