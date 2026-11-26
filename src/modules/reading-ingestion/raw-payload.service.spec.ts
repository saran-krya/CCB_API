import { BATCH_ABANDONED_AFTER_MS, BATCH_LEASE_MS, RawBatch, RawPayloadService, sha256 } from './raw-payload.service';
import { BatchStatus } from './reading-source.constants';

const NOW = new Date('2026-11-20T10:00:00.000Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const BYTES = Buffer.from('meter_id,reading_date\nM1,2026-11-19\n');
const batch = (over: Partial<RawBatch> = {}): RawBatch => ({ batchKey: 'f.csv', content: BYTES, contentType: 'text/csv', fileName: 'f.csv', receivedAt: NOW, ...over });
const source = { id: 3, code: 'rest-1', retentionDays: null } as never;

interface Row {
  id: number;
  status: BatchStatus;
  contentHash: string;
  externalEventId: string | null;
  receivedAt: Date;
  processedAt: Date | null;
  retryCount: number;
}

describe('RawPayloadService.record — one batch, one row; a delivery is never reported "duplicate" while its batch is unfinished', () => {
  let rows: Row[];
  let updates: Array<{ where: Record<string, unknown>; patch: Record<string, unknown> }>;
  let updateAffected: number;
  let puts: Array<{ hash: string; extension: string }>;
  let saveError: Error | null;
  let service: RawPayloadService;

  const row = (over: Partial<Row> = {}): Row => ({ id: 1, status: BatchStatus.PROCESSED, contentHash: sha256(BYTES), externalEventId: null, receivedAt: minutesAgo(1), processedAt: null, retryCount: 0, ...over });

  beforeEach(() => {
    rows = [];
    updates = [];
    updateAffected = 1;
    puts = [];
    saveError = null;
    const payloads = {
      findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (where.id) return rows.find((r) => r.id === where.id) ?? null;
        if (where.externalEventId) return rows.find((r) => r.externalEventId === where.externalEventId) ?? null;
        return rows.find((r) => r.contentHash === where.contentHash) ?? null;
      }),
      update: jest.fn(async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
        updates.push({ where, patch });
        return { affected: updateAffected };
      }),
      create: jest.fn((v: Record<string, unknown>) => ({ id: 99, ...v })),
      save: jest.fn(async (v: Record<string, unknown>) => {
        if (saveError) throw saveError;
        return v;
      }),
    };
    const storage = { kind: 'filesystem', put: jest.fn(async (i: { hash: string; extension: string }) => { puts.push(i); return { ref: `rest-1/${i.hash}.${i.extension}` }; }) };
    service = new RawPayloadService(payloads as never, storage as never);
  });

  it('a new batch: the bytes are stored first, then the row — status RECEIVED', async () => {
    const out = await service.record(source, null, batch(), NOW);
    expect(out.kind).toBe('new');
    expect(puts).toHaveLength(1);
    expect(puts[0]).toMatchObject({ hash: sha256(BYTES), extension: 'csv' });
    expect(out.payload).toMatchObject({ status: BatchStatus.RECEIVED, contentHash: sha256(BYTES), storageRef: `rest-1/${sha256(BYTES)}.csv` });
  });

  it('bytes that were already PROCESSED (or partly processed) are a duplicate', async () => {
    rows = [row({ status: BatchStatus.PROCESSED })];
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('duplicate');
    rows = [row({ status: BatchStatus.PARTIAL })];
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('duplicate');
    expect(updates).toEqual([]);
  });

  it('bytes whose batch FAILED are processed again on the same row (an atomic claim, retry count up)', async () => {
    rows = [row({ status: BatchStatus.FAILED })];
    const out = await service.record(source, { id: 8 } as never, batch(), NOW);
    expect(out.kind).toBe('retry');
    expect(updates[0].where).toEqual({ id: 1, status: BatchStatus.FAILED });
    expect(updates[0].patch).toMatchObject({ status: BatchStatus.RECEIVED, errorMessage: null, processedAt: null, receivedAt: NOW, run: { id: 8 } });
    expect(typeof updates[0].patch.retryCount).toBe('function');
  });

  it('a batch that is RECEIVED and FRESH is "in progress" — never "duplicate" (a sender must retry, an adapter must not archive what it fetched)', async () => {
    rows = [row({ status: BatchStatus.RECEIVED, receivedAt: minutesAgo(2) })];
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('in_progress');
    expect(updates).toEqual([]);
  });

  it('a batch left RECEIVED past its lease was abandoned (the server stopped mid-batch): the next delivery takes it over — once', async () => {
    rows = [row({ status: BatchStatus.RECEIVED, receivedAt: minutesAgo(BATCH_LEASE_MS / 60_000 + 1) })];
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('retry');
    expect(updates[0].where).toMatchObject({ id: 1, status: BatchStatus.RECEIVED });
    expect(updates[0].where.receivedAt).toBeDefined(); // the compare-and-set on the lease
    // two deliveries arrive together: the one that loses the compare-and-set finds it already taken
    updateAffected = 0;
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('in_progress');
  });

  it('the same event id with DIFFERENT bytes is never silently dropped: after a finished delivery it is refused by kind (event_reused)', async () => {
    rows = [row({ status: BatchStatus.PROCESSED, externalEventId: 'evt-1', contentHash: sha256(Buffer.from('other bytes')) })];
    const out = await service.record(source, null, batch({ externalEventId: 'evt-1' }), NOW);
    expect(out.kind).toBe('event_reused');
    expect(puts).toHaveLength(0);
  });

  it('the same event id with CORRECTED bytes after a FAILED delivery: the row now describes — and keeps on file — the NEW bytes, and is processed again', async () => {
    rows = [row({ status: BatchStatus.FAILED, externalEventId: 'evt-1', contentHash: sha256(Buffer.from('bad bytes')) })];
    const out = await service.record(source, null, batch({ externalEventId: 'evt-1', contentType: 'application/json', fileName: null, batchKey: 'evt-1' }), NOW);
    expect(out.kind).toBe('retry');
    expect(puts.map((p) => p.hash)).toEqual([sha256(BYTES)]); // the new bytes are written to durable storage
    expect(updates[0].where).toEqual({ id: 1, status: BatchStatus.FAILED });
    expect(updates[0].patch).toMatchObject({ contentHash: sha256(BYTES), storageRef: `rest-1/${sha256(BYTES)}.json`, sizeBytes: BYTES.length, status: BatchStatus.RECEIVED, processedAt: null });
  });

  it('the same event id with the SAME bytes is the ordinary idempotent case', async () => {
    rows = [row({ status: BatchStatus.PROCESSED, externalEventId: 'evt-1' })];
    expect((await service.record(source, null, batch({ externalEventId: 'evt-1' }), NOW)).kind).toBe('duplicate');
  });

  it('two deliveries of new bytes racing: the loser of the unique key is "in progress" while the winner is unfinished, "duplicate" once it is done', async () => {
    saveError = new Error('Duplicate entry for key UQ_rrp_source_hash');
    rows = [];
    // the winner appears between the two reads
    const original = (service as unknown as { payloads: { findOne: jest.Mock } }).payloads.findOne;
    let calls = 0;
    original.mockImplementation(async () => (++calls <= 1 ? null : row({ status: BatchStatus.RECEIVED })));
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('in_progress');
    calls = 0;
    original.mockImplementation(async () => (++calls <= 1 ? null : row({ status: BatchStatus.PROCESSED })));
    expect((await service.record(source, null, batch(), NOW)).kind).toBe('duplicate');
  });

  it('failAbandoned marks only batches that stayed RECEIVED past the abandonment time, with a message that says what happens next', async () => {
    updateAffected = 2;
    expect(await service.failAbandoned(NOW)).toBe(2);
    expect(updates[0].where).toMatchObject({ status: BatchStatus.RECEIVED });
    expect((updates[0].where.receivedAt as { value: Date }).value.getTime()).toBe(NOW.getTime() - BATCH_ABANDONED_AFTER_MS);
    expect(updates[0].patch).toMatchObject({ status: BatchStatus.FAILED, errorMessage: expect.stringContaining('delivered again'), processedAt: NOW });
    expect(BATCH_ABANDONED_AFTER_MS).toBeGreaterThan(BATCH_LEASE_MS); // a batch is taken over before it is called failed
  });
});
