import { ConflictException } from '@nestjs/common';
import { MeterMappingService } from './meter-mapping.service';

type Row = { id: number; externalId: string; status: string; validFrom: string | null; validTo: string | null; subMeter: { id: number }; method?: string };

describe('MeterMappingService (identifier mappings are opened and closed, never overwritten or deleted)', () => {
  let rows: Row[];
  let queries: Array<{ sql: string; params?: unknown[] }>;
  let saves: Row[];
  let failNextSaveWithDuplicate: boolean;
  let service: MeterMappingService;
  const input = (over: Record<string, unknown> = {}) => ({ sourceId: 3, subMeterId: 1, externalId: 'E1', validFrom: '2025-01-01', method: 'auto', importId: 10, recordId: 20, userId: 7, ...over });

  beforeEach(() => {
    rows = [];
    queries = [];
    saves = [];
    failNextSaveWithDuplicate = false;
    let next = 1;
    const repo = {
      // the two lookups of `map`: by identifier, then by meter (open mappings of this source)
      find: jest.fn(async (options: { where: { externalId?: string; subMeter?: { id: number }; validTo?: unknown } }) => {
        if (options.where.externalId !== undefined) return rows.filter((r) => r.externalId === options.where.externalId);
        return rows.filter((r) => r.subMeter.id === options.where.subMeter?.id && r.status === 'verified' && r.validTo === null);
      }),
      create: jest.fn((v: Partial<Row>) => ({ ...v }) as Row),
      save: jest.fn(async (row: Row) => {
        if (failNextSaveWithDuplicate && !row.id) {
          failNextSaveWithDuplicate = false;
          throw Object.assign(new Error("Duplicate entry '3-E1-2025-01-01' for key 'UQ_mei_source_value_from'"), { code: 'ER_DUP_ENTRY' });
        }
        if (!row.id) {
          row.id = next++;
          rows.push(row);
        }
        saves.push({ ...row });
        return row;
      }),
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        queries.push({ sql, params });
        return { affectedRows: 2 };
      }),
    };
    const manager = { getRepository: () => repo, query: repo.query };
    service = new MeterMappingService(repo as never, { transaction: async (work: (m: unknown) => unknown) => work(manager) } as never);
  });

  it('creates a verified mapping that starts when CCB says the meter was installed, after locking the identifier', async () => {
    const result = await service.map(input());
    expect(result).toMatchObject({ created: true, closed: [] });
    expect(queries[0].sql).toMatch(/FOR UPDATE/);
    expect(saves[0]).toMatchObject({ externalId: 'E1', status: 'verified', method: 'auto', validFrom: '2025-01-01', validTo: null, importId: 10, recordId: 20, verifiedBy: 7 });
  });

  it('is idempotent: the same identifier to the same meter writes nothing', async () => {
    rows.push({ id: 5, externalId: 'E1', status: 'verified', validFrom: '2025-01-01', validTo: null, subMeter: { id: 1 } });
    const result = await service.map(input());
    expect(result).toMatchObject({ created: false });
    expect(result.mapping.id).toBe(5);
    expect(saves).toHaveLength(0);
  });

  it('never silently re-points an identifier: another meter needs an explicit decision, and then the old mapping is CLOSED, not changed or deleted', async () => {
    rows.push({ id: 5, externalId: 'E1', status: 'verified', validFrom: '2024-01-01', validTo: null, subMeter: { id: 9 } });
    await expect(service.map(input())).rejects.toBeInstanceOf(ConflictException);
    expect(saves).toHaveLength(0);

    const result = await service.map(input({ supersede: { closeOn: '2025-06-01' } }));
    expect(result.created).toBe(true);
    expect(result.closed.map((c) => c.id)).toEqual([5]);
    const old = rows.find((r) => r.id === 5) as Row;
    expect(old).toMatchObject({ status: 'verified', validTo: '2025-06-01', subMeter: { id: 9 }, validFrom: '2024-01-01' }); // only valid_to was set
    expect(rows).toHaveLength(2);
  });

  it('a meter takes one open identifier from a source: a second one is a conflict unless the first is deliberately replaced', async () => {
    rows.push({ id: 6, externalId: 'OLD', status: 'verified', validFrom: null, validTo: null, subMeter: { id: 1 } });
    await expect(service.map(input())).rejects.toThrow(/already mapped from this source as "OLD"/);
    const result = await service.map(input({ supersede: {} }));
    expect(result.closed.map((c) => c.externalId)).toEqual(['OLD']);
    expect(rows.find((r) => r.id === 6)?.validTo).not.toBeNull();
  });

  it('a revoked or closed mapping is history: it does not block a new mapping, and a clash on the start day moves the new one to today instead of overwriting', async () => {
    rows.push({ id: 7, externalId: 'E1', status: 'revoked', validFrom: '2025-01-01', validTo: '2025-02-01', subMeter: { id: 1 } });
    failNextSaveWithDuplicate = true;
    const result = await service.map(input({ validFrom: '2025-01-01' }));
    expect(result.created).toBe(true);
    expect(result.mapping.validFrom).not.toBe('2025-01-01');
    expect(rows.find((r) => r.id === 7)).toMatchObject({ status: 'revoked', validFrom: '2025-01-01' }); // untouched
  });

  it('closeEndedMappings sets valid_to from the assignment history only for meters with no open assignment, optionally for one source', async () => {
    expect(await service.closeEndedMappings(3)).toBe(2);
    expect(queries[0].sql).toMatch(/SET e\.valid_to = x\.last_end/);
    expect(queries[0].sql).toMatch(/HAVING SUM\(a\.effective_to IS NULL\) = 0/);
    expect(queries[0].sql).toMatch(/AND e\.source_id = \?/);
    expect(queries[0].params).toEqual(['verified', 3]);
    await service.closeEndedMappings();
    expect(queries[1].sql).not.toMatch(/e\.source_id/);
  });
});
