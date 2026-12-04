import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { AUDIT_MODULE, METER_AUDIT_ACTION } from '../../audit/audit.constants';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { MeterAssignment } from './entities/meter-assignment.entity';
import { MeterAssignmentService } from './meter-assignment.service';

/**
 * "Record missing assignment reading": the one way an administrator fills in the final reading of a meter that came off a unit (or the opening reading of the
 * one that took over) after the fact. The rules under test: it only FILLS A BLANK, the figure must agree with what the meter itself read, a reason is
 * required, the row is locked and the UPDATE only matches a blank, and every use is audited. Against an in-memory stand-in for the database (the real SQL is
 * run on MySQL by the throw-away-database check); the statements it issues are recorded so "touches nothing else" is asserted, not assumed.
 */

interface FakeReading {
  subMeterId: number;
  date: string;
  value: number | null;
  rejected?: boolean;
}

class FakeDb {
  assignment: any;
  readings: FakeReading[] = [];
  statements: string[] = [];
  order: string[] = [];
  /** simulate a competing writer: the UPDATE finds no blank row */
  updateMatches = true;

  constructor(over: Record<string, unknown> = {}) {
    this.assignment = {
      id: 31,
      subMeter: { id: 21, subMeterCode: 'SMT-021' },
      unit: { id: 10, unitNumber: '101' },
      effectiveFrom: '2026-01-01',
      effectiveTo: '2026-10-16',
      endReason: 'replaced',
      commissionedOn: null,
      initialReading: null,
      finalReading: null,
      ...over,
    };
  }

  manager() {
    return managerOf(this);
  }
}

/** The entity manager the service is handed inside its transaction, backed by `db`. */
function managerOf(db: FakeDb) {
  {
    return {
      createQueryBuilder: () => {
        const qb: any = {
          setLock: (mode: string) => {
            db.order.push(`lock:${mode}`);
            return qb;
          },
          where: () => qb,
          getOne: async () => db.assignment,
        };
        return qb;
      },
      findOne: async (entity: unknown, options: any) => {
        db.order.push('load');
        return entity === MeterAssignment && options.where.id === db.assignment.id ? db.assignment : null;
      },
      query: async (rawSql: string, params: any[] = []) => {
        const sql = rawSql.replace(/\s+/g, ' ').trim();
        db.statements.push(sql);
        if (sql.includes('FROM meter_readings')) {
          const [from, to, , , , , , , subMeterId] = params;
          const mine = db.readings.filter((r) => r.subMeterId === subMeterId && r.value !== null && !r.rejected);
          const inWindow = mine.filter((r) => r.date >= from && (to === null || r.date < to)).map((r) => r.value as number);
          const after = to === null ? [] : mine.filter((r) => r.date >= to).map((r) => r.value as number);
          const fmt = (n: number[], f: (...x: number[]) => number) => (n.length ? String(f(...n)) : null);
          return [{ lowest_in: fmt(inWindow, Math.min), highest_in: fmt(inWindow, Math.max), lowest_after: fmt(after, Math.min) }];
        }
        if (sql.startsWith('UPDATE meter_assignments SET')) {
          db.order.push('update');
          if (!db.updateMatches) return { affectedRows: 0 };
          // honour the "still blank" guard exactly as the WHERE clause does
          if (sql.includes('final_reading IS NULL') && db.assignment.finalReading !== null) return { affectedRows: 0 };
          if (sql.includes('initial_reading IS NULL') && db.assignment.initialReading !== null) return { affectedRows: 0 };
          const values = [...params];
          values.pop(); // the id
          const sets = sql.slice('UPDATE meter_assignments SET '.length, sql.indexOf(' WHERE ')).split(', ');
          for (const s of sets) {
            if (s === 'final_reading = ?') db.assignment.finalReading = values.shift();
            else if (s === 'initial_reading = ?') db.assignment.initialReading = values.shift();
            else if (s.startsWith('commissioned_on = COALESCE')) db.assignment.commissionedOn = db.assignment.commissionedOn ?? db.assignment.effectiveFrom;
          }
          return { affectedRows: 1 };
        }
        return [];
      },
    };
  }
}

describe('MeterAssignmentService.recordMissingReading', () => {
  let db: FakeDb;
  let audit: { record: jest.Mock };
  let service: MeterAssignmentService;
  const REASON = 'Read off the removed meter, photo SR-2291 from the site visit of 16 Oct';

  const build = (over: Record<string, unknown> = {}) => {
    db = new FakeDb(over);
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    const dataSource = { transaction: jest.fn(async (work: (m: unknown) => unknown) => work(db.manager())) };
    service = new MeterAssignmentService({} as never, {} as never, dataSource as never, audit as never);
    jest.spyOn(service, 'findOne').mockImplementation(async (id: number) => ({ id }) as never);
  };
  beforeEach(() => build());

  const writes = () => db.statements.filter((s) => !s.includes('FROM meter_readings'));

  describe('fills a blank', () => {
    it('records the FINAL reading of a meter that came off the unit, and audits who / what / why', async () => {
      db.readings = [{ subMeterId: 21, date: '2026-10-01', value: 1000 }, { subMeterId: 21, date: '2026-10-15', value: 1140 }];

      await service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7);

      expect(db.assignment.finalReading).toBe('1150.0000');
      expect(db.assignment.initialReading).toBeNull();
      expect(audit.record).toHaveBeenCalledTimes(1);
      const [entry] = audit.record.mock.calls[0];
      expect(entry).toMatchObject({ moduleName: AUDIT_MODULE.METER, entityId: 21, action: METER_AUDIT_ACTION.RECORD_READING, performedBy: 7 });
      expect(entry.oldValue).toMatchObject({ assignmentId: 31, subMeterId: 21, unitId: 10, finalReading: null, initialReading: null });
      expect(entry.newValue).toMatchObject({ assignmentId: 31, finalReading: 1150, initialReading: null, recorded: { finalReading: 1150 }, reason: REASON });
    });

    it('records the OPENING reading of a meter that took the unit over, and commissions it on the day the assignment started', async () => {
      build({ effectiveFrom: '2026-10-16', effectiveTo: null, endReason: null });
      db.readings = [{ subMeterId: 21, date: '2026-10-16', value: 12 }, { subMeterId: 21, date: '2026-10-31', value: 85 }];

      await service.recordMissingReading(31, { initialReading: 5, reason: REASON }, 7);

      expect(db.assignment.initialReading).toBe('5.0000');
      expect(db.assignment.commissionedOn).toBe('2026-10-16');
      expect(audit.record.mock.calls[0][0].newValue).toMatchObject({ initialReading: 5, commissionedOn: '2026-10-16', recorded: { initialReading: 5 } });
    });

    it('records both together on a closed assignment (a middle meter of two replacements)', async () => {
      db.readings = [{ subMeterId: 21, date: '2026-10-12', value: 20 }];
      await service.recordMissingReading(31, { initialReading: 2, finalReading: 60, reason: REASON }, 7);
      expect(db.assignment).toMatchObject({ initialReading: '2.0000', finalReading: '60.0000' });
    });

    it('fills only what is blank when the other figure is already recorded', async () => {
      build({ initialReading: '5.0000', commissionedOn: '2026-01-01' });
      await service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7);
      expect(db.assignment).toMatchObject({ initialReading: '5.0000', finalReading: '1150.0000', commissionedOn: '2026-01-01' });
    });
  });

  describe('NEVER overwrites a recorded reading', () => {
    it('refuses (409) a final reading when one is recorded, naming it — and issues no UPDATE and no audit entry', async () => {
      build({ finalReading: '1150.0000' });
      await expect(service.recordMissingReading(31, { finalReading: 1160, reason: REASON }, 7)).rejects.toThrow(ConflictException);
      await expect(service.recordMissingReading(31, { finalReading: 1160, reason: REASON }, 7)).rejects.toThrow(/already has a final reading recorded.*1150.*never overwrites/);
      expect(writes()).toEqual([]);
      expect(audit.record).not.toHaveBeenCalled();
      expect(db.assignment.finalReading).toBe('1150.0000');
    });

    it('refuses (409) an opening reading when one is recorded', async () => {
      build({ initialReading: '5.0000' });
      await expect(service.recordMissingReading(31, { initialReading: 6, reason: REASON }, 7)).rejects.toThrow(/already has an opening reading recorded.*5.*never overwrites/);
      expect(writes()).toEqual([]);
      expect(db.assignment.initialReading).toBe('5.0000');
    });

    it('refuses the whole request when ONE of two figures is already recorded: the blank one is not half-written', async () => {
      build({ finalReading: '1150.0000' });
      await expect(service.recordMissingReading(31, { finalReading: 1160, initialReading: 5, reason: REASON }, 7)).rejects.toThrow(ConflictException);
      expect(db.assignment.initialReading).toBeNull();
      expect(writes()).toEqual([]);
    });

    it('the UPDATE itself only matches a blank, so a competing writer cannot be overwritten even if the lock were not there', async () => {
      await service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7);
      const update = writes()[0];
      expect(update).toBe('UPDATE meter_assignments SET final_reading = ? WHERE id = ? AND final_reading IS NULL');
    });

    it('a competing writer that got there between the check and the UPDATE: 409, no audit entry', async () => {
      db.updateMatches = false;
      await expect(service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7)).rejects.toThrow(/Someone else recorded this reading/);
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('concurrency protection', () => {
    it('locks the assignment row before reading it, and updates inside the same transaction', async () => {
      await service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7);
      expect(db.order).toEqual(['lock:pessimistic_write', 'load', 'update']);
    });
  });

  describe('only when it is true to say so', () => {
    it('a final reading cannot be recorded while the meter is still measuring the unit (409)', async () => {
      build({ effectiveTo: null, endReason: null });
      await expect(service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7)).rejects.toThrow(/still measuring unit 101.*Replace or Take off/);
      expect(writes()).toEqual([]);
    });

    it('needs at least one figure', async () => {
      await expect(service.recordMissingReading(31, { reason: REASON }, 7)).rejects.toThrow(BadRequestException);
      await expect(service.recordMissingReading(31, { reason: REASON }, 7)).rejects.toThrow(/nothing to record/);
    });

    it('needs a reason of at least 10 characters (whitespace does not count)', async () => {
      await expect(service.recordMissingReading(31, { finalReading: 1150, reason: 'ok' }, 7)).rejects.toThrow(/reason of at least 10 characters/);
      await expect(service.recordMissingReading(31, { finalReading: 1150, reason: '            ' }, 7)).rejects.toThrow(BadRequestException);
      await expect(service.recordMissingReading(31, { finalReading: 1150, reason: undefined as never }, 7)).rejects.toThrow(BadRequestException);
      expect(db.statements).toEqual([]); // refused before the database was touched
    });

    it('an unknown assignment is a 404', async () => {
      await expect(service.recordMissingReading(999, { finalReading: 1, reason: REASON }, 7)).rejects.toThrow(NotFoundException);
    });
  });

  describe('the figure must agree with what the meter itself read', () => {
    beforeEach(() => {
      db.readings = [
        { subMeterId: 21, date: '2026-10-01', value: 1000 },
        { subMeterId: 21, date: '2026-10-15', value: 1140 },
        { subMeterId: 21, date: '2026-10-20', value: 1200 }, // after it came off (a later reading of the same meter, e.g. on another unit)
        { subMeterId: 99, date: '2026-10-10', value: 99999 }, // another meter: never counts
      ];
    });

    it('a final reading below what the meter already read while it measured the unit is refused, with the figures', async () => {
      await expect(service.recordMissingReading(31, { finalReading: 1100, reason: REASON }, 7)).rejects.toThrow(/already read 1140 while it measured unit 101.*final reading \(1100\) cannot be lower/);
      expect(writes()).toEqual([]);
    });

    it('a final reading above the first reading the meter gave after it came off is refused', async () => {
      await expect(service.recordMissingReading(31, { finalReading: 1300, reason: REASON }, 7)).rejects.toThrow(/read 1200 after it came off unit 101.*cannot be higher/);
    });

    it('a final reading below the opening reading is refused', async () => {
      build({ initialReading: '50.0000' });
      await expect(service.recordMissingReading(31, { finalReading: 40, reason: REASON }, 7)).rejects.toThrow(/cannot be lower than the opening reading.*\(50\)/);
    });

    it('an opening reading above the final reading is refused', async () => {
      build({ finalReading: '60.0000' });
      await expect(service.recordMissingReading(31, { initialReading: 70, reason: REASON }, 7)).rejects.toThrow(/cannot be higher than the final reading.*\(60\)/);
    });

    it('an opening reading above the first reading the meter gave on the unit is refused', async () => {
      db.readings = [{ subMeterId: 21, date: '2026-10-10', value: 12 }]; // inside the assignment's window
      await expect(service.recordMissingReading(31, { initialReading: 20, reason: REASON }, 7)).rejects.toThrow(/already read 12 on unit 101.*opening reading \(20\) cannot be higher/);
      // a reading dated AFTER the window ended is not "on the unit": it does not bound the opening reading
      db.readings = [{ subMeterId: 21, date: '2026-10-17', value: 12 }];
      await service.recordMissingReading(31, { initialReading: 20, reason: REASON }, 7);
      expect(db.assignment.initialReading).toBe('20.0000');
    });

    it('a figure that agrees is accepted (the boundaries themselves included)', async () => {
      await service.recordMissingReading(31, { finalReading: 1140, reason: REASON }, 7); // equal to the highest reading in the window
      expect(db.assignment.finalReading).toBe('1140.0000');
      build();
      db.readings = [{ subMeterId: 21, date: '2026-10-20', value: 1200 }];
      await service.recordMissingReading(31, { finalReading: 1200, reason: REASON }, 7); // equal to the first reading after
      expect(db.assignment.finalReading).toBe('1200.0000');
    });

    it('rejected readings and readings with no value never count against a figure', async () => {
      db.readings = [
        { subMeterId: 21, date: '2026-10-05', value: 9999, rejected: true },
        { subMeterId: 21, date: '2026-10-06', value: null },
        { subMeterId: 21, date: '2026-10-15', value: 1140 },
      ];
      await service.recordMissingReading(31, { finalReading: 1150, reason: REASON }, 7);
      expect(db.assignment.finalReading).toBe('1150.0000');
    });
  });

  it('touches nothing else: the only statements are the meter\'s own readings lookup and ONE update of THIS assignment', async () => {
    db.readings = [{ subMeterId: 21, date: '2026-10-15', value: 1140 }];
    await service.recordMissingReading(31, { finalReading: 1150, initialReading: 2, reason: REASON }, 7);
    expect(db.statements).toHaveLength(2);
    expect(db.statements[0]).toMatch(/^SELECT MIN\(CASE WHEN reading_date >= \? .* FROM meter_readings WHERE sub_meter_id = \?/);
    expect(db.statements[1]).toBe(
      'UPDATE meter_assignments SET final_reading = ?, initial_reading = ?, commissioned_on = COALESCE(commissioned_on, effective_from) WHERE id = ? AND final_reading IS NULL AND initial_reading IS NULL',
    );
    expect(db.statements.some((s) => /meter_readings SET|UPDATE meter_readings|DELETE|bills|sub_meters/i.test(s) && !s.startsWith('SELECT'))).toBe(false);
  });

  it('is behind its OWN permission code, which is not the mapping / edit pair', () => {
    expect(ACTION_CODES.METER_ASSIGNMENT_RECORD_READING).toBe('METER_ASSIGNMENT_RECORD_READING');
    expect([ACTION_CODES.METER_MAPPING, ACTION_CODES.METER_INVENTORY_EDIT]).not.toContain(ACTION_CODES.METER_ASSIGNMENT_RECORD_READING);
  });
});
