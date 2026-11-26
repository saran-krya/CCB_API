import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ReadingSourceMonitorService } from './reading-source-monitor.service';

/** A query builder whose every method returns itself and records the call; the terminal methods return what the test configures. */
function chain(terminals: Record<string, unknown> = {}, calls: Array<[string, unknown[]]> = []) {
  const proxy: Record<string, unknown> = new Proxy({}, {
    get: (_t, prop: string) => (prop in terminals ? async () => terminals[prop] : (...args: unknown[]) => { calls.push([prop, args]); return proxy; }),
  });
  return proxy;
}

describe('ReadingSourceMonitorService', () => {
  let source: Record<string, unknown>;
  let audits: Array<Record<string, unknown>>;
  let payload: Record<string, unknown> | null;
  let purge: jest.Mock;
  let rawStream: unknown;
  let repos: Record<string, Record<string, unknown>>;
  let sourceService: { getEntity: jest.Mock; list: jest.Mock };
  let service: ReadingSourceMonitorService;

  const build = () => {
    const r = repos;
    service = new ReadingSourceMonitorService(r.sources as never, r.runs as never, r.payloads as never, r.conflicts as never, r.subMeters as never, r.masterMeters as never, r.readings as never, r.ingestionLogs as never, { purgeExpired: purge, openStream: () => rawStream } as never, sourceService as never, { record: async (e: Record<string, unknown>) => void audits.push(e) } as never);
  };

  beforeEach(() => {
    source = { id: 4, code: 'rest-1', timezone: 'Asia/Dubai', isLegacy: false, retentionDays: null, expectation: null };
    audits = [];
    payload = null;
    purge = jest.fn(async () => ({ purged: 3, failed: 0 }));
    rawStream = { pipe: jest.fn() };
    sourceService = { getEntity: jest.fn(async () => source), list: jest.fn(async () => []) };
    repos = {
      sources: {}, runs: {}, conflicts: {}, subMeters: {}, masterMeters: {}, readings: {}, ingestionLogs: {},
      payloads: { findOne: jest.fn(async () => payload) },
    };
    build();
  });

  describe('lists (a paginated query with joins needs ENTITY property names in orderBy — raw column names crash TypeORM)', () => {
    it('runs: newest first by startedAt', async () => {
      const calls: Array<[string, unknown[]]> = [];
      repos.runs = { createQueryBuilder: () => chain({ getManyAndCount: [[], 0] }, calls) };
      build();
      await service.listRuns(4, { page: 2, limit: 10 } as never);
      expect(calls.find(([m]) => m === 'orderBy')?.[1][0]).toBe('r.startedAt');
      expect(calls.find(([m]) => m === 'skip')?.[1][0]).toBe(10);
    });

    it('batches: newest first by receivedAt, filtered by source / status / text', async () => {
      const calls: Array<[string, unknown[]]> = [];
      repos.payloads = { createQueryBuilder: () => chain({ getManyAndCount: [[], 0] }, calls) };
      build();
      await service.listBatches(null, { page: 1, limit: 25, sourceId: 4, status: 'failed', search: 'evt' } as never);
      expect(calls.find(([m]) => m === 'orderBy')?.[1][0]).toBe('p.receivedAt');
      const wheres = calls.filter(([m]) => m === 'andWhere').map(([, a]) => String(a[0]));
      expect(wheres.some((w) => /s\.id = :scope/.test(w))).toBe(true);
      expect(wheres.some((w) => /p\.status = :status/.test(w))).toBe(true);
      expect(wheres.some((w) => /batch_key LIKE/.test(w))).toBe(true);
    });

    it('batches can be narrowed to one source TYPE (the adapter key) — and only when asked', async () => {
      const calls: Array<[string, unknown[]]> = [];
      repos.payloads = { createQueryBuilder: () => chain({ getManyAndCount: [[], 0] }, calls) };
      build();
      await service.listBatches(null, { page: 1, limit: 25, sourceType: 'mqtt' } as never);
      const typeCall = calls.find(([m, a]) => m === 'andWhere' && /s\.adapterKey = :sourceType/.test(String(a[0])));
      expect(typeCall?.[1][1]).toEqual({ sourceType: 'mqtt' });

      const without: Array<[string, unknown[]]> = [];
      repos.payloads = { createQueryBuilder: () => chain({ getManyAndCount: [[], 0] }, without) };
      build();
      await service.listBatches(null, { page: 1, limit: 25 } as never);
      expect(without.some(([m, a]) => m === 'andWhere' && /adapterKey/.test(String(a[0])))).toBe(false);
    });

    it('batches of one source check the source exists first (404 otherwise)', async () => {
      sourceService.getEntity.mockRejectedValueOnce(new NotFoundException('Reading source not found.'));
      await expect(service.listBatches(99, { page: 1, limit: 25 } as never)).rejects.toThrow(NotFoundException);
    });
  });

  describe('batch detail and raw download', () => {
    it('an unknown batch is 404', async () => {
      await expect(service.getBatch(1)).rejects.toThrow(NotFoundException);
      await expect(service.openRaw(1, 5)).rejects.toThrow(NotFoundException);
    });

    it('says whether the raw bytes are still on file', async () => {
      payload = { id: 1, source: { id: 4, code: 'rest-1', name: 'REST' }, batchKey: 'k', sizeBytes: '12', storageRef: 'a/b.json', purgedAt: null, run: { id: 9 }, status: 'processed', rejected: null };
      expect(await service.getBatch(1)).toMatchObject({ rawAvailable: true, sizeBytes: 12, runId: 9 });
      payload.purgedAt = new Date();
      expect(await service.getBatch(1)).toMatchObject({ rawAvailable: false });
    });

    it('names the source type, and shows only the source details a business user may see — a REST batch has no file path, and no host, cursor or hash is ever passed on', async () => {
      payload = {
        id: 2, source: { id: 5, code: 'rest-1', name: 'REST', adapterKey: 'rest_pull' }, batchKey: 'page 3', sizeBytes: '9', storageRef: null, purgedAt: null, run: null, status: 'processed', rejected: null,
        sourceRefs: { transport: 'rest', host: 'hes.internal.example', page: '3', cursor: 'abc', offset: '200' },
      };
      const rest = await service.getBatch(2);
      expect(rest.source.adapterKey).toBe('rest_pull');
      expect(rest.details).toEqual({ transport: 'rest', page: '3' });
      expect(JSON.stringify(rest)).not.toContain('hes.internal.example');

      payload = { ...payload, source: { id: 6, code: 'hes-sftp', name: 'SFTP', adapterKey: 'sftp' }, fileName: 'DTU_A.csv', sourceRefs: { transport: 'sftp', remotePath: '/out/DTU_A.csv', sha256: 'deadbeef' } };
      expect((await service.getBatch(2)).details).toEqual({ transport: 'sftp', remotePath: '/out/DTU_A.csv' });

      payload = { ...payload, sourceRefs: null };
      expect((await service.getBatch(2)).details).toBeNull();
    });

    it('a purged payload cannot be downloaded; a download is audited with who took which payload (never its content)', async () => {
      payload = { id: 1, source: { id: 4 }, batchKey: 'evt-1', sizeBytes: '5', storageRef: 'a/b.json', purgedAt: new Date() };
      await expect(service.openRaw(1, 5)).rejects.toThrow(/purged/);
      payload.purgedAt = null;
      const opened = await service.openRaw(1, 5);
      expect(opened.stream).toBe(rawStream);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ action: 'RAW_DOWNLOAD', entityId: 4, performedBy: 5, newValue: { batchId: 1, batchKey: 'evt-1', sizeBytes: 5 } });
    });
  });

  describe('retention (D4: nothing is deleted without an explicit policy)', () => {
    it('refuses to purge a source that has no retention policy', async () => {
      await expect(service.purgeExpired(4, 5)).rejects.toThrow(BadRequestException);
      expect(purge).not.toHaveBeenCalled();
    });

    it('purges only that source\'s expired payloads and audits it', async () => {
      source.retentionDays = 90;
      expect(await service.purgeExpired(4, 5)).toEqual({ purged: 3, failed: 0, retentionDays: 90 });
      expect(purge).toHaveBeenCalledWith(expect.any(Date), 4);
      expect(audits[0]).toMatchObject({ action: 'PURGE_RAW', entityId: 4, newValue: { purged: 3, retentionDays: 90 } });
    });
  });

  describe('expected versus received', () => {
    afterEach(() => jest.useRealTimers());

    it('a source with no expectation owes nothing', async () => {
      expect(await service.expected(4, '2026-11-10')).toEqual({ type: 'none', date: '2026-11-10', state: 'due', expected: 0, received: 0, missing: [], missingTruncated: false });
    });

    it('before the day\'s cut-off a missing delivery is only "pending"; after it (or for a past day) it is "due"', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-11-19T04:00:00Z')); // 08:00 in Dubai
      source.expectation = { type: 'none', cutoffTime: '12:00' };
      expect((await service.expected(4)).state).toBe('pending');
      source.expectation = { type: 'none', cutoffTime: '06:00' };
      expect((await service.expected(4)).state).toBe('due');
      source.expectation = { type: 'none', cutoffTime: '12:00' };
      expect((await service.expected(4, '2026-11-18')).state).toBe('due');
    });

    it('file_per_dtu: every registered DTU owes a file, and the nightly job\'s "missing" rows say which did not come', async () => {
      source.expectation = { type: 'file_per_dtu' };
      repos.masterMeters = { createQueryBuilder: () => chain({ getCount: 10 }) };
      repos.ingestionLogs = { createQueryBuilder: () => chain({ getRawMany: [{ dtu: 'DTU-1', property: 'Tower A', community: 'Marina' }, { dtu: 'DTU-2', property: null, community: null }] }) };
      build();
      expect(await service.expected(4, '2026-11-10')).toMatchObject({ type: 'file_per_dtu', expected: 10, received: 8, missing: [{ dtu: 'DTU-1' }, { dtu: 'DTU-2' }], missingTruncated: false });
    });

    it('all_mapped_meters: lists the active mapped meters that did not report that day', async () => {
      source.expectation = { type: 'all_mapped_meters' };
      const calls: Array<[string, unknown[]]> = [];
      repos.subMeters = { createQueryBuilder: () => chain({ getRawMany: [1, 2, 3, 4, 5].map((id) => ({ id, meterCode: `SMT-${id}`, unit: `U${id}`, property: 'Tower A' })) }) };
      repos.readings = { createQueryBuilder: () => chain({ getRawMany: [{ id: 1 }, { id: 2 }] }, calls) };
      build();
      const out = await service.expected(4, '2026-11-10');
      expect(out).toMatchObject({ type: 'all_mapped_meters', expected: 5, received: 2 });
      expect(out.missing).toEqual([{ meterCode: 'SMT-3', unit: 'U3', property: 'Tower A' }, { meterCode: 'SMT-4', unit: 'U4', property: 'Tower A' }, { meterCode: 'SMT-5', unit: 'U5', property: 'Tower A' }]);
      expect(calls.some(([m, a]) => m === 'andWhere' && a[0] === 'r.source_id = :sid')).toBe(true);
    });

    it('for the legacy source, readings stored before sources were registered (a file id, no source id) count as its own', async () => {
      source.isLegacy = true;
      source.expectation = { type: 'all_mapped_meters' };
      const calls: Array<[string, unknown[]]> = [];
      repos.subMeters = { createQueryBuilder: () => chain({ getRawMany: [] }) };
      repos.readings = { createQueryBuilder: () => chain({ getRawMany: [] }, calls) };
      build();
      await service.expected(4, '2026-11-10');
      expect(calls.some(([m, a]) => m === 'andWhere' && /source_file_id IS NOT NULL/.test(String(a[0])))).toBe(true);
    });

    it('caps the list of missing meters and says so', async () => {
      source.expectation = { type: 'all_mapped_meters' };
      repos.subMeters = { createQueryBuilder: () => chain({ getRawMany: Array.from({ length: 250 }, (_, i) => ({ id: i + 1, meterCode: `M${i}`, unit: 'u', property: 'p' })) }) };
      repos.readings = { createQueryBuilder: () => chain({ getRawMany: [] }) };
      build();
      const out = await service.expected(4, '2026-11-10');
      expect(out.missing).toHaveLength(200);
      expect(out.missingTruncated).toBe(true);
    });
  });

  it('the health overview adds each source\'s last run, last-24-hours counts and open conflicts', async () => {
    sourceService.list.mockResolvedValue([{ id: 4, code: 'rest-1' }, { id: 5, code: 'hook-1' }]);
    repos.payloads = { createQueryBuilder: () => chain({ getRawMany: [{ sourceId: 4, batches: '3', failed: '1', inserted: '90' }] }) };
    repos.conflicts = { createQueryBuilder: () => chain({ getRawMany: [{ sourceId: 5, n: '2' }] }) };
    repos.runs = { createQueryBuilder: () => chain({ getMany: [{ id: 7, status: 'succeeded', startedAt: new Date(1), finishedAt: new Date(2), batchesReceived: 1, readingsInserted: 5, errorSummary: null, source: { id: 4 } }] }) };
    build();
    const rows = await service.overview();
    expect(rows[0]).toMatchObject({ id: 4, last24h: { batches: 3, failed: 1, readingsInserted: 90 }, openConflicts: 0, lastRun: { id: 7, status: 'succeeded' } });
    expect(rows[1]).toMatchObject({ id: 5, last24h: { batches: 0, failed: 0, readingsInserted: 0 }, openConflicts: 2, lastRun: null });
  });
});
