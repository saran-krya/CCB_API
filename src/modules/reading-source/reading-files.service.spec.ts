import { BadRequestException } from '@nestjs/common';
import { ReadingFilesService } from './reading-files.service';

/** A query builder whose every method returns itself and records the call; the terminal methods return what the test configures. */
function chain(terminals: Record<string, unknown> = {}, calls: Array<[string, unknown[]]> = []) {
  const proxy: Record<string, unknown> = new Proxy({}, {
    get: (_t, prop: string) => (prop in terminals ? async () => terminals[prop] : (...args: unknown[]) => { calls.push([prop, args]); return proxy; }),
  });
  return proxy;
}

const LEGACY = { id: 1, code: 'legacy-sftp', name: 'SFTP (legacy)', adapterKey: 'sftp', isLegacy: true };

const logItem = (over: Record<string, unknown> = {}) => ({
  id: 11, file_name: 'DTU_A_20261120.csv', file_status: 'processed', dtu: 'A', community: 'Marina', property: 'Tower 1', file_size_bytes: 2048, received_meter_count: 10,
  valid_reading_count: 9, anomaly_count: 1, processing_started_at: null, processing_completed_at: '2026-11-20T01:00:05.000Z', processing_duration_ms: 5000, moved_to_folder: 'processed',
  error_message: null, created_at: '2026-11-20T01:00:00.000Z', reading_date: '2026-11-19', ...over,
});

const batchRow = (over: Record<string, unknown> = {}) => ({
  id: 7, source: { id: 5, code: 'rest-1', name: 'REST', adapterKey: 'rest_pull' }, batchKey: 'page 3', fileName: null, sizeBytes: '300', status: 'processed',
  receivedAt: new Date('2026-11-20T02:00:00.000Z'), processedAt: new Date('2026-11-20T02:00:02.000Z'), errorMessage: null, rowsReceived: 20, readingsInserted: 18,
  readingsDuplicate: 1, readingsConflict: 0, readingsAnomaly: 1, rowsRejected: 1, sourceRefs: { transport: 'rest', host: 'hes.internal.example', page: '3' }, ...over,
});

describe('ReadingFilesService', () => {
  let logItems: Array<Record<string, unknown>>;
  let logTotal: number;
  let batchRows: Array<Record<string, unknown>>;
  let batchTotal: number;
  let findAll: jest.Mock;
  let batchCalls: Array<[string, unknown[]]>;
  let createQueryBuilder: jest.Mock;
  let service: ReadingFilesService;

  const build = () => {
    createQueryBuilder = jest.fn(() => chain({ getManyAndCount: [batchRows, batchTotal] }, batchCalls));
    service = new ReadingFilesService({ createQueryBuilder } as never, { findOne: jest.fn(async () => LEGACY) } as never, { findAll } as never);
  };
  const wheres = () => batchCalls.filter(([m]) => m === 'andWhere' || m === 'where').map(([, a]) => String(a[0]));

  beforeEach(() => {
    logItems = [];
    logTotal = 0;
    batchRows = [];
    batchTotal = 0;
    batchCalls = [];
    findAll = jest.fn(async () => ({ items: logItems, pagination: { total: logTotal } }));
    build();
  });

  describe('list', () => {
    it('merges what every source received into one newest-first list, and adds the totals', async () => {
      logItems = [logItem()];
      logTotal = 40;
      batchRows = [batchRow()];
      batchTotal = 3;
      build();

      const page = await service.list({ page: 1, limit: 25 } as never);

      expect(page.items.map((r) => r.key)).toEqual(['batch:7', 'log:11']); // the REST batch arrived after the SFTP file
      expect(page.total).toBe(43);
    });

    it('a REST payload has no file name, community or reading date, and shows only the whitelisted source details — never the host', async () => {
      batchRows = [batchRow()];
      batchTotal = 1;
      build();

      const [record] = (await service.list({ page: 1, limit: 25 } as never)).items;

      expect(record).toMatchObject({
        kind: 'received', status: 'processed', fileName: null, reference: 'page 3', community: null, property: null, readingDate: null,
        source: { name: 'REST', adapterKey: 'rest_pull' }, recordsReceived: 20, valid: 18, anomaly: 1, rejected: 1, details: { transport: 'rest', page: '3' }, sftpFileId: null, batchId: 7,
      });
      expect(JSON.stringify(record)).not.toContain('hes.internal.example');
    });

    it('an SFTP file keeps everything the file log knew about it, under the legacy SFTP source', async () => {
      logItems = [logItem()];
      logTotal = 1;
      build();

      const [record] = (await service.list({ page: 1, limit: 25 } as never)).items;

      expect(record).toMatchObject({
        key: 'log:11', kind: 'received', receivedAt: '2026-11-20T01:00:00.000Z', expectedAt: null, fileName: 'DTU_A_20261120.csv', sizeBytes: 2048, community: 'Marina', property: 'Tower 1', readingDate: '2026-11-19', status: 'processed',
        valid: 9, anomaly: 1, recordsReceived: 10, source: { id: 1, name: 'SFTP (legacy)', adapterKey: 'sftp' }, details: { transport: 'sftp', movedTo: 'processed' }, sftpFileId: 11,
      });
    });

    it('says whether a batch can still be run again — its raw payload purged by the retention policy or not — and nothing of the kind for an SFTP file-log record', async () => {
      batchRows = [batchRow({ id: 8, status: 'failed', purgedAt: new Date('2026-11-21T00:00:00.000Z') }), batchRow({ id: 7, status: 'failed', purgedAt: null }), batchRow({ id: 6 })];
      batchTotal = 3;
      logItems = [logItem()];
      logTotal = 1;
      build();

      const { items } = await service.list({ page: 1, limit: 25 } as never);

      expect(Object.fromEntries(items.map((record) => [record.key, record.purged]))).toEqual({ 'batch:8': true, 'batch:7': false, 'batch:6': false, 'log:11': null });
    });

    it('an expected delivery that never arrived is a MISSING record, apart from the received ones — it has no file', async () => {
      logItems = [logItem({ id: 12, file_name: null, file_status: 'missing', file_size_bytes: null, processing_completed_at: null, valid_reading_count: 0, anomaly_count: 0, received_meter_count: 0 })];
      logTotal = 1;
      build();

      const [record] = (await service.list({ page: 1, limit: 25 } as never)).items;

      expect(record).toMatchObject({ kind: 'missing', status: 'missing', fileName: null, reference: 'A', sizeBytes: null, processedAt: null });
    });

    it('an expected delivery has NO received time — the stamp its row carries is when it was due (expectedAt); nothing received has an expectedAt', async () => {
      logItems = [
        logItem({ id: 12, file_name: null, file_status: 'missing', file_size_bytes: null, processing_completed_at: null, created_at: '2026-11-20T00:30:00.000Z' }),
        logItem({ id: 13, created_at: '2026-11-19T01:00:00.000Z' }),
      ];
      logTotal = 2;
      batchRows = [batchRow()];
      batchTotal = 1;
      build();

      const items = (await service.list({ page: 1, limit: 25 } as never)).items;
      const [missing, file, rest] = [items.find((r) => r.key === 'log:12'), items.find((r) => r.key === 'log:13'), items.find((r) => r.key === 'batch:7')];

      expect(missing).toMatchObject({ kind: 'missing', receivedAt: null, expectedAt: '2026-11-20T00:30:00.000Z' });
      expect(file).toMatchObject({ kind: 'received', receivedAt: '2026-11-19T01:00:00.000Z', expectedAt: null });
      expect(rest).toMatchObject({ kind: 'received', receivedAt: '2026-11-20T02:00:00.000Z', expectedAt: null });
    });

    it('an expected delivery keeps its place in the newest-first order, by when it was due', async () => {
      logItems = [
        logItem({ id: 12, file_name: null, file_status: 'missing', file_size_bytes: null, created_at: '2026-11-20T03:00:00.000Z' }), // due after the REST batch arrived
        logItem({ id: 13, created_at: '2026-11-20T01:00:00.000Z' }),
      ];
      logTotal = 2;
      batchRows = [batchRow()]; // arrived 02:00
      batchTotal = 1;
      build();

      const keys = (await service.list({ page: 1, limit: 25 } as never)).items.map((r) => r.key);

      expect(keys).toEqual(['log:12', 'batch:7', 'log:13']);
    });

    it('a community, property or reading-date filter can only be answered by the SFTP file log — batches carry none, so they are not asked', async () => {
      await service.list({ page: 1, limit: 25, communityId: 3 } as never);

      expect(createQueryBuilder).not.toHaveBeenCalled();
      expect(findAll).toHaveBeenCalledWith(expect.objectContaining({ communityId: 3, sortBy: 'createdAt', page: 1, limit: 25 }));
    });

    it('the received date is the SFTP date of the file log and the received day of a batch', async () => {
      await service.list({ page: 1, limit: 25, receivedDate: '2026-11-20' } as never);

      expect(findAll).toHaveBeenCalledWith(expect.objectContaining({ sftpDate: '2026-11-20' }));
      expect(wheres().some((w) => /DATE\(p\.received_at\) = :receivedDate/.test(w))).toBe(true);
    });

    it('a source type other than SFTP leaves the SFTP file log out; "sftp" leaves out the other sources only when asked', async () => {
      await service.list({ page: 1, limit: 25, sourceType: 'rest_pull' } as never);
      expect(findAll).not.toHaveBeenCalled();
      expect(wheres().some((w) => /s\.adapterKey = :sourceType/.test(w))).toBe(true);

      findAll.mockClear();
      await service.list({ page: 1, limit: 25, sourceType: 'sftp' } as never);
      expect(findAll).toHaveBeenCalled();
    });

    it('the legacy SFTP source is listed from its file log, never twice through its batches', async () => {
      await service.list({ page: 1, limit: 25 } as never);

      expect(wheres().some((w) => /s\.isLegacy = :legacy/.test(w))).toBe(true);
    });

    it('a status only one kind of record can have asks only that kind', async () => {
      await service.list({ page: 1, limit: 25, status: 'partial' } as never);
      expect(findAll).not.toHaveBeenCalled(); // a file-log row is never "partial"

      createQueryBuilder.mockClear();
      await service.list({ page: 1, limit: 25, status: 'missing' } as never);
      expect(createQueryBuilder).not.toHaveBeenCalled(); // a batch never "did not arrive"
      expect(findAll).toHaveBeenCalledWith(expect.objectContaining({ status: 'missing' }));
    });

    it('refuses a page too far down the merged list instead of reading thousands of rows', async () => {
      await expect(service.list({ page: 201, limit: 25 } as never)).rejects.toBeInstanceOf(BadRequestException);
      expect(findAll).not.toHaveBeenCalled();
    });
  });
});
