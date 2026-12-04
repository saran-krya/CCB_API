import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { MeterAssignmentService } from './meter-assignment.service';
import { MasterMeter } from './entities/master-meter.entity';
import { MeterAssignment } from './entities/meter-assignment.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { Unit } from '../unit/entities/unit.entity';
import { MeterStatus } from './entities/meter-status.enum';
import { METER_AUDIT_ACTION } from '../../audit/audit.constants';

/**
 * The life of a meter on a unit, against an in-memory stand-in for the database: it understands exactly the handful of statements the service
 * issues (lookups by entity, the UPDATEs of the pointer / the assignment / readings, the MAX(effective_to) probe), and records them in order,
 * so these tests prove the RULES (and the order in which the pointer and the history change) without a MySQL server. The unique indexes
 * themselves are proved on a real database by the end-to-end run.
 */
class FakeDb {
  meters = new Map<number, any>();
  masters = new Map<number, any>();
  units = new Map<number, any>();
  assignments: any[] = [];
  statements: string[] = [];
  readingUpdates: unknown[][] = [];
  private nextId = 100;

  /** A master meter (active unless told otherwise). A sub meter is under master meter 1 unless it is given another. */
  master(id: number, over: Record<string, unknown> = {}): any {
    const mm = { id, masterMeterCode: `MM-${id}`, status: MeterStatus.ACTIVE, ...over };
    this.masters.set(id, mm);
    return mm;
  }
  meter(id: number, over: Record<string, unknown> = {}): any {
    const m = { id, subMeterCode: `SMT-${id}`, status: MeterStatus.ACTIVE, property: TOWER_A, unit: null, masterMeter: this.masters.get(1) ?? this.master(1), ...over };
    this.meters.set(id, m);
    return m;
  }
  unit(id: number, over: Record<string, unknown> = {}): any {
    const u = { id, unitNumber: String(id), property: { ...TOWER_A, community: { id: 5 } }, ...over };
    this.units.set(id, u);
    return u;
  }
  /** an assignment already on file */
  assignment(over: Record<string, unknown>): any {
    const a = { id: this.nextId++, effectiveTo: null, endReason: null, commissionedOn: null, initialReading: null, finalReading: null, ...over };
    this.assignments.push(a);
    return a;
  }
  openOf(subMeterId: number): any {
    return this.assignments.find((a) => a.subMeter.id === subMeterId && !a.effectiveTo);
  }

  manager() {
    const holderQuery = () => {
      const filters: Array<(m: any) => boolean> = [];
      const qb: any = {
        setLock: () => qb,
        where: (sql: string, params: any) => {
          if (sql.startsWith('s.id =')) filters.push((m) => m.id === params.id);
          if (sql.startsWith('s.unit_id =')) filters.push((m) => m.unit?.id === params.unitId);
          return qb;
        },
        andWhere: (_sql: string, params: any) => {
          filters.push((m) => m.id !== params.except);
          return qb;
        },
        getOne: async () => [...this.meters.values()].find((m) => filters.every((f) => f(m))) ?? null,
      };
      return qb;
    };
    // the master meter's row lock (SELECT … FOR UPDATE): what it returns is the CURRENT status, whatever the meter was loaded with; the lock is noted among the
    // statements, so a test can see that it happens before anything is written
    const masterQuery = () => {
      let wanted: number | undefined;
      const qb: any = {
        setLock: () => qb,
        where: (_sql: string, params: any) => {
          wanted = params.id;
          return qb;
        },
        getOne: async () => {
          this.statements.push(`LOCK master_meters ${wanted}`);
          return this.masters.get(wanted as number) ?? null;
        },
      };
      return qb;
    };
    return {
      createQueryBuilder: (entity: unknown) => (entity === MasterMeter ? masterQuery() : holderQuery()),
      findOne: async (entity: unknown, options: any) => {
        if (entity === SubMeter) return this.meters.get(options.where.id) ?? null;
        if (entity === Unit) return this.units.get(options.where.id) ?? null;
        if (entity === MeterAssignment) {
          const w = options.where;
          return (
            this.assignments.find((a) => {
              if (a.effectiveTo) return false;
              if (w.subMeter?.id !== undefined && typeof w.subMeter.id === 'number' && a.subMeter.id !== w.subMeter.id) return false;
              if (w.subMeter?.id && typeof w.subMeter.id === 'object' && a.subMeter.id === (w.subMeter.id as any).value) return false; // Not(x)
              if (w.unit?.id !== undefined && a.unit.id !== w.unit.id) return false;
              return true;
            }) ?? null
          );
        }
        return null;
      },
      create: (_entity: unknown, data: any) => ({ ...data }),
      save: async (_entity: unknown, row: any) => {
        const saved = { id: this.nextId++, createdAt: new Date(), ...row };
        // a unit / a meter can only be open once (what the unique indexes guarantee in MySQL)
        this.assignments.push(saved);
        return saved;
      },
      query: async (rawSql: string, params: any[] = []) => {
        const sql = rawSql.replace(/\s+/g, ' ').trim(); // the service writes its statements over several lines
        this.statements.push(sql);
        if (sql.includes('MAX(effective_to)')) {
          const column = sql.includes('unit_id = ?') ? 'unit' : 'subMeter';
          const ends = this.assignments.filter((a) => a[column].id === params[0] && a.effectiveTo).map((a) => a.effectiveTo as string).sort();
          return [{ last_end: ends.length ? ends[ends.length - 1] : null }];
        }
        if (sql.startsWith('UPDATE meter_assignments SET effective_to')) {
          const [effectiveTo, endReason, finalReading, endNotes, endedBy, id] = params;
          Object.assign(this.assignments.find((a) => a.id === id), { effectiveTo, endReason, finalReading, endNotes, endedBy });
        } else if (sql.startsWith('UPDATE meter_assignments SET commissioned_on')) {
          Object.assign(this.assignments.find((a) => a.id === params[2]), { commissionedOn: params[0], initialReading: params[1] });
        } else if (sql.startsWith('UPDATE sub_meters SET unit_id = NULL')) {
          const meter = this.meters.get(params[1]);
          if (meter?.unit?.id === params[2]) meter.unit = null;
        } else if (sql.startsWith('UPDATE sub_meters SET unit_id = ?')) {
          this.meters.get(params[2]).unit = this.units.get(params[0]);
        } else if (sql.startsWith('UPDATE sub_meters SET status')) {
          this.meters.get(params[2]).status = params[0];
        } else if (sql.startsWith('UPDATE meter_readings')) {
          this.readingUpdates.push(params);
        }
        return [];
      },
    };
  }
}

const TOWER_A = { id: 1, name: 'Tower A' };
const TOWER_B = { id: 2, name: 'Tower B' };

describe('MeterAssignmentService', () => {
  let db: FakeDb;
  let audit: { record: jest.Mock };
  let service: MeterAssignmentService;
  let manager: ReturnType<FakeDb['manager']>;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-18T06:00:00Z')); // 10:00 in Dubai: today = 2026-11-18
    db = new FakeDb();
    manager = db.manager();
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    const dataSource = { transaction: jest.fn(async (work: (m: unknown) => unknown) => work(manager)) };
    service = new MeterAssignmentService({} as never, { exist: jest.fn().mockResolvedValue(true) } as never, dataSource as never, audit as never);
    jest.spyOn(service, 'findOne').mockImplementation(async (id: number) => ({ id }) as never);
  });
  afterEach(() => jest.useRealTimers());

  const open = (subMeterId: number) => db.openOf(subMeterId);
  const actions = () => audit.record.mock.calls.map((c) => c[0].action);

  describe('assign', () => {
    it('maps a stock meter to a free unit of its property from today, sets the pointer, re-attributes held readings and audits MAP', async () => {
      db.meter(1);
      db.unit(10);

      await service.assign(1, { unitId: 10 }, 7);

      expect(open(1)).toMatchObject({ effectiveFrom: '2026-11-18', commissionedOn: null, initialReading: null });
      expect(db.meters.get(1).unit.id).toBe(10);
      expect(db.readingUpdates).toEqual([[10, 1, 5, 1, '2026-11-18']]); // unit, property, community, meter, from
      expect(actions()).toEqual([METER_AUDIT_ACTION.MAP]);
      expect(audit.record.mock.calls[0][1]).toBe(manager); // audited inside the same transaction
    });

    it('a backdated date and an install reading commission the meter on that date', async () => {
      db.meter(1);
      db.unit(10);

      await service.assign(1, { unitId: 10, effectiveFrom: '2026-11-01', initialReading: 1000.5 }, 7);

      expect(open(1)).toMatchObject({ effectiveFrom: '2026-11-01', commissionedOn: '2026-11-01', initialReading: '1000.5000' });
    });

    it.each([
      ['a future start date', { unitId: 10, effectiveFrom: '2026-11-19' }, BadRequestException, /cannot be in the future/],
      ['a start date that is not a calendar date', { unitId: 10, effectiveFrom: '2026-02-30' }, BadRequestException, /not a valid date/],
    ])('refuses %s', async (_label, dto, type, message) => {
      db.meter(1);
      db.unit(10);

      const error = await service.assign(1, dto as never, 7).catch((e) => e);

      expect(error).toBeInstanceOf(type);
      expect(error.message).toMatch(message);
      expect(db.assignments).toHaveLength(0);
    });

    it('refuses a meter that is already mapped, naming the unit', async () => {
      db.unit(10);
      db.unit(11);
      db.meter(1, { unit: db.units.get(10) });
      db.assignment({ subMeter: { id: 1 }, unit: db.units.get(10), effectiveFrom: '2026-10-01' });

      const error = await service.assign(1, { unitId: 11 }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toBe('Meter SMT-1 is already mapped to unit 10 — take it off that unit first, or use Replace.');
    });

    it('refuses an inactive meter', async () => {
      db.meter(1, { status: MeterStatus.INACTIVE });
      db.unit(10);

      const error = await service.assign(1, { unitId: 10 }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(/Meter SMT-1 is inactive — activate it before it can be mapped to a unit/);
    });

    it('refuses a unit of another property, naming both', async () => {
      db.meter(1);
      db.unit(20, { property: { ...TOWER_B, community: { id: 5 } } });

      const error = await service.assign(1, { unitId: 20 }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toMatch(/Unit 20 belongs to property "Tower B", not "Tower A"/);
    });

    it('refuses a unit another meter holds, naming that meter (by pointer or by open assignment)', async () => {
      db.meter(1);
      db.unit(10);
      db.meter(2, { unit: db.units.get(10) });

      const byPointer = await service.assign(1, { unitId: 10 }, 7).catch((e) => e);
      expect(byPointer).toBeInstanceOf(ConflictException);
      expect(byPointer.message).toBe('Unit 10 already has meter SMT-2 mapped to it — unmap that meter first, or choose another unit.');

      db.meters.get(2).unit = null; // pointer gone, the open assignment still holds it
      db.assignment({ subMeter: db.meters.get(2), unit: db.units.get(10), effectiveFrom: '2026-10-01' });
      const byAssignment = await service.assign(1, { unitId: 10 }, 7).catch((e) => e);
      expect(byAssignment).toBeInstanceOf(ConflictException);
      expect(byAssignment.message).toMatch(/Unit 10 already has meter SMT-2/);
    });

    it('the timeline only moves forward: no start before the unit\'s previous meter ended, none before the meter\'s own previous end', async () => {
      db.meter(1);
      db.meter(2);
      db.unit(10);
      db.assignment({ subMeter: db.meters.get(2), unit: db.units.get(10), effectiveFrom: '2026-09-01', effectiveTo: '2026-11-10', endReason: 'replaced' });

      const early = await service.assign(1, { unitId: 10, effectiveFrom: '2026-11-05' }, 7).catch((e) => e);
      expect(early).toBeInstanceOf(ConflictException);
      expect(early.message).toMatch(/Unit 10 was measured by another meter until 2026-11-10/);

      await expect(service.assign(1, { unitId: 10, effectiveFrom: '2026-11-10' }, 7)).resolves.toBeDefined(); // the day it ended is fine (half-open)

      db.unit(11);
      db.assignment({ subMeter: db.meters.get(2), unit: db.units.get(11), effectiveFrom: '2026-11-10', effectiveTo: '2026-11-15', endReason: 'unmapped' });
      db.unit(12);
      const meterEarly = await service.assign(2, { unitId: 12, effectiveFrom: '2026-11-12' }, 7).catch((e) => e);
      expect(meterEarly).toBeInstanceOf(ConflictException);
      expect(meterEarly.message).toMatch(/Meter SMT-2 stopped measuring its previous unit on 2026-11-15/);
    });
  });

  describe('unassign', () => {
    const mapped = () => {
      db.unit(10);
      db.meter(1, { unit: db.units.get(10) });
      return db.assignment({ subMeter: db.meters.get(1), unit: db.units.get(10), effectiveFrom: '2026-10-01' });
    };

    it('closes the assignment (never deletes it), keeps the last reading and the reason, releases the unit and audits UNMAP', async () => {
      const a = mapped();

      await service.unassign(1, { finalReading: 4321.25, reason: 'Meter removed for testing' }, 7);

      expect(a).toMatchObject({ effectiveTo: '2026-11-18', endReason: 'unmapped', finalReading: '4321.2500', endNotes: 'Meter removed for testing', endedBy: 7 });
      expect(db.assignments).toHaveLength(1);
      expect(db.meters.get(1).unit).toBeNull();
      expect(actions()).toEqual([METER_AUDIT_ACTION.UNMAP]);
    });

    it('refuses a meter that is not mapped, and an end date before the assignment started', async () => {
      db.meter(1);
      const none = await service.unassign(1, { reason: 'x'.repeat(5) }, 7).catch((e) => e);
      expect(none).toBeInstanceOf(ConflictException);
      expect(none.message).toMatch(/Meter SMT-1 is not mapped to a unit — there is nothing to unmap/);

      mapped();
      const early = await service.unassign(1, { effectiveTo: '2026-09-30', reason: 'xxxxx' }, 7).catch((e) => e);
      expect(early).toBeInstanceOf(BadRequestException);
      expect(early.message).toMatch(/cannot be before the assignment started \(2026-10-01\)/);
    });

    it('404 for a meter that does not exist', async () => {
      await expect(service.unassign(99, { reason: 'xxxxx' }, 7)).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('replace', () => {
    const setUp = () => {
      db.unit(10);
      db.meter(1, { unit: db.units.get(10) });
      db.meter(2);
      return db.assignment({ subMeter: db.meters.get(1), unit: db.units.get(10), effectiveFrom: '2026-10-01', commissionedOn: '2026-10-01' });
    };

    it('ends the old assignment, retires the old meter, starts the new one on the SAME unit the same day, and audits both', async () => {
      const old = setUp();

      await service.replace(1, { replacementSubMeterId: 2, oldMeterFinalReading: 900, newMeterInitialReading: 0, reason: 'Faulty display' }, 7);

      expect(old).toMatchObject({ effectiveTo: '2026-11-18', endReason: 'replaced', finalReading: '900.0000', endNotes: 'Faulty display' });
      expect(db.meters.get(1)).toMatchObject({ status: MeterStatus.INACTIVE, unit: null });
      expect(db.meters.get(2).unit.id).toBe(10);
      expect(open(2)).toMatchObject({ effectiveFrom: '2026-11-18', commissionedOn: '2026-11-18', initialReading: '0.0000', notes: 'Replaces SMT-1: Faulty display' });
      expect(actions()).toEqual([METER_AUDIT_ACTION.REPLACE, METER_AUDIT_ACTION.REPLACE]);
      // both histories survive: nothing deleted
      expect(db.assignments).toHaveLength(2);
    });

    it('releases the old pointer BEFORE the new meter takes the unit (the pointer\'s unique index allows one meter per unit)', async () => {
      setUp();

      await service.replace(1, { replacementSubMeterId: 2, reason: 'End of life' }, 7);

      const release = db.statements.findIndex((s) => s.startsWith('UPDATE sub_meters SET unit_id = NULL'));
      const take = db.statements.findIndex((s) => s.startsWith('UPDATE sub_meters SET unit_id = ?'));
      expect(release).toBeGreaterThanOrEqual(0);
      expect(take).toBeGreaterThan(release);
    });

    it.each([
      ['itself', () => ({ id: 1, dto: { replacementSubMeterId: 1, reason: 'abc' } }), BadRequestException, /cannot replace itself/],
      ['a meter of another property', () => { db.meters.get(2).property = TOWER_B; return { id: 1, dto: { replacementSubMeterId: 2, reason: 'abc' } }; }, BadRequestException, /belongs to property "Tower B", not "Tower A"/],
      ['an inactive meter', () => { db.meters.get(2).status = MeterStatus.INACTIVE; return { id: 1, dto: { replacementSubMeterId: 2, reason: 'abc' } }; }, ConflictException, /Meter SMT-2 is inactive/],
      ['a meter that is already mapped', () => { db.unit(11); db.meters.get(2).unit = db.units.get(11); return { id: 1, dto: { replacementSubMeterId: 2, reason: 'abc' } }; }, ConflictException, /Meter SMT-2 is already mapped to unit 11/],
    ])('refuses to replace a meter with %s', async (_label, prepare, type, message) => {
      setUp();
      const { id, dto } = prepare();

      const error = await service.replace(id, dto as never, 7).catch((e) => e);

      expect(error).toBeInstanceOf(type);
      expect(error.message).toMatch(message);
      expect(db.meters.get(1).status).toBe(MeterStatus.ACTIVE); // nothing changed
    });

    it('refuses when the outgoing meter is not mapped to a unit', async () => {
      db.meter(1);
      db.meter(2);

      const error = await service.replace(1, { replacementSubMeterId: 2, reason: 'abc' }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(/there is nothing to replace/);
    });
  });

  describe('commission', () => {
    it('records the date and the baseline reading on the open assignment and audits COMMISSION', async () => {
      db.unit(10);
      db.meter(1, { unit: db.units.get(10) });
      const a = db.assignment({ subMeter: db.meters.get(1), unit: db.units.get(10), effectiveFrom: '2026-11-01' });

      await service.commission(1, { commissionedOn: '2026-11-02', initialReading: 12.5 }, 7);

      expect(a).toMatchObject({ commissionedOn: '2026-11-02', initialReading: '12.5000' });
      expect(actions()).toEqual([METER_AUDIT_ACTION.COMMISSION]);
    });

    it.each([
      ['before it was mapped', { commissionedOn: '2026-10-31', initialReading: 1 }, /cannot be before the meter was mapped to the unit \(2026-11-01\)/],
      ['in the future', { commissionedOn: '2026-11-19', initialReading: 1 }, /cannot be in the future/],
    ])('refuses a commissioning date %s', async (_label, dto, message) => {
      db.unit(10);
      db.meter(1, { unit: db.units.get(10) });
      db.assignment({ subMeter: db.meters.get(1), unit: db.units.get(10), effectiveFrom: '2026-11-01' });

      const error = await service.commission(1, dto, 7).catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toMatch(message);
    });

    it('refuses a meter that is not mapped', async () => {
      db.meter(1);
      const error = await service.commission(1, { commissionedOn: '2026-11-18', initialReading: 1 }, 7).catch((e) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(/map it to a unit before commissioning it/);
    });
  });

  describe('remap (the existing "change unit" edit, now recorded in the history)', () => {
    it('moving a mapped meter to another unit ends the old window and opens a new one on the same day', async () => {
      db.unit(10);
      db.unit(11);
      const meter = db.meter(1, { unit: db.units.get(10) });
      const old = db.assignment({ subMeter: meter, unit: db.units.get(10), effectiveFrom: '2026-10-01' });

      await service.remap(manager as never, meter, db.units.get(11), 7);

      expect(old).toMatchObject({ effectiveTo: '2026-11-18', endReason: 'remapped' });
      expect(open(1)).toMatchObject({ effectiveFrom: '2026-11-18' });
      expect(open(1).unit.id).toBe(11);
      expect(meter.unit.id).toBe(11);
    });

    it('null takes the meter off its unit; re-sending the same unit does nothing; a stock meter can be mapped', async () => {
      db.unit(10);
      const meter = db.meter(1, { unit: db.units.get(10) });
      const a = db.assignment({ subMeter: meter, unit: db.units.get(10), effectiveFrom: '2026-10-01' });

      await service.remap(manager as never, meter, db.units.get(10), 7);
      expect(a.effectiveTo).toBeNull();
      expect(audit.record).not.toHaveBeenCalled();

      await service.remap(manager as never, meter, null, 7);
      expect(a).toMatchObject({ effectiveTo: '2026-11-18', endReason: 'unmapped' });
      expect(meter.unit).toBeNull();

      await service.remap(manager as never, meter, db.units.get(10), 7);
      expect(open(1)).toBeDefined();
    });

    it('a unit another meter holds is refused (409 naming the meter) after nothing was written for the new mapping', async () => {
      db.unit(10);
      db.unit(11);
      const other = db.meter(2, { unit: db.units.get(11) });
      db.assignment({ subMeter: other, unit: db.units.get(11), effectiveFrom: '2026-10-01' });
      const meter = db.meter(1);

      const error = await service.remap(manager as never, meter, db.units.get(11), 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toBe('Unit 11 already has meter SMT-2 mapped to it — unmap that meter first, or choose another unit.');
      expect(open(1)).toBeUndefined();
    });
  });

  describe('openForNewMeter', () => {
    it('starts at the installation date, never in the future, and falls back to today for a date it cannot read', async () => {
      db.unit(10);
      db.unit(11);
      db.unit(12);

      await service.openForNewMeter(manager as never, db.meter(1) as never, db.units.get(10), { effectiveFrom: '2026-09-15', actorId: 7 });
      await service.openForNewMeter(manager as never, db.meter(2) as never, db.units.get(11), { effectiveFrom: '2027-01-01' });
      await service.openForNewMeter(manager as never, db.meter(3) as never, db.units.get(12), { effectiveFrom: '2026-11-18T00:00:00.000Z' });

      expect(open(1).effectiveFrom).toBe('2026-09-15');
      expect(open(2).effectiveFrom).toBe('2026-11-18');
      expect(open(3).effectiveFrom).toBe('2026-11-18');
    });
  });

  describe('a NEW assignment needs an ACTIVE master meter (the check and the row lock happen in the same transaction)', () => {
    const inactiveMaster = (id = 1) => db.master(id, { status: MeterStatus.INACTIVE });
    const refusal = (code: string, meter: string, what: string) => new RegExp(`Master meter ${code} is inactive — activate it before meter ${meter} can ${what}`);

    it('assign: refused (409, naming both meters) with nothing written', async () => {
      inactiveMaster();
      db.meter(1);
      db.unit(10);

      const error = await service.assign(1, { unitId: 10 }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(refusal('MM-1', 'SMT-1', 'be mapped to a unit'));
      expect(db.assignments).toHaveLength(0);
      expect(db.meters.get(1).unit).toBeNull();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('assign: the master meter row is locked before anything is written', async () => {
      db.meter(1);
      db.unit(10);

      await service.assign(1, { unitId: 10 }, 7);

      const lock = db.statements.indexOf('LOCK master_meters 1');
      const write = db.statements.findIndex((s) => s.startsWith('UPDATE sub_meters SET unit_id = ?'));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(write).toBeGreaterThan(lock);
    });

    it('assign: the status that counts is the one read UNDER the lock — a deactivation committed after the meter was loaded still refuses it', async () => {
      db.meter(1);
      db.unit(10);
      const loadedWithMeter = db.meters.get(1).masterMeter;
      db.masters.set(1, { ...loadedWithMeter, status: MeterStatus.INACTIVE }); // what the locking read now returns
      expect(loadedWithMeter.status).toBe(MeterStatus.ACTIVE); // what the meter itself still carries

      const error = await service.assign(1, { unitId: 10 }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(/Master meter MM-1 is inactive/);
      expect(db.assignments).toHaveLength(0);
    });

    it('replace: refused when the replacement meter\'s master meter is inactive — the outgoing assignment stays open and the outgoing meter stays active', async () => {
      db.unit(10);
      db.meter(1, { unit: db.units.get(10) });
      db.meter(2, { masterMeter: inactiveMaster(2) });
      const old = db.assignment({ subMeter: db.meters.get(1), unit: db.units.get(10), effectiveFrom: '2026-10-01' });

      const error = await service.replace(1, { replacementSubMeterId: 2, reason: 'abc' }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(refusal('MM-2', 'SMT-2', 'take over a unit'));
      expect(old.effectiveTo).toBeNull();
      expect(db.meters.get(1)).toMatchObject({ status: MeterStatus.ACTIVE });
      expect(db.meters.get(1).unit.id).toBe(10);
      expect(db.assignments).toHaveLength(1);
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('remap (the sub meter edit): mapping or moving a meter is refused with the history untouched, but taking it off a unit is still allowed', async () => {
      db.unit(10);
      db.unit(11);
      const meter = db.meter(1, { unit: db.units.get(10) });
      const current = db.assignment({ subMeter: meter, unit: db.units.get(10), effectiveFrom: '2026-10-01' });
      inactiveMaster();

      const moved = await service.remap(manager as never, meter, db.units.get(11), 7).catch((e) => e);

      expect(moved).toBeInstanceOf(ConflictException);
      expect(moved.message).toMatch(refusal('MM-1', 'SMT-1', 'be mapped to a unit'));
      expect(current.effectiveTo).toBeNull();
      expect(meter.unit.id).toBe(10);
      expect(db.assignments).toHaveLength(1);

      await service.remap(manager as never, meter, null, 7);
      expect(current).toMatchObject({ effectiveTo: '2026-11-18', endReason: 'unmapped' });
      expect(meter.unit).toBeNull();
    });

    it('openForNewMeter: refused', async () => {
      inactiveMaster();
      db.unit(10);

      const error = await service.openForNewMeter(manager as never, db.meter(1) as never, db.units.get(10)).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toMatch(/Master meter MM-1 is inactive/);
      expect(db.assignments).toHaveLength(0);
    });

    it('ending an assignment is never blocked: take off and commission still work under an inactive master meter, and their history is kept', async () => {
      db.unit(10);
      const meter = db.meter(1, { unit: db.units.get(10) });
      const current = db.assignment({ subMeter: meter, unit: db.units.get(10), effectiveFrom: '2026-11-01' });
      inactiveMaster();

      await service.commission(1, { commissionedOn: '2026-11-02', initialReading: 5 }, 7);
      expect(current).toMatchObject({ commissionedOn: '2026-11-02', initialReading: '5.0000' });

      await service.unassign(1, { finalReading: 9, reason: 'Meter removed' }, 7);
      expect(current).toMatchObject({ effectiveTo: '2026-11-18', endReason: 'unmapped', finalReading: '9.0000' });
      expect(db.assignments).toHaveLength(1);
    });
  });
});
