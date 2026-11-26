import { MeterStatus } from './entities/meter-status.enum';
import { SUB_METER_STAGE, subMeterDeactivationBlockedMessage, subMeterLifecycle } from './sub-meter-lifecycle.rules';

describe('subMeterLifecycle', () => {
  const IN_STOCK = { installed: false, commissioned: false, unitNumber: null };

  it('an active sub meter on no unit is IN STOCK and may be deactivated', () => {
    expect(subMeterLifecycle(MeterStatus.ACTIVE, IN_STOCK)).toEqual({
      stage: SUB_METER_STAGE.IN_STOCK,
      canDeactivate: true,
      deactivationBlockedReason: null,
    });
  });

  it('an active sub meter on a unit that is not commissioned yet is ASSIGNED and may not be deactivated directly', () => {
    const lifecycle = subMeterLifecycle(MeterStatus.ACTIVE, { installed: true, commissioned: false, unitNumber: '101' });
    expect(lifecycle.stage).toBe(SUB_METER_STAGE.ASSIGNED);
    expect(lifecycle.canDeactivate).toBe(false);
    expect(lifecycle.deactivationBlockedReason).toContain('assigned to unit 101');
    expect(lifecycle.deactivationBlockedReason).toContain('Meter Unassignment');
  });

  it('an active, commissioned sub meter is COMMISSIONED and may not be deactivated directly — it points to unassignment and replacement', () => {
    const lifecycle = subMeterLifecycle(MeterStatus.ACTIVE, { installed: true, commissioned: true, unitNumber: '101' });
    expect(lifecycle.stage).toBe(SUB_METER_STAGE.COMMISSIONED);
    expect(lifecycle.canDeactivate).toBe(false);
    expect(lifecycle.deactivationBlockedReason).toBe(subMeterDeactivationBlockedMessage({ commissioned: true, unitNumber: '101' }));
    expect(lifecycle.deactivationBlockedReason).toContain('installed and commissioned on unit 101');
    expect(lifecycle.deactivationBlockedReason).toContain('Meter Replacement');
    expect(lifecycle.deactivationBlockedReason).toContain('Meter Operations');
  });

  it('an inactive sub meter has nothing left to deactivate, wherever it stands', () => {
    const expected = { stage: SUB_METER_STAGE.INACTIVE, canDeactivate: false, deactivationBlockedReason: null };
    expect(subMeterLifecycle(MeterStatus.INACTIVE, IN_STOCK)).toEqual(expected);
    expect(subMeterLifecycle(MeterStatus.INACTIVE, { installed: true, commissioned: true, unitNumber: '7' })).toEqual(expected);
  });

  it('names a meter that is installed with no unit number known as "a unit"', () => {
    expect(subMeterDeactivationBlockedMessage({ commissioned: false, unitNumber: null })).toContain('assigned to a unit');
  });
});
