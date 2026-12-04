import { MeterReading, ReadingAnomalyCode, ReadingApprovalStatus, ReadingValidationStatus } from '../sftp/entities/meter-reading.entity';
import { DEFAULT_READING_CHECK_SETTINGS } from '../sftp/reading-checks';
import { ValidationService } from '../sftp/validation.service';
import { MeterReadingFinding } from './entities/meter-reading-finding.entity';
import { ReadingConflict } from './entities/reading-conflict.entity';
import { ReadingIngestionCoreService } from './reading-ingestion-core.service';
import { billCoverageQueryBuilder, findingRecorder, neutralCheckContext } from './reading-ingestion-testspec';

/**
 * The extracted core, driven directly with canonical rows (what every source hands it). Pins decision D8 — the same meter and day with the same value is an
 * idempotent duplicate, with a DIFFERENT value it is quarantined for review and the stored reading is never touched — and that readings carry the source /
 * raw-payload / row-reference traceability.
 */
describe('ReadingIngestionCoreService', () => {
  const row = (over: Record<string, string> = {}) => ({ meter_id: 'SMT-1', reading_date: '2026-11-18', reading_value: '1012.5', unit: 'kWh', ...over });
  const HIERARCHY = { subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2, assignments: [{ unitId: 70, effectiveFrom: '2026-01-01', effectiveTo: null }] };

  let existing: Array<{ subMeterId: number; readingDate: string; id?: number; readingValue?: string | null; deletedAt?: Date | null }>;
  let stored: MeterReading[];
  let conflictValues: Array<Record<string, unknown>>;
  let conflictAffected: number;
  let conflictInsertFails: boolean;
  /** The reading that WON an insert race (what a locking read finds); null = it cannot be read. */
  let raceWinner: { id: number; readingValue: string | null; deletedAt?: Date | null } | null;
  /** Calls to manager.save that must fail with a duplicate key (1-based): the bulk insert is call 1, then one call per row. */
  let failSaveCalls: Set<number>;
  let saveCalls: number;
  let lockedReads: number;
  let core: ReadingIngestionCoreService;
  let manager: never;
  let checks: Record<string, jest.Mock>;
  let findings: ReturnType<typeof findingRecorder>;
  /** What the bill-coverage lookup finds (raw rows of loadBillsCovering). */
  let billRows: unknown[];

  beforeEach(() => {
    existing = [];
    stored = [];
    conflictValues = [];
    conflictAffected = 1;
    conflictInsertFails = false;
    raceWinner = null;
    failSaveCalls = new Set();
    saveCalls = 0;
    lockedReads = 0;
    const resolver = { resolveBatch: jest.fn(async (ids: string[]) => new Map(ids.filter((id) => id === 'SMT-1').map((id) => [id, HIERARCHY]))) };
    checks = { loadSettings: jest.fn().mockResolvedValue(DEFAULT_READING_CHECK_SETTINGS), loadHistories: jest.fn().mockResolvedValue(new Map()), ...neutralCheckContext() };
    findings = findingRecorder();
    billRows = [];
    core = new ReadingIngestionCoreService(new ValidationService(), resolver as never, checks as never);

    const readQb: Record<string, jest.Mock> = {};
    for (const m of ['withDeleted', 'select', 'addSelect', 'where']) readQb[m] = jest.fn(() => readQb);
    readQb.setLock = jest.fn((mode: string) => {
      if (mode === 'pessimistic_read') lockedReads += 1;
      return readQb;
    });
    readQb.getRawMany = jest.fn(async () => existing);
    readQb.getOne = jest.fn(async () => raceWinner);
    const insertQb: Record<string, jest.Mock> = {};
    for (const m of ['insert', 'into', 'orIgnore']) insertQb[m] = jest.fn(() => insertQb);
    insertQb.values = jest.fn((v: Record<string, unknown>) => {
      conflictValues.push(v);
      return insertQb;
    });
    insertQb.execute = jest.fn(async () => {
      if (conflictInsertFails) throw new Error('simulated: conflict table unavailable');
      return { raw: { affectedRows: conflictAffected }, identifiers: [] };
    });
    let nextId = 500;
    manager = {
      getRepository: jest.fn((entity: unknown) => (entity === MeterReadingFinding ? findings.repository : { createQueryBuilder: jest.fn(() => (entity === ReadingConflict ? insertQb : readQb)) })),
      createQueryBuilder: jest.fn(() => billCoverageQueryBuilder(() => billRows)),
      create: jest.fn((_e: unknown, v: Record<string, unknown>) => ({ ...v })),
      save: jest.fn(async (_e: unknown, v: MeterReading | MeterReading[]) => {
        saveCalls += 1;
        if (failSaveCalls.has(saveCalls)) throw Object.assign(new Error('Duplicate entry for key UQ_meter_readings'), { code: 'ER_DUP_ENTRY' });
        for (const item of Array.isArray(v) ? v : [v]) {
          item.id = nextId++;
          stored.push(item);
        }
        return v;
      }),
    } as never;
  });

  const run = async (rows: Array<Record<string, string>>, trace?: Parameters<ReadingIngestionCoreService['persist']>[1]['trace']) => {
    const prepared = await core.prepare(rows);
    return core.persist(manager, { prepared, fallbackDate: '2026-11-18', processingStartedAt: new Date('2026-11-19T10:00:00Z'), fileName: 'batch', trace });
  };

  it('stores a clean reading as auto-approved and stamps where it came from', async () => {
    const out = await run([row()], { sourceId: 9, rawPayloadId: 33, rowRefs: ['row 4'], observedAt: ['2026-11-18T19:30:00.000Z'] });
    expect(out).toMatchObject({ duplicateReadingCount: 0, conflictCount: 0 });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      readingValue: '1012.5000',
      validationStatus: ReadingValidationStatus.CLEAN,
      approvalStatus: ReadingApprovalStatus.APPROVED,
      approvedBy: 'SYSTEM',
      source: { id: 9 },
      rawPayload: { id: 33 },
      sourceRowRef: 'row 4',
      subMeter: { id: 7 },
      propertyUnit: { id: 70 },
    });
    expect((stored[0].observedAt as Date).toISOString()).toBe('2026-11-18T19:30:00.000Z');
  });

  it('D8: the SAME value for a meter and day that already has a reading is an idempotent duplicate — nothing stored, nothing quarantined', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: '1012.5000' }];
    const out = await run([row({ reading_value: '1012.50' })]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 0 });
    expect(stored).toHaveLength(0);
    expect(conflictValues).toHaveLength(0);
  });

  it('D8: a DIFFERENT value is quarantined as a conflict, the stored reading stays, and the row still counts as skipped', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: '1000.0000' }];
    const out = await run([row()], { sourceId: 9, rawPayloadId: 33, rowRefs: ['row 4'] });
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 1 });
    expect(stored).toHaveLength(0); // never overwritten, never a second row
    expect(conflictValues).toHaveLength(1);
    expect(conflictValues[0]).toMatchObject({
      subMeter: { id: 7 },
      meterCode: 'SMT-1',
      readingDate: '2026-11-18',
      existingReading: { id: 41 },
      existingValue: '1000.0000',
      incomingValue: '1012.5000',
      incomingUnit: 'kWh',
      incomingRowRef: 'row 4',
      source: { id: 9 },
      rawPayload: { id: 33 },
    });
  });

  it('D8: delivering the same conflicting value again adds nothing new (the unique key ignores it)', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: '1000.0000' }];
    conflictAffected = 0;
    const out = await run([row()]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 0 });
    expect(conflictValues).toHaveLength(1); // attempted, ignored by INSERT IGNORE
  });

  it('D8: two different values for the same new meter and day in ONE batch: the first is stored, the second is quarantined against it', async () => {
    const out = await run([row({ reading_value: '1012.5' }), row({ reading_value: '2000' })]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 1 });
    expect(stored).toHaveLength(1);
    expect(conflictValues[0]).toMatchObject({ existingValue: '1012.5000', incomingValue: '2000.0000', existingReading: { id: stored[0].id } });
  });

  it('D8: a stored reading with NO value (an invalid cell) does not swallow a real incoming value — it is quarantined for review, not dropped as a duplicate', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: null }];
    const out = await run([row()], { sourceId: 9, rawPayloadId: 33, rowRefs: ['row 1'] });
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 1 });
    expect(stored).toHaveLength(0);
    expect(conflictValues[0]).toMatchObject({ existingReading: { id: 41 }, existingValue: null, incomingValue: '1012.5000' });
  });

  it('D8: the same holds inside one batch — an invalid first row for a meter and day, then a valid one: the valid value is quarantined, not lost', async () => {
    const out = await run([row({ reading_value: 'N/A' }), row({ reading_value: '1012.5' })]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 1 });
    expect(stored).toHaveLength(1);
    expect(stored[0].readingValue).toBeNull();
    expect(conflictValues[0]).toMatchObject({ existingValue: null, incomingValue: '1012.5000', existingReading: { id: stored[0].id } });
  });

  it('D8 race: the loser of a concurrent insert finds the winner with a LOCKING (current) read and quarantines its different value, with ITS OWN row reference', async () => {
    // row 0 is a plain duplicate (skipped before the insert); rows 1 and 2 are new; the bulk insert and row 2's own insert hit the unique key
    existing = [{ subMeterId: 7, readingDate: '2026-11-17', id: 40, readingValue: '900.0000' }];
    raceWinner = { id: 77, readingValue: '1000.0000' };
    failSaveCalls = new Set([1, 3]); // call 1 = the bulk insert, call 2 = row "2026-11-18" (inserts), call 3 = row "2026-11-19" (loses)
    const out = await run(
      [row({ reading_date: '2026-11-17', reading_value: '900' }), row({ reading_date: '2026-11-18', reading_value: '1012.5' }), row({ reading_date: '2026-11-19', reading_value: '1020' })],
      { sourceId: 9, rawPayloadId: 33, rowRefs: ['row 1', 'row 2', 'row 3'] },
    );
    expect(lockedReads).toBe(1); // a plain SELECT would read this transaction's snapshot, which cannot contain the winner
    expect(out).toMatchObject({ duplicateReadingCount: 2, conflictCount: 1 });
    expect(conflictValues).toHaveLength(1);
    expect(conflictValues[0]).toMatchObject({ readingDate: '2026-11-19', existingReading: { id: 77 }, existingValue: '1000.0000', incomingValue: '1020.0000', incomingRowRef: 'row 3' });
  });

  it('D8 race: the same value as the winner is a plain duplicate — nothing quarantined', async () => {
    raceWinner = { id: 77, readingValue: '1012.5000' };
    failSaveCalls = new Set([1, 2]);
    const out = await run([row()]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 0 });
    expect(conflictValues).toHaveLength(0);
  });

  it('D8 race: if the winner cannot be read at all the value is STILL quarantined (with no known stored value) — it is never silently lost', async () => {
    raceWinner = null;
    failSaveCalls = new Set([1, 2]);
    const out = await run([row()], { sourceId: 9, rawPayloadId: 33, rowRefs: ['row 1'] });
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 1 });
    expect(conflictValues[0]).toMatchObject({ existingValue: null, incomingValue: '1012.5000', incomingRowRef: 'row 1' });
  });

  it('a soft-deleted reading still occupies the day (a plain duplicate) but is not compared', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: '1.0000', deletedAt: new Date() }];
    const out = await run([row()]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 0 });
    expect(conflictValues).toHaveLength(0);
  });

  it('failing to write the quarantine record never loses the batch: the other readings are stored and nothing throws', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: '1000.0000' }];
    conflictInsertFails = true;
    const out = await run([row(), row({ reading_date: '2026-11-19', reading_value: '1020' })]);
    expect(out).toMatchObject({ duplicateReadingCount: 1, conflictCount: 0 });
    expect(stored.map((r) => r.readingDate)).toEqual(['2026-11-19']);
  });

  it('an unknown meter is stored as an unmapped anomaly (VAL-007, pending) exactly as before — no de-duplication applies to it', async () => {
    const out = await run([row({ meter_id: 'NOPE' }), row({ meter_id: 'NOPE' })]);
    expect(out.duplicateReadingCount).toBe(0);
    expect(stored).toHaveLength(2);
    expect(stored[0]).toMatchObject({ validationStatus: ReadingValidationStatus.ANOMALY, anomalyCode: ReadingAnomalyCode.UNMAPPED_METER, approvalStatus: ReadingApprovalStatus.PENDING, subMeter: null });
  });

  it('flags a malformed row for review instead of failing the batch (value kept as NULL)', async () => {
    const out = await run([row({ reading_value: 'N/A' })]);
    expect(out.checkFlagged).toBe(0); // row-level validation flags it, not the automatic checks
    expect(stored[0]).toMatchObject({ readingValue: null, anomalyCode: ReadingAnomalyCode.NON_NUMERIC_READING_VALUE, approvalStatus: ReadingApprovalStatus.PENDING });
  });

  it('an empty batch persists nothing', async () => {
    expect(await run([])).toMatchObject({ duplicateReadingCount: 0, conflictCount: 0 });
    expect(stored).toHaveLength(0);
  });
});
