import { MeterReading, ReadingAnomalyCode, ReadingApprovalStatus, ReadingValidationStatus } from '../sftp/entities/meter-reading.entity';
import { DEFAULT_READING_CHECK_SETTINGS } from '../sftp/reading-checks';
import { DEFAULT_READING_RISK_SETTINGS } from '../sftp/reading-risk';
import { ValidationService } from '../sftp/validation.service';
import { MeterReadingFinding } from './entities/meter-reading-finding.entity';
import { ReadingConflict } from './entities/reading-conflict.entity';
import { ReadingIngestionCoreService } from './reading-ingestion-core.service';
import { billCoverageQueryBuilder, findingRecorder, neutralCheckContext } from './reading-ingestion-testspec';

/**
 * A reading for a meter OUTSIDE the communities / properties its source is set up for is held back — stored UNLINKED (no meter, no unit, no property: the same pool as the readings of
 * an unknown meter), never auto-approved, never billed — and a reading that is held (or unknown) is stored once however many times the source delivers it.
 */
describe('ReadingIngestionCoreService — readings held outside the source scope, and the same unlinked reading delivered again', () => {
  const row = (over: Record<string, string> = {}) => ({ meter_id: 'SMT-1', reading_date: '2026-11-18', reading_value: '1012.5', unit: 'kWh', ...over });
  const HIERARCHY = { subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2, assignments: [{ unitId: 70, effectiveFrom: '2026-01-01', effectiveTo: null }] };
  const OTHER_COMMUNITY = { communityIds: [99], propertyIds: [] as number[] };
  const THIS_COMMUNITY = { communityIds: [2], propertyIds: [] as number[] };

  let stored: MeterReading[];
  /** What the lookup of unlinked readings already held for this source finds (raw rows). */
  let heldRows: Array<{ meterId: string; readingDate: string; readingValue: string | null }>;
  let heldLookups: number;
  let core: ReadingIngestionCoreService;
  let manager: never;
  let checks: Record<string, jest.Mock>;
  let findings: ReturnType<typeof findingRecorder>;
  let conflictValues: Array<Record<string, unknown>>;

  beforeEach(() => {
    stored = [];
    heldRows = [];
    heldLookups = 0;
    conflictValues = [];
    const resolver = { resolveBatch: jest.fn(async (ids: string[]) => new Map(ids.filter((id) => id === 'SMT-1').map((id) => [id, HIERARCHY]))) };
    checks = { loadSettings: jest.fn().mockResolvedValue(DEFAULT_READING_CHECK_SETTINGS), loadHistories: jest.fn().mockResolvedValue(new Map()), ...neutralCheckContext() };
    findings = findingRecorder();
    core = new ReadingIngestionCoreService(new ValidationService(), resolver as never, checks as never);

    let lastSelect = '';
    const readQb: Record<string, jest.Mock> = {};
    for (const m of ['withDeleted', 'addSelect', 'where', 'andWhere']) readQb[m] = jest.fn(() => readQb);
    readQb.select = jest.fn((expr: string) => {
      lastSelect = expr;
      return readQb;
    });
    // the held-readings lookup selects the meter identifier; the meter-and-day lookup selects the sub meter
    readQb.getRawMany = jest.fn(async () => {
      if (lastSelect === 'mr.meter_id') {
        heldLookups += 1;
        return heldRows;
      }
      return [];
    });
    const insertQb: Record<string, jest.Mock> = {};
    for (const m of ['insert', 'into', 'orIgnore']) insertQb[m] = jest.fn(() => insertQb);
    insertQb.values = jest.fn((v: Record<string, unknown>) => {
      conflictValues.push(v);
      return insertQb;
    });
    insertQb.execute = jest.fn(async () => ({ raw: { affectedRows: 1 }, identifiers: [] }));
    let nextId = 900;
    manager = {
      getRepository: jest.fn((entity: unknown) => (entity === MeterReadingFinding ? findings.repository : { createQueryBuilder: jest.fn(() => (entity === ReadingConflict ? insertQb : readQb)) })),
      createQueryBuilder: jest.fn(() => billCoverageQueryBuilder(() => [])),
      create: jest.fn((_e: unknown, v: Record<string, unknown>) => ({ ...v })),
      save: jest.fn(async (_e: unknown, v: MeterReading | MeterReading[]) => {
        for (const item of Array.isArray(v) ? v : [v]) {
          item.id = nextId++;
          stored.push(item);
        }
        return v;
      }),
    } as never;
  });

  /** `sourceId` null: the legacy SFTP path, which carries no source id. */
  const run = async (rows: Array<Record<string, string>>, scope: { communityIds: number[]; propertyIds: number[] } | null = null, sourceId: number | null = 9) => {
    const prepared = await core.prepare(rows);
    return core.persist(manager, {
      prepared,
      fallbackDate: '2026-11-18',
      processingStartedAt: new Date('2026-11-19T10:00:00Z'),
      fileName: 'batch',
      trace: { ...(sourceId !== null ? { sourceId } : {}), rawPayloadId: 33, rowRefs: rows.map((_, i) => `row ${i + 1}`), scope },
    });
  };

  describe('a meter outside the source scope', () => {
    it('is held UNLINKED — no meter, no unit, no property, no community — as a pending VAL-016 anomaly, and counted as held, not stored', async () => {
      const out = await run([row()], OTHER_COMMUNITY);

      expect(out).toMatchObject({ quarantinedCount: 1, duplicateReadingCount: 0, conflictCount: 0, checkFlagged: 1 });
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        meterId: 'SMT-1',
        readingValue: '1012.5000',
        subMeter: null,
        propertyUnit: null,
        property: null,
        community: null,
        validationStatus: ReadingValidationStatus.ANOMALY,
        anomalyCode: ReadingAnomalyCode.OUT_OF_SCOPE_METER,
        approvalStatus: ReadingApprovalStatus.PENDING,
        approvedAt: null,
        approvedBy: null,
        source: { id: 9 },
        rawPayload: { id: 33 },
        sourceRowRef: 'row 1',
      });
      expect(stored[0].anomalyMessage).toMatch(/outside the communities and properties this source is set up for/);
      // the explanation is kept with it
      expect(findings.inserted.map((f) => f.code)).toEqual([ReadingAnomalyCode.OUT_OF_SCOPE_METER]);
    });

    it('is never auto-approved, however generous the administrator\'s risk limit is (the finding blocks)', async () => {
      checks.loadRiskSettings.mockResolvedValue({ ...DEFAULT_READING_RISK_SETTINGS, autoApproveMaxScore: 60 });
      await run([row()], OTHER_COMMUNITY);
      expect(stored[0]).toMatchObject({ approvalStatus: ReadingApprovalStatus.PENDING, approvedBy: null });
    });

    it('does not take the meter\'s place for that day: nothing is looked up against its stored readings, no conflict is made, and a different value for the same day is held too', async () => {
      const out = await run([row({ reading_value: '1012.5' }), row({ reading_value: '2000' })], OTHER_COMMUNITY);
      expect(out).toMatchObject({ quarantinedCount: 2, duplicateReadingCount: 0, conflictCount: 0 });
      expect(stored).toHaveLength(2);
      expect(conflictValues).toHaveLength(0);
    });

    it('is linked and judged as usual when the meter IS inside the scope (its community, or its property)', async () => {
      const inCommunity = await run([row()], THIS_COMMUNITY);
      expect(inCommunity.quarantinedCount).toBe(0);
      expect(stored[0]).toMatchObject({ subMeter: { id: 7 }, propertyUnit: { id: 70 }, community: { id: 2 }, approvalStatus: ReadingApprovalStatus.APPROVED });

      stored.length = 0;
      const inProperty = await run([row()], { communityIds: [], propertyIds: [5] });
      expect(inProperty.quarantinedCount).toBe(0);
      expect(stored[0]).toMatchObject({ subMeter: { id: 7 } });
    });

    it('is not a thing for a source with no scope (and none for the legacy SFTP path, which sends none)', async () => {
      expect((await run([row()], null)).quarantinedCount).toBe(0);
      expect(stored[0]).toMatchObject({ subMeter: { id: 7 } });
      stored.length = 0;
      expect((await run([row()], { communityIds: [], propertyIds: [] })).quarantinedCount).toBe(0);
    });

    it('keeps a row-level problem beside the scope finding (a held reading with a negative value says both)', async () => {
      await run([row({ reading_value: '-5' })], OTHER_COMMUNITY);
      expect(stored).toHaveLength(1);
      expect(stored[0].anomalyCode).toBe(ReadingAnomalyCode.OUT_OF_SCOPE_METER);
      expect(findings.inserted.map((f) => f.code)).toEqual([ReadingAnomalyCode.OUT_OF_SCOPE_METER, ReadingAnomalyCode.NEGATIVE_READING_VALUE]);
    });
  });

  describe('the same unlinked reading delivered again (an overlapping pull, a re-sent file, a retried batch)', () => {
    it('a held reading that is already held — same meter, day and value, at the 4 decimals — is a duplicate: nothing is stored again', async () => {
      heldRows = [{ meterId: 'SMT-1', readingDate: '2026-11-18', readingValue: '1012.5000' }];
      const out = await run([row({ reading_value: '1012.50' })], OTHER_COMMUNITY);
      expect(out).toMatchObject({ quarantinedCount: 0, duplicateReadingCount: 1 });
      expect(stored).toHaveLength(0);
      expect(heldLookups).toBe(1);
    });

    it('a DIFFERENT value for a held meter and day is a new claim: it is held as well', async () => {
      heldRows = [{ meterId: 'SMT-1', readingDate: '2026-11-18', readingValue: '1012.5000' }];
      const out = await run([row({ reading_value: '1013' })], OTHER_COMMUNITY);
      expect(out).toMatchObject({ quarantinedCount: 1, duplicateReadingCount: 0 });
      expect(stored).toHaveLength(1);
    });

    it('the same held reading twice in ONE batch is stored once', async () => {
      const out = await run([row(), row()], OTHER_COMMUNITY);
      expect(out).toMatchObject({ quarantinedCount: 1, duplicateReadingCount: 1 });
      expect(stored).toHaveLength(1);
    });

    it('a reading of an unknown meter is stored once, too — in a later batch and within one batch', async () => {
      heldRows = [{ meterId: 'GHOST-1', readingDate: '2026-11-18', readingValue: '10.0000' }];
      const later = await run([row({ meter_id: 'GHOST-1', reading_value: '10' })]);
      expect(later.duplicateReadingCount).toBe(1);
      expect(stored).toHaveLength(0);

      const within = await run([row({ meter_id: 'GHOST-2', reading_value: '7' }), row({ meter_id: 'GHOST-2', reading_value: '7' })]);
      expect(within.duplicateReadingCount).toBe(1);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ meterId: 'GHOST-2', subMeter: null });
    });

    it('does not look anything up for a batch whose readings are all linked, and nothing for the legacy SFTP path (no source id)', async () => {
      await run([row()], THIS_COMMUNITY);
      expect(heldLookups).toBe(0);
      stored.length = 0;
      heldRows = [{ meterId: 'GHOST-1', readingDate: '2026-11-18', readingValue: '10.0000' }];
      const legacy = await run([row({ meter_id: 'GHOST-1', reading_value: '10' })], null, null);
      expect(legacy.duplicateReadingCount).toBe(0);
      expect(stored).toHaveLength(1);
      expect(heldLookups).toBe(0);
    });

    it('never treats a malformed row as "the same": a row with no readable value or date is stored as it always was', async () => {
      heldRows = [{ meterId: 'GHOST-1', readingDate: '2026-11-18', readingValue: '0.0000' }];
      const out = await run([row({ meter_id: 'GHOST-1', reading_value: 'N/A' }), row({ meter_id: 'GHOST-1', reading_date: 'soon', reading_value: '5' })]);
      expect(out.duplicateReadingCount).toBe(0);
      expect(stored).toHaveLength(2);
    });
  });
});
