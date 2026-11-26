import { BadRequestException, ConflictException } from '@nestjs/common';
import { READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { EVIDENCE, EXCEPTION_TYPE, IMPORT_CHANNEL, RECORD_STATUS, RESOLUTION } from './meter-master.constants';
import { MeterMasterImportService } from './meter-master-import.service';
import { MatchDecision } from './meter-match';

const MAPPING = { version: 1, format: 'csv', fields: { externalMeterId: { from: 'Meter No' }, serialNumber: { from: 'Serial' }, propertyRef: { from: 'Site' }, unitRef: { from: 'Flat' } } };
const FILE = [
  'Meter No,Serial,Site,Flat',
  'E1,S1,AZR,101', //            maps automatically
  'E2,S2,AZR,102', //            no CCB meter
  ',S3,AZR,103', //              no identifier → unusable
  'E1,S1,AZR,101', //            the same row again → counted, not processed twice
  'E4,S4,AZR,104', //            the same identifier with different details…
  'E4,S9,AZR,104', //            …twice in one file
].join('\n');
const METER = { id: 1, businessCode: 'SMT-1', serialNumber: 'S1', status: 'active', assignment: { unitId: 11, unitNumber: '101', propertyId: 1, propertyName: 'Azure', effectiveFrom: '2025-01-01' }, mappedExternalIds: [] };

/** A tiny in-memory repository: enough of TypeORM's surface for the import service. */
function fakeRepo<T extends { id?: number }>() {
  const rows: T[] = [];
  let next = 1;
  return {
    rows,
    create: jest.fn((value: Partial<T>) => ({ ...value }) as T),
    save: jest.fn(async (entity: T) => {
      if (!entity.id) {
        entity.id = next++;
        rows.push(entity);
      } else {
        const index = rows.findIndex((r) => r.id === entity.id);
        if (index >= 0) rows[index] = entity;
      }
      return entity;
    }),
    find: jest.fn(async (options: { where: { recordKey?: { value: string[] } } }) => {
      const keys = options.where.recordKey?.value ?? [];
      return rows.filter((r) => keys.includes((r as unknown as { recordKey: string }).recordKey));
    }),
    findOne: jest.fn(async () => null),
  };
}

describe('MeterMasterImportService (idempotent import, counts, exception queue, audit)', () => {
  let source: Record<string, unknown>;
  let imports: ReturnType<typeof fakeRepo<Record<string, unknown> & { id?: number }>>;
  let records: ReturnType<typeof fakeRepo<Record<string, unknown> & { id?: number }>>;
  let decisions: Record<string, MatchDecision>;
  let decide: jest.Mock;
  let mapCalls: Array<Record<string, unknown>>;
  let mapImpl: jest.Mock;
  let putCalls: Array<Record<string, unknown>>;
  let audits: Array<Record<string, unknown>>;
  let lockHeld: boolean;
  let released: number;
  let service: MeterMasterImportService;

  beforeEach(() => {
    source = { id: 3, code: 'provider-a', name: 'Provider A', timezone: 'Asia/Dubai', mapping: { meterKey: { strategy: 'alias' } } };
    imports = fakeRepo();
    records = fakeRepo();
    decisions = {
      E1: { outcome: 'auto_map', meter: METER, evidence: EVIDENCE.SERIAL_NUMBER, validFrom: '2025-01-01' },
      E2: { outcome: 'exception', type: EXCEPTION_TYPE.NO_MATCH, detail: 'No CCB meter has serial number S2.', candidates: [] },
    };
    decide = jest.fn((row: { externalMeterId: string }) => decisions[row.externalMeterId]);
    mapCalls = [];
    mapImpl = jest.fn(async (input: Record<string, unknown>) => {
      mapCalls.push(input);
      return { mapping: { id: 500 + mapCalls.length }, created: true, closed: [] };
    });
    putCalls = [];
    audits = [];
    lockHeld = false;
    released = 0;
    service = new MeterMasterImportService(
      { findOne: jest.fn(async () => source) } as never,
      imports as never,
      records as never,
      { buildContext: jest.fn(async () => ({})), decide, claim: jest.fn() } as never,
      { map: mapImpl, closeEndedMappings: jest.fn(async () => 0) } as never,
      { acquire: jest.fn(async () => (lockHeld ? null : { release: async () => void (released += 1) })) } as never,
      { record: jest.fn(async (entry: Record<string, unknown>) => void audits.push(entry)) } as never,
      { put: jest.fn(async (input: Record<string, unknown>) => (putCalls.push(input), { ref: `provider-a/2026/11/20/${String(input.hash)}.csv` })) } as never,
    );
  });

  const run = (over: Record<string, unknown> = {}) => service.run({ sourceId: 3, channel: IMPORT_CHANNEL.FILE, mapping: MAPPING, content: Buffer.from(FILE), fileName: 'meters.csv', userId: 7, ...over });

  it('maps what is verified, queues what is not, rejects what is unusable — and every row is accounted for', async () => {
    const outcome = await run();
    expect(outcome).toMatchObject({ dryRun: false, status: 'completed', readingsUseIdentifiers: true, counts: { rowsTotal: 6, autoMapped: 1, alreadyMapped: 0, pendingReview: 2, rejected: 1, duplicateRows: 2 } });
    const c = outcome.counts;
    expect(c.autoMapped + c.alreadyMapped + c.pendingReview + c.rejected + c.duplicateRows).toBe(c.rowsTotal);

    const byKey = new Map(records.rows.map((r) => [r.recordKey as string, r]));
    expect(byKey.get('E1')).toMatchObject({ status: RECORD_STATUS.MAPPED, resolution: RESOLUTION.AUTO, evidence: EVIDENCE.SERIAL_NUMBER });
    expect(byKey.get('E2')).toMatchObject({ status: RECORD_STATUS.PENDING, exceptionType: EXCEPTION_TYPE.NO_MATCH });
    expect(byKey.get('E4')).toMatchObject({ status: RECORD_STATUS.PENDING, exceptionType: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID });
    expect(String(byKey.get('E4')?.exceptionDetail)).toMatch(/appears 2 times/);
    expect([...byKey.keys()].filter((k) => k.startsWith('invalid:'))).toHaveLength(1);
    expect(records.rows.find((r) => String(r.recordKey).startsWith('invalid:'))).toMatchObject({ status: RECORD_STATUS.REJECTED });
    expect(records.rows.find((r) => r.recordKey === 'E1')?.raw).toMatchObject({ 'Meter No': 'E1', Serial: 'S1' }); // the row as the provider sent it
  });

  it('the mapping is made once, through the mapping service, pointing back at the record and the import, with CCB\'s own installation date as its start — and no assignment is touched', async () => {
    await run();
    expect(mapCalls).toHaveLength(1);
    expect(mapCalls[0]).toMatchObject({ sourceId: 3, subMeterId: 1, externalId: 'E1', validFrom: '2025-01-01', method: 'auto', userId: 7 });
    expect(mapCalls[0].recordId).toBe(records.rows.find((r) => r.recordKey === 'E1')?.id);
    expect(mapCalls[0].importId).toBe(imports.rows[0].id);
  });

  it('keeps the original payload (its hash and where it is stored), the mapping used, and audits the import with its counts', async () => {
    await run();
    expect(putCalls[0]).toMatchObject({ sourceCode: 'provider-a', extension: 'csv' });
    expect(imports.rows[0]).toMatchObject({ channel: 'file', format: 'csv', fileName: 'meters.csv', rowsTotal: 6, importedBy: 7, status: 'completed' });
    expect(String(imports.rows[0].rawRef)).toContain(String(imports.rows[0].contentHash));
    expect(imports.rows[0].mapping).toMatchObject({ format: 'csv', fields: { externalMeterId: { from: 'Meter No' } } });
    expect(audits[0]).toMatchObject({ action: READING_SOURCE_AUDIT_ACTION.METER_IMPORT, performedBy: 7, newValue: { autoMapped: 1, pendingReview: 2, rejected: 1 } });
  });

  it('is IDEMPOTENT: importing the same data again adds no record, no mapping, no assignment — the mapped identifier is "already mapped", the rest is evaluated again', async () => {
    await run();
    const recordCount = records.rows.length;
    const second = await run();
    expect(records.rows).toHaveLength(recordCount);
    expect(mapCalls).toHaveLength(1); // not mapped a second time
    expect(second.counts).toMatchObject({ autoMapped: 0, alreadyMapped: 1, pendingReview: 2, rejected: 1, duplicateRows: 2 });
    expect(decide.mock.calls.filter(([row]) => (row as { externalMeterId: string }).externalMeterId === 'E1')).toHaveLength(1); // evaluated in the first import only
    expect(imports.rows).toHaveLength(2); // each import is history
    expect(records.rows.find((r) => r.recordKey === 'E1')?.lastImport).toBe(imports.rows[1]);
  });

  it('a record an administrator refused stays refused when the same data comes again (their decision is not undone by a re-import)', async () => {
    await run();
    const e2 = records.rows.find((r) => r.recordKey === 'E2') as Record<string, unknown>;
    Object.assign(e2, { status: RECORD_STATUS.REJECTED, resolvedBy: 9, resolutionNote: 'Not one of ours' });
    decide.mockClear();
    const again = await run();
    expect(decide.mock.calls.map(([row]) => (row as { externalMeterId: string }).externalMeterId)).not.toContain('E2');
    expect(again.counts.rejected).toBe(2); // the unusable row and the refused record
    expect(e2.status).toBe(RECORD_STATUS.REJECTED);
  });

  it('a record whose details changed is evaluated again (a mapped one with the same details is not)', async () => {
    await run();
    const changed = FILE.replace('E2,S2,AZR,102', 'E2,S2,AZR,202');
    decide.mockClear();
    await run({ content: Buffer.from(changed) });
    const evaluated = decide.mock.calls.map(([row]) => (row as { externalMeterId: string }).externalMeterId);
    expect(evaluated).toContain('E2');
    expect(evaluated).not.toContain('E1');
  });

  it('a dry run reads, matches and reports — and writes NOTHING (no import, no record, no mapping, no stored payload, no audit)', async () => {
    const outcome = await run({ dryRun: true });
    expect(outcome).toMatchObject({ dryRun: true, importId: null, status: 'dry_run', counts: { rowsTotal: 6, autoMapped: 1, pendingReview: 2, rejected: 1, duplicateRows: 2 } });
    expect(outcome.rows.map((r) => r.outcome)).toEqual(expect.arrayContaining(['would_auto_map', 'pending_review', 'rejected', 'duplicate_row']));
    expect(imports.rows).toHaveLength(0);
    expect(records.rows).toHaveLength(0);
    expect(mapCalls).toHaveLength(0);
    expect(putCalls).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('refuses a second import of the same source while one runs, and always gives the lock back', async () => {
    lockHeld = true;
    await expect(run()).rejects.toBeInstanceOf(ConflictException);
    expect(released).toBe(0);
    lockHeld = false;
    await run();
    expect(released).toBe(1);
    decide.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    await run(); // an error inside one record does not stop the import…
    expect(released).toBe(2); // …and the lock is released
  });

  it('a record that fails unexpectedly goes to the queue with a reference — the import still completes and says so, without the internal text', async () => {
    decide.mockImplementationOnce(() => {
      throw new Error('SQL: INSERT INTO secret_table …');
    });
    const outcome = await run();
    expect(outcome.status).toBe('completed');
    const failed = records.rows.find((r) => r.recordKey === 'E1') as Record<string, unknown>;
    expect(failed).toMatchObject({ status: RECORD_STATUS.PENDING });
    expect(String(failed.exceptionDetail)).toMatch(/internal error \(reference [0-9a-f]{8}\)/);
    expect(String(failed.exceptionDetail)).not.toMatch(/secret_table/);
    expect(imports.rows[0].errorMessage).toMatch(/internal error/);
  });

  it('when the mapping cannot be written because someone mapped the identifier meanwhile, the record waits for a decision instead of overriding', async () => {
    mapImpl.mockRejectedValueOnce(new ConflictException('"E1" is already mapped to another CCB meter.'));
    const outcome = await run();
    expect(outcome.counts.autoMapped).toBe(0);
    expect(records.rows.find((r) => r.recordKey === 'E1')).toMatchObject({ status: RECORD_STATUS.PENDING, exceptionType: EXCEPTION_TYPE.DUPLICATE_EXTERNAL_ID, matchedSubMeter: null });
  });

  describe('what it refuses before touching anything', () => {
    it('an invalid mapping (400 naming the settings), an empty file, a file with no records', async () => {
      await expect(run({ mapping: { format: 'csv', fields: {} } })).rejects.toMatchObject({ response: { issues: expect.arrayContaining([expect.objectContaining({ path: 'mapping.fields.externalMeterId' })]) } });
      await expect(run({ content: Buffer.alloc(0) })).rejects.toBeInstanceOf(BadRequestException);
      await expect(run({ content: Buffer.from('Meter No,Serial,Site,Flat\n') })).rejects.toThrow(/no meter records/);
      expect(imports.rows).toHaveLength(0);
      expect(putCalls).toHaveLength(0);
    });

    it('the API channel reads the posted records as JSON whatever format the mapping says', async () => {
      const posted = JSON.stringify([{ id: 'E1', sn: 'S1', site: 'AZR', flat: '101' }]);
      const outcome = await run({ channel: IMPORT_CHANNEL.API, mapping: { format: 'csv', fields: { externalMeterId: { from: 'id' }, serialNumber: { from: 'sn' }, propertyRef: { from: 'site' }, unitRef: { from: 'flat' } } }, content: Buffer.from(posted), fileName: null });
      expect(outcome.counts).toMatchObject({ rowsTotal: 1, autoMapped: 1 });
      expect(imports.rows[0]).toMatchObject({ channel: 'api', format: 'json' });
      expect(putCalls[0]).toMatchObject({ extension: 'json' });
    });
  });
});
