import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { DEFAULT_READING_CHECK_SETTINGS } from '../sftp/reading-checks';
import { ValidationService } from '../sftp/validation.service';
import { ReadingIngestionCoreService } from '../reading-ingestion/reading-ingestion-core.service';
import { billCoverageQueryBuilder, neutralCheckContext } from '../reading-ingestion/reading-ingestion-testspec';
import { MappingConfig } from '../reading-ingestion/mapping/mapping.types';
import { standardFileMapping } from '../reading-ingestion/mapping/mapping-validator';
import { RawBatch } from '../reading-ingestion/raw-payload.service';
import { BatchStatus } from '../reading-ingestion/reading-source.constants';
import { ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { MeterKeyResolverService } from './meter-key-resolver.service';

const HIERARCHY = { subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2, assignments: [{ unitId: 70, effectiveFrom: '2026-01-01', effectiveTo: null }] };
const batch = (csv: string, over: Partial<RawBatch> = {}): RawBatch => ({ batchKey: 'f.csv', content: Buffer.from(csv), contentType: 'text/csv', fileName: 'f.csv', receivedAt: new Date('2026-11-19T10:00:00Z'), ...over });
const header = 'meter_id,reading_date,reading_value,unit\n';

describe('ReadingSourcePipelineService', () => {
  let stored: MeterReading[];
  let existing: Array<{ subMeterId: number; readingDate: string; id?: number; readingValue?: string | null }>;
  let recordKind: 'new' | 'duplicate' | 'retry' | 'in_progress' | 'event_reused';
  let recorded: RawBatch[];
  let finished: Array<Record<string, unknown>>;
  let readingsFind: jest.Mock;
  let resolution: { map: Map<string, string>; ambiguous: Set<string> };
  let pipeline: ReadingSourcePipelineService;
  /** The unlinked readings the source already holds (what the lookup of held readings finds). */
  let heldRows: Array<{ meterId: string; readingDate: string; readingValue: string | null }>;
  const source = (mapping: MappingConfig | null, expectation: Record<string, unknown> | null = null) => ({ id: 3, code: 'rest-1', timezone: 'Asia/Dubai', isLegacy: false, mapping, expectation }) as never;

  beforeEach(() => {
    stored = [];
    existing = [];
    heldRows = [];
    recordKind = 'new';
    recorded = [];
    finished = [];
    resolution = { map: new Map([['SMT-1', 'SMT-1']]), ambiguous: new Set() };
    const rawPayloads = {
      record: jest.fn(async (_s: unknown, _r: unknown, b: RawBatch) => {
        recorded.push(b);
        return { kind: recordKind, payload: { id: 55, status: 'received' } };
      }),
      finish: jest.fn(async (_p: unknown, patch: Record<string, unknown>) => void finished.push(patch)),
    };
    const resolver = { resolveBatch: jest.fn(async (ids: string[]) => new Map(ids.filter((i) => i === 'SMT-1').map((i) => [i, HIERARCHY]))) };
    const checks = { loadSettings: jest.fn().mockResolvedValue(DEFAULT_READING_CHECK_SETTINGS), loadHistories: jest.fn().mockResolvedValue(new Map()), ...neutralCheckContext() };
    const validation = new ValidationService();
    const core = new ReadingIngestionCoreService(validation, resolver as never, checks as never);
    const qb: Record<string, jest.Mock> = {};
    for (const m of ['withDeleted', 'addSelect', 'where', 'andWhere']) qb[m] = jest.fn(() => qb);
    let lastSelect = '';
    qb.select = jest.fn((expr: string) => {
      lastSelect = expr;
      return qb;
    });
    // the lookup of held (unlinked) readings selects the meter identifier; the meter-and-day lookup selects the sub meter
    qb.getRawMany = jest.fn(async () => (lastSelect === 'mr.meter_id' ? heldRows : existing));
    let nextId = 900;
    const manager = {
      getRepository: jest.fn(() => ({ createQueryBuilder: jest.fn(() => qb), insert: jest.fn() })),
      createQueryBuilder: jest.fn(() => billCoverageQueryBuilder()),
      create: jest.fn((_e: unknown, v: Record<string, unknown>) => ({ ...v })),
      save: jest.fn(async (_e: unknown, v: MeterReading | MeterReading[]) => {
        for (const item of Array.isArray(v) ? v : [v]) {
          item.id = nextId++;
          stored.push(item);
        }
        return v;
      }),
    };
    const dataSource = { transaction: jest.fn(async (cb: (m: unknown) => unknown) => cb(manager)) };
    const keys = { resolve: jest.fn(async () => resolution) } as unknown as MeterKeyResolverService;
    readingsFind = jest.fn(async () => []);
    pipeline = new ReadingSourcePipelineService(rawPayloads as never, core, validation, keys, dataSource as never, { find: readingsFind } as never);
  });

  it('stores the raw bytes first, maps and converts the payload to kWh, ingests it and closes the batch with its counters, tracing every reading to its payload', async () => {
    const mapping = standardFileMapping({ strict: true });
    const result = await pipeline.processBatch(source({ ...mapping, units: { mode: 'strict', conversions: { MWh: 1000 } } } as never), { id: 9 } as never, batch(`${header}SMT-1,2026-11-18,1.2345,MWh\nSMT-1,2026-11-19,5,GJ\n`));
    expect(recorded).toHaveLength(1); // the bytes were recorded before anything could fail
    expect(result).toMatchObject({ kind: 'processed', payloadId: 55, rowsReceived: 2, readingsInserted: 1, readingsDuplicate: 0, readingsConflict: 0, rowsRejected: 1 });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ readingValue: '1234.5000', unit: 'kWh', source: { id: 3 }, rawPayload: { id: 55 }, sourceRowRef: 'row 1' });
    expect(finished[0]).toMatchObject({ status: BatchStatus.PARTIAL, rowsReceived: 2, readingsInserted: 1, rowsRejected: 1, rejected: [{ rowRef: 'row 2', reason: expect.stringContaining('GJ') }] });
  });

  describe('a source set up for some communities only', () => {
    const scoped = (mapping: MappingConfig) => source(mapping, { type: 'none', communityIds: [99] });

    it('holds back a reading for a meter outside its scope — stored unlinked and pending, not counted as stored — and the batch says so', async () => {
      const result = await pipeline.processBatch(scoped(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`));
      expect(result).toMatchObject({ kind: 'processed', rowsReceived: 1, readingsInserted: 0, readingsQuarantined: 1, readingsAnomaly: 1, readingsDuplicate: 0 });
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ subMeter: null, propertyUnit: null, anomalyCode: 'VAL-016', approvalStatus: 'pending', source: { id: 3 }, rawPayload: { id: 55 } });
      expect(finished[0]).toMatchObject({
        status: BatchStatus.PARTIAL,
        readingsInserted: 0,
        readingsAnomaly: 1,
        rejected: [{ rowRef: '(outside source scope)', reason: expect.stringContaining('held back') }],
      });
    });

    it('a later delivery of the same reading — a different file, an overlapping pull — adds nothing: it is a duplicate', async () => {
      heldRows = [{ meterId: 'SMT-1', readingDate: '2026-11-18', readingValue: '10.0000' }];
      const result = await pipeline.processBatch(scoped(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`, { batchKey: 'f2.csv', fileName: 'f2.csv' }));
      expect(result).toMatchObject({ kind: 'processed', readingsInserted: 0, readingsQuarantined: 0, readingsDuplicate: 1 });
      expect(stored).toHaveLength(0);
    });

    it('stores the same reading normally for a source whose scope includes the meter', async () => {
      const result = await pipeline.processBatch(source(standardFileMapping({ strict: true }), { type: 'none', communityIds: [2] }), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`));
      expect(result).toMatchObject({ readingsInserted: 1, readingsQuarantined: 0 });
      expect(stored[0]).toMatchObject({ subMeter: { id: 7 }, approvalStatus: 'approved' });
    });
  });

  it('a re-delivered batch (same bytes, already processed) is an idempotent duplicate: nothing is parsed or stored again', async () => {
    recordKind = 'duplicate';
    const result = await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`));
    expect(result).toMatchObject({ kind: 'duplicate', payloadId: 55 });
    expect(stored).toHaveLength(0);
    expect(finished).toHaveLength(0);
  });

  it('a payload that cannot be read is recorded as FAILED with the reason (its bytes stay on file), never half-applied', async () => {
    const mapping = { ...standardFileMapping({ strict: true }), format: 'json' } as MappingConfig;
    const result = await pipeline.processBatch(source(mapping), null, batch('{not json'));
    expect(result).toMatchObject({ kind: 'failed', payloadId: 55, message: expect.stringContaining('not valid JSON') });
    expect(finished[0]).toMatchObject({ status: BatchStatus.FAILED, errorMessage: expect.stringContaining('not valid JSON') });
    expect(stored).toHaveLength(0);
  });

  it('fails a batch of a source that has no valid mapping, after keeping its bytes', async () => {
    const result = await pipeline.processBatch(source(null), null, batch(header));
    expect(result).toMatchObject({ kind: 'failed', message: expect.stringContaining('no valid mapping') });
    expect(recorded).toHaveLength(1);
    expect(finished[0]).toMatchObject({ status: BatchStatus.FAILED });
  });

  it('an empty payload, and a batch in which EVERY row is rejected (an identifier that matches several meters), fail — nothing is guessed, and the batch stays retryable', async () => {
    expect(await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(header))).toMatchObject({ kind: 'failed', message: 'The payload holds no readings.' });
    resolution = { map: new Map(), ambiguous: new Set(['DUP']) };
    const result = await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(`${header}DUP,2026-11-18,10,kWh\n`));
    expect(result).toMatchObject({ kind: 'failed', message: expect.stringContaining('Every one of the 1 row(s) was rejected') });
    // FAILED (not PARTIAL / PROCESSED): the same bytes delivered again, once the mapping is fixed, are processed instead of being answered "duplicate" for ever
    expect(finished[finished.length - 1]).toMatchObject({ status: BatchStatus.FAILED, errorMessage: expect.stringContaining('Fix the mapping') });
    expect(stored).toHaveLength(0);
  });

  it('an UNEXPECTED error is not shown to anyone: the batch gets a reference and a generic message, the details go to the server log', async () => {
    const log = jest.spyOn((pipeline as unknown as { logger: { error: (m: string) => void } }).logger, 'error').mockImplementation(() => undefined);
    readingsFind.mockRejectedValue(new Error('x'));
    // make the core blow up with the kind of text a database driver produces
    jest.spyOn(ReadingIngestionCoreService.prototype, 'prepare').mockRejectedValueOnce(new Error("ER_LOCK_DEADLOCK: Deadlock found when trying to get lock; try restarting transaction (sql: INSERT INTO meter_readings ... C:\\srv\\ccb\\dist\\x.js)"));
    const result = await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`));
    expect(result.kind).toBe('failed');
    expect(result.message).toMatch(/^The batch could not be imported because of an internal error \(reference [0-9a-f]{8}\)\./);
    expect(result.message).not.toMatch(/deadlock|INSERT|meter_readings|srv/i);
    expect(finished[finished.length - 1]).toMatchObject({ status: BatchStatus.FAILED, errorMessage: result.message }); // what is stored on the batch is the same safe text
    const reference = /reference ([0-9a-f]{8})/.exec(String(result.message))?.[1];
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`[${reference}]`));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Deadlock found')); // the full text is in the log under that reference
  });

  it('a batch that some rows were rejected from, but others were stored from, is PARTIAL (it did something)', async () => {
    const mapping = standardFileMapping({ strict: true });
    const result = await pipeline.processBatch(source(mapping), null, batch(`${header}SMT-1,2026-11-18,10,kWh\nSMT-1,2026-11-19,5,GJ\n`));
    expect(result).toMatchObject({ kind: 'processed', readingsInserted: 1, rowsRejected: 1 });
    expect(finished[0]).toMatchObject({ status: BatchStatus.PARTIAL });
  });

  it('a delivery of bytes that another delivery is still processing is NOT a duplicate: it is a retryable failure, and nothing is parsed or stored', async () => {
    recordKind = 'in_progress';
    const result = await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`));
    expect(result).toMatchObject({ kind: 'failed', retryable: true, payloadId: 55, message: expect.stringContaining('try again shortly') });
    expect(stored).toHaveLength(0);
    expect(finished).toHaveLength(0);
  });

  it('an event id that comes back with DIFFERENT content is refused by name, not silently dropped, and its stored batch is left as it was', async () => {
    recordKind = 'event_reused';
    const result = await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`, { externalEventId: 'evt-1' }));
    expect(result).toMatchObject({ kind: 'failed', message: expect.stringContaining('different content') });
    expect(result.retryable).toBeUndefined();
    expect(finished).toHaveLength(0);
  });

  it('rows set aside by the daily pick are accounted for on the batch (they are not rejected, but the row count must reconcile)', async () => {
    const mapping = { ...standardFileMapping({ strict: true }), date: { format: 'YYYY-MM-DD HH:mm', timezone: 'Asia/Dubai', pick: 'last_in_day' } } as MappingConfig;
    const result = await pipeline.processBatch(source(mapping), null, batch(`${header}SMT-1,2026-11-18 01:00,10,kWh\nSMT-1,2026-11-18 23:00,12,kWh\n`));
    expect(result).toMatchObject({ kind: 'processed', rowsReceived: 2, readingsInserted: 1, rowsRejected: 0 });
    expect(stored[0]).toMatchObject({ readingValue: '12.0000' });
    expect(finished[0].rejected).toEqual([{ rowRef: '(daily pick)', reason: expect.stringContaining('1 other value(s)') }]);
  });

  it('reports conflicts and duplicates found while ingesting', async () => {
    existing = [{ subMeterId: 7, readingDate: '2026-11-18', id: 41, readingValue: '1.0000' }];
    const result = await pipeline.processBatch(source(standardFileMapping({ strict: true })), null, batch(`${header}SMT-1,2026-11-18,10,kWh\n`));
    expect(result).toMatchObject({ kind: 'processed', readingsInserted: 0, readingsDuplicate: 1 });
  });

  describe('preview', () => {
    it('shows what each row would become and writes NOTHING: no raw payload, no reading', async () => {
      readingsFind.mockResolvedValue([{ id: 41, readingDate: '2026-11-18', readingValue: '1.0000', subMeter: { id: 7 } }]);
      const rows = `${header}SMT-1,2026-11-18,10,kWh\nSMT-1,2026-11-19,12,kWh\nNOPE,2026-11-19,5,kWh\nSMT-1,2026-11-20,abc,kWh\nSMT-1,2026-11-21,9,GJ\n`;
      const preview = await pipeline.preview(standardFileMapping({ strict: true }), 3, Buffer.from(rows), 'f.csv');
      expect(preview.ok).toBe(true);
      expect(preview.rows.map((r) => [r.rowRef, r.verdict])).toEqual([['row 1', 'conflict'], ['row 2', 'ok'], ['row 3', 'unmapped'], ['row 4', 'invalid']]);
      expect(preview.rows[0]).toMatchObject({ meterCode: 'SMT-1', value: '10.0000', unit: 'kWh' });
      expect(preview.rejected).toEqual([{ rowRef: 'row 5', reason: expect.stringContaining('GJ'), field: 'unit' }]);
      expect(preview.stats).toMatchObject({ received: 5, rejected: 1 });
      expect(recorded).toHaveLength(0);
      expect(stored).toHaveLength(0);
    });

    it('reports a payload or mapping problem as an error instead of throwing', async () => {
      const preview = await pipeline.preview({ ...standardFileMapping({ strict: true }), format: 'json' } as MappingConfig, null, Buffer.from('{oops'), null);
      expect(preview).toMatchObject({ ok: false, error: expect.stringContaining('not valid JSON'), rows: [] });
    });
  });
});
