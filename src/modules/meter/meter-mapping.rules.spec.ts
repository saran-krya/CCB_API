import { BadRequestException } from '@nestjs/common';
import { assertSameProperty, AssignmentWindow, unitOnDate, windowCovers } from './meter-mapping.rules';

const A = { id: 1, name: 'Tower A' } as never;
const B = { id: 2, name: 'Tower B' } as never;

describe('assignment windows', () => {
  // meter was on unit 10 from Nov 1 up to (not including) Nov 10, then on unit 20 from Nov 10, still open
  const history: AssignmentWindow[] = [
    { unitId: 10, effectiveFrom: '2026-11-01', effectiveTo: '2026-11-10' },
    { unitId: 20, effectiveFrom: '2026-11-10', effectiveTo: null },
  ];

  it('the first day is inside a window, the day it ended is not (half-open), so a swap day belongs to exactly one window', () => {
    expect(windowCovers(history[0], '2026-11-01')).toBe(true);
    expect(windowCovers(history[0], '2026-11-09')).toBe(true);
    expect(windowCovers(history[0], '2026-11-10')).toBe(false);
    expect(windowCovers(history[1], '2026-11-10')).toBe(true);
    expect(windowCovers(history[0], '2026-10-31')).toBe(false);
  });

  it('an open window covers every day from its start', () => {
    expect(windowCovers(history[1], '2027-05-01')).toBe(true);
    expect(windowCovers(history[1], '2026-11-09')).toBe(false);
  });

  it('a zero-length window (mapped and unmapped the same day) covers nothing', () => {
    expect(windowCovers({ unitId: 1, effectiveFrom: '2026-11-05', effectiveTo: '2026-11-05' }, '2026-11-05')).toBe(false);
  });

  it('attributes a reading to the unit the meter measured on ITS date, not the current one', () => {
    expect(unitOnDate(history, '2026-11-05', 20)).toBe(10); // a late file for a day before the move
    expect(unitOnDate(history, '2026-11-10', 20)).toBe(20);
  });

  it('a meter with history that was not assigned on the date measured nothing that day (null, not the pointer)', () => {
    expect(unitOnDate(history, '2026-10-15', 20)).toBeNull();
    expect(unitOnDate([{ unitId: 10, effectiveFrom: '2026-11-01', effectiveTo: '2026-11-10' }], '2026-11-20', null)).toBeNull();
  });

  it('only a meter with NO history falls back to its current pointer', () => {
    expect(unitOnDate([], '2026-11-05', 33)).toBe(33);
    expect(unitOnDate([], '2026-11-05', null)).toBeNull();
  });
});

describe('assertSameProperty', () => {
  it('accepts a master meter and a unit of the same property', () => {
    expect(() => assertSameProperty(A, { id: 7, property: A } as never, { id: 9, property: A } as never)).not.toThrow();
  });

  it('refuses a master meter of another property, naming both', () => {
    expect(() => assertSameProperty(A, { id: 7, masterMeterCode: 'MMT-7', property: B } as never, null)).toThrow(
      new BadRequestException(
        'Master meter MMT-7 belongs to property "Tower B", not "Tower A" — a sub meter must be registered on the same property as its master meter',
      ),
    );
  });

  it('refuses a unit of another property, naming both', () => {
    expect(() => assertSameProperty(A, null, { id: 9, unitNumber: '201', property: B } as never)).toThrow(
      /Unit 201 belongs to property "Tower B", not "Tower A"/,
    );
  });

  it('skips a relation that was not loaded rather than guessing, and does nothing without a property', () => {
    expect(() => assertSameProperty(A, { id: 7 } as never, { id: 9, unitNumber: '1' } as never)).not.toThrow();
    expect(() => assertSameProperty(undefined, { id: 7, property: B } as never, null)).not.toThrow();
  });
});
