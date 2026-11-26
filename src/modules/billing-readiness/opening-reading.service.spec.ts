import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { OpeningReadingService } from './opening-reading.service';
import { BASELINE_EVIDENCE_ACTIONS } from './opening-reading.rules';

/**
 * The loader behind "what does a unit's single reading open from?": which readings it looks at, the exact conditions of its queries (a reading billing can rely on =
 * approved, valued, linked; the SAME meter; before the window), which audit record counts as evidence, and that it only judges units that have exactly ONE accepted
 * reading. The verdicts themselves are pinned in opening-reading.rules.spec.ts; the real SQL runs against MySQL in the throw-away-database check.
 */

const WINDOW = { start: '2026-11-01', end: '2026-11-15' };
type Where = { sql: string; params?: Record<string, unknown> };

function qb(rows: unknown[], log: Where[]) {
  const q: Record<string, jest.Mock> = {};
  for (const m of ['select', 'addSelect', 'leftJoin']) q[m] = jest.fn(() => q);
  for (const m of ['where', 'andWhere']) q[m] = jest.fn((sql: string, params?: Record<string, unknown>) => (log.push({ sql, params }), q));
  q.getRawMany = jest.fn(async () => rows);
  return q;
}

const inWindowRow = (over: Record<string, unknown> = {}) => ({ unitId: 10, subMeterId: 7, readingDate: '2026-11-14', readingValue: '130.0000', approvalStatus: 'approved', ...over });
const previousRow = (over: Record<string, unknown> = {}) => ({ unitId: 10, subMeterId: 7, previousDate: '2026-10-14', previousValue: '100.0000', ...over });
const assignmentRow = (over: Record<string, unknown> = {}) => ({
  id: 1, unitId: 10, subMeterId: 7, subMeterCode: 'SMT-7', effectiveFrom: '2026-01-01', effectiveTo: null, commissionedOn: null, initialReading: null, ...over,
});
const auditEntry = (value: unknown, over: Record<string, unknown> = {}) => ({
  action: 'COMMISSION', performedBy: 5, createdAt: new Date('2026-11-03T08:00:00Z'), newValue: typeof value === 'string' ? value : JSON.stringify(value), ...over,
});
const baselineRow = { commissionedOn: '2026-11-03', initialReading: '100.0000' };
const baselineValue = { assignmentId: 1, subMeterId: 7, initialReading: 100, commissionedOn: '2026-11-03' };

describe('OpeningReadingService.resolveForUnits', () => {
  let service: OpeningReadingService;
  let readingsRepo: { createQueryBuilder: jest.Mock };
  let assignmentsRepo: { createQueryBuilder: jest.Mock };
  let audit: { findByModuleAndEntity: jest.Mock };
  let logs: { inWindow: Where[]; previous: Where[]; assignments: Where[] };

  const build = async (opts: { inWindow?: unknown[]; previous?: unknown[]; assignments?: unknown[]; evidence?: unknown[] } = {}) => {
    logs = { inWindow: [], previous: [], assignments: [] };
    readingsRepo = {
      createQueryBuilder: jest
        .fn()
        .mockImplementationOnce(() => qb(opts.inWindow ?? [inWindowRow()], logs.inWindow))
        .mockImplementationOnce(() => qb(opts.previous ?? [previousRow()], logs.previous)),
    };
    assignmentsRepo = { createQueryBuilder: jest.fn(() => qb(opts.assignments ?? [assignmentRow()], logs.assignments)) };
    audit = { findByModuleAndEntity: jest.fn().mockResolvedValue(opts.evidence ?? []) };
    const moduleRef = await Test.createTestingModule({
      providers: [
        OpeningReadingService,
        { provide: getRepositoryToken(MeterReading), useValue: readingsRepo },
        { provide: getRepositoryToken(MeterAssignment), useValue: assignmentsRepo },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    service = moduleRef.get(OpeningReadingService);
  };

  it('no units: nothing is asked of the database', async () => {
    await build();
    expect((await service.resolveForUnits([], WINDOW)).size).toBe(0);
    expect(readingsRepo.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('NORMAL monthly sequence: one accepted reading + the previous valid reading of the same meter under the unit\'s assignment = an opening, and the audit trail is not even read', async () => {
    await build();

    const verdicts = await service.resolveForUnits([10], WINDOW);

    expect(verdicts.get(10)).toEqual({ kind: 'opening', value: 100, date: '2026-10-14', source: 'previous_reading' });
    expect(audit.findByModuleAndEntity).not.toHaveBeenCalled();
  });

  it('the previous reading is "the latest ACCEPTED reading of the SAME meter dated BEFORE the window" — approved, valued, linked, not deleted', async () => {
    await build();

    await service.resolveForUnits([10], WINDOW);

    const sql = logs.previous.map((w) => w.sql).join(' | ');
    expect(sql).toContain('p.unit_id IN (:...ids)');
    expect(sql).toContain('p.reading_date < :start'); // strictly before the window
    expect(sql).toContain('p.deleted_at IS NULL');
    expect(sql).toContain("p.approval_status = 'approved' AND p.reading_value IS NOT NULL AND p.unit_id IS NOT NULL");
    // the latest per (unit, METER): the same sub_meter_id, accepted too, before the window
    expect(sql).toContain('SELECT MAX(q.reading_date) FROM meter_readings q WHERE q.unit_id = p.unit_id AND q.sub_meter_id = p.sub_meter_id AND q.reading_date < :start');
    expect(sql).toContain("q.approval_status = 'approved' AND q.reading_value IS NOT NULL AND q.unit_id IS NOT NULL");
    expect(logs.previous.find((w) => w.sql === 'p.reading_date < :start')?.params).toEqual({ start: '2026-11-01' });
  });

  it('the window readings are this unit\'s, BETWEEN the window dates, not deleted', async () => {
    await build();

    await service.resolveForUnits([10], WINDOW);

    expect(logs.inWindow.find((w) => w.sql === 'r.unit_id IN (:...unitIds)')?.params).toEqual({ unitIds: [10] });
    expect(logs.inWindow.find((w) => w.sql === 'r.reading_date BETWEEN :start AND :end')?.params).toEqual({ start: '2026-11-01', end: '2026-11-15' });
    expect(logs.inWindow.some((w) => w.sql === 'r.deleted_at IS NULL')).toBe(true);
  });

  describe('only a unit with exactly ONE accepted reading is judged', () => {
    it('two readings in the window: not this service\'s business (they open themselves) — no entry, and nothing more is loaded', async () => {
      await build({ inWindow: [inWindowRow({ readingDate: '2026-11-02' }), inWindowRow({ readingDate: '2026-11-14' })] });

      const verdicts = await service.resolveForUnits([10], WINDOW);

      expect(verdicts.has(10)).toBe(false);
      expect(readingsRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(assignmentsRepo.createQueryBuilder).not.toHaveBeenCalled();
    });

    it.each([
      ['pending', { approvalStatus: 'pending' }],
      ['rejected', { approvalStatus: 'rejected' }],
      ['without a value', { readingValue: null }],
    ])('the one reading is %s: no entry (generation refuses it with its usual reason)', async (_label, over) => {
      await build({ inWindow: [inWindowRow(over)] });

      expect((await service.resolveForUnits([10], WINDOW)).has(10)).toBe(false);
    });

    it('no reading at all: no entry', async () => {
      await build({ inWindow: [] });
      expect((await service.resolveForUnits([10], WINDOW)).size).toBe(0);
    });
  });

  describe('the verified commissioning baseline', () => {
    it('FIRST-EVER reading with a verified baseline: the assignment\'s opening reading, vouched for by the newest audit record that carries it', async () => {
      await build({ previous: [], assignments: [assignmentRow(baselineRow)], evidence: [auditEntry(baselineValue)] });

      const verdicts = await service.resolveForUnits([10], WINDOW);

      expect(verdicts.get(10)).toEqual({ kind: 'opening', value: 100, date: '2026-11-03', source: 'commissioning_baseline' });
      expect(audit.findByModuleAndEntity).toHaveBeenCalledWith(AUDIT_MODULE.METER, 7, [...BASELINE_EVIDENCE_ACTIONS], 25);
    });

    it('UNVERIFIED: a baseline figure with no audit record behind it is not used', async () => {
      await build({ previous: [], assignments: [assignmentRow(baselineRow)], evidence: [] });

      const verdict = (await service.resolveForUnits([10], WINDOW)).get(10);

      expect(verdict).toMatchObject({ kind: 'review', code: 'BASELINE_UNVERIFIED' });
    });

    it('MISSING: no baseline recorded and no previous reading — manual review, and the audit trail is not read (there is nothing to vouch for)', async () => {
      await build({ previous: [], assignments: [assignmentRow()] });

      const verdict = (await service.resolveForUnits([10], WINDOW)).get(10);

      expect(verdict).toMatchObject({ kind: 'review', code: 'NO_OPENING' });
      expect(audit.findByModuleAndEntity).not.toHaveBeenCalled();
    });

    it('an audit record that belongs to ANOTHER assignment of the meter, or carries no figure, or is unreadable, is not evidence — the newest one that carries THIS assignment\'s figure is', async () => {
      await build({
        previous: [],
        assignments: [assignmentRow(baselineRow)],
        evidence: [
          auditEntry({ ...baselineValue, assignmentId: 99, initialReading: 777 }), // another assignment of the same meter
          auditEntry({ ...baselineValue, initialReading: null }), // this assignment, but no figure
          auditEntry('{not json'), // unreadable
          auditEntry({ ...baselineValue }, { action: 'RECORD_READING', performedBy: 8 }), // the evidence
          auditEntry({ ...baselineValue, initialReading: 5 }, { action: 'MAP' }), // older record with a different figure: never reached
        ],
      });

      const verdict = (await service.resolveForUnits([10], WINDOW)).get(10);

      expect(verdict).toEqual({ kind: 'opening', value: 100, date: '2026-11-03', source: 'commissioning_baseline' });
    });

    it('the figure was changed after it was recorded (the newest audit record says another value): not verified', async () => {
      await build({ previous: [], assignments: [assignmentRow(baselineRow)], evidence: [auditEntry({ ...baselineValue, initialReading: 40 })] });

      const verdict = (await service.resolveForUnits([10], WINDOW)).get(10);

      expect(verdict).toMatchObject({ kind: 'review', code: 'BASELINE_UNVERIFIED' });
    });

    it('a record made by nobody (a system write) is not verified', async () => {
      await build({ previous: [], assignments: [assignmentRow(baselineRow)], evidence: [auditEntry(baselineValue, { performedBy: null })] });

      expect((await service.resolveForUnits([10], WINDOW)).get(10)).toMatchObject({ kind: 'review', code: 'BASELINE_UNVERIFIED' });
    });
  });

  describe('long gap and assignment continuity (the previous reading is judged against the assignments)', () => {
    it('LONG GAP: a previous reading older than the preceding window is manual review, never an opening', async () => {
      await build({ previous: [previousRow({ previousDate: '2026-06-20', previousValue: '40.0000' })] });

      expect((await service.resolveForUnits([10], WINDOW)).get(10)).toMatchObject({ kind: 'review', code: 'GAP_EXCEEDS_CYCLE' });
    });

    it('ASSIGNMENT CHANGE: the previous reading belongs to an earlier, non-continuous assignment of the meter — not an opening', async () => {
      await build({
        previous: [previousRow({ previousDate: '2026-10-08' })],
        assignments: [assignmentRow({ id: 1, effectiveTo: '2026-10-10' }), assignmentRow({ id: 2, effectiveFrom: '2026-10-20' })],
      });

      expect((await service.resolveForUnits([10], WINDOW)).get(10)).toMatchObject({ kind: 'review', code: 'NO_OPENING' });
    });

    it('a previous reading of ANOTHER meter of the unit is not looked at: only the (unit, meter) pair of the one reading', async () => {
      await build({ previous: [previousRow({ subMeterId: 8 })] });

      expect((await service.resolveForUnits([10], WINDOW)).get(10)).toMatchObject({ kind: 'review', code: 'NO_OPENING' });
    });

    it('a reading with no meter link / no covering assignment is manual review', async () => {
      await build({ inWindow: [inWindowRow({ subMeterId: null })] });
      expect((await service.resolveForUnits([10], WINDOW)).get(10)).toMatchObject({ kind: 'review', code: 'NO_ASSIGNMENT' });

      await build({ assignments: [] });
      expect((await service.resolveForUnits([10], WINDOW)).get(10)).toMatchObject({ kind: 'review', code: 'NO_ASSIGNMENT' });
    });
  });

  it('BATCH: several units are judged with the same three queries (window readings, previous readings, assignments), each by its own facts', async () => {
    await build({
      inWindow: [inWindowRow({ unitId: 10 }), inWindowRow({ unitId: 11, subMeterId: 8 }), inWindowRow({ unitId: 12, subMeterId: 9 })],
      previous: [previousRow({ unitId: 10 }), previousRow({ unitId: 11, subMeterId: 8, previousDate: '2026-05-01' })],
      assignments: [assignmentRow({ id: 1, unitId: 10 }), assignmentRow({ id: 2, unitId: 11, subMeterId: 8 }), assignmentRow({ id: 3, unitId: 12, subMeterId: 9 })],
    });

    const verdicts = await service.resolveForUnits([10, 11, 12], WINDOW);

    expect(verdicts.get(10)).toMatchObject({ kind: 'opening', source: 'previous_reading' });
    expect(verdicts.get(11)).toMatchObject({ kind: 'review', code: 'GAP_EXCEEDS_CYCLE' });
    expect(verdicts.get(12)).toMatchObject({ kind: 'review', code: 'NO_OPENING' });
    expect(readingsRepo.createQueryBuilder).toHaveBeenCalledTimes(2);
    expect(assignmentsRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
  });
});
