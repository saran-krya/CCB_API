/**
 * Fake, in-memory test doubles for the synchronization engine's collaborators — not `jest.fn()` stubs returning canned values, but small real data stores, because the engine's correctness genuinely depends on
 * relational behaviour (matching a mapping by (source, externalId, entityType), finding every OTHER source mapped to the same CCB record for conflict detection, a lock that really refuses a second claim, a retry
 * queue that really remembers) that a naive per-call mock would make fragile and order-dependent. Shared by the orchestrator's specs; nothing here is used outside tests.
 */
import { BadRequestException } from '@nestjs/common';
import { SyncFailedRecordService } from '../sync-failed-record.service';
import { SyncLockService } from '../sync-lock.service';

export function fakeRepo<T extends { id?: number }>() {
  const rows: T[] = [];
  let nextId = 1;
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (value && typeof value === 'object' && !(value instanceof Date)) return matches(row[key] ?? {}, value);
      return row[key] === value;
    });
  return {
    _rows: rows,
    create: jest.fn((partial: Partial<T>) => ({ ...partial })),
    save: jest.fn(async (entity: Partial<T>) => {
      if (entity.id) {
        const idx = rows.findIndex((r) => r.id === entity.id);
        if (idx >= 0) { rows[idx] = { ...rows[idx], ...entity } as T; return rows[idx]; }
      }
      const withId = { ...entity, id: nextId++ } as T;
      rows.push(withId);
      return withId;
    }),
    findOne: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
    find: jest.fn(async ({ where }: any = {}) => rows.filter((r) => matches(r, where ?? {}))),
  };
}

/** Fake for the `sync_source_locks` repository — mirrors the real claim / takeover / heartbeat / release behaviour of `SyncLockService` closely enough that the lock is genuinely exercised by every test, not bypassed:
 *  `insert` throws the same `ER_DUP_ENTRY`-shaped error `isDuplicateKeyError` recognizes when a row for that `sourceId` already exists, and the takeover's `UPDATE ... WHERE source_id = ? AND locked_at = ?` is reproduced
 *  as an equality check against the row actually found, so a stale-lock race behaves here as it does for real. */
export function fakeSourceLocksRepo() {
  const rows: { sourceId: number; lockedAt: Date; heartbeatAt?: Date | null; executionId?: number | null; owner?: string | null }[] = [];
  return {
    _rows: rows,
    insert: jest.fn(async (row: { sourceId: number; lockedAt: Date; heartbeatAt?: Date | null; executionId?: number | null; owner?: string | null }) => {
      if (rows.some((r) => r.sourceId === row.sourceId)) throw { code: 'ER_DUP_ENTRY' };
      rows.push({ ...row });
    }),
    find: jest.fn(async () => [...rows]),
    findOne: jest.fn(async ({ where: { sourceId } }: any) => rows.find((r) => r.sourceId === sourceId) ?? null),
    update: jest.fn(async ({ sourceId }: { sourceId: number }, patch: Record<string, unknown>) => {
      const row = rows.find((r) => r.sourceId === sourceId);
      if (row) Object.assign(row, patch);
    }),
    delete: jest.fn(async ({ sourceId }: { sourceId: number }) => {
      const idx = rows.findIndex((r) => r.sourceId === sourceId);
      if (idx >= 0) rows.splice(idx, 1);
    }),
    createQueryBuilder: jest.fn(() => {
      let patch: Record<string, unknown> = {};
      const qb: any = {
        update: () => qb,
        set: (next: Record<string, unknown>) => { patch = next; return qb; },
        where: (_e: string, params: { sourceId: number; lockedAt: Date }) => {
          const row = rows.find((r) => r.sourceId === params.sourceId && r.lockedAt.getTime() === params.lockedAt.getTime());
          if (row) Object.assign(row, patch);
          return { execute: async () => ({ affected: row ? 1 : 0 }) };
        },
      };
      return qb;
    }),
  };
}

/** The executions repository, with the one query-builder shape the lock service uses to mark runs failed (`UPDATE ... SET status ... WHERE source_id AND status = running`). */
export function fakeExecutionsRepo(lockRows: Array<{ sourceId: number }> = []) {
  const base = fakeRepo<any>();
  return {
    ...base,
    createQueryBuilder: jest.fn(() => {
      let patch: Record<string, unknown> = {};
      const qb: any = {
        update: () => qb,
        set: (next: Record<string, unknown>) => { patch = next; return qb; },
        // `source_id = ? AND status = running` (a takeover) | `status = running AND NOT EXISTS (a lock of its source)` (the start-up sweep)
        where: (expr: string, params: { sourceId?: number }) => {
          const withoutLock = expr.includes('NOT EXISTS');
          let affected = 0;
          for (const row of base._rows) {
            if (row.status !== 'running') continue;
            if (params?.sourceId !== undefined && row.source?.id !== params.sourceId) continue;
            if (withoutLock && lockRows.some((lock) => lock.sourceId === row.source?.id)) continue;
            Object.assign(row, patch);
            affected++;
          }
          return { execute: async () => ({ affected }) };
        },
      };
      return qb;
    }),
  };
}

export function fakeMappingsRepo() {
  const base = fakeRepo<any>();
  return {
    ...base,
    createQueryBuilder: jest.fn(() => {
      const filters: ((r: any) => boolean)[] = [];
      let touch: Record<string, unknown> | null = null;
      const qb: any = {
        select: () => qb,
        update: () => qb,
        set: (patch: Record<string, unknown>) => { touch = patch; return qb; },
        // the high-water mark query: where(source) .andWhere(entityType) .getRawOne()   |   the "seen" touch: update().set().where(source, entityType, ids).execute()
        where: (_e: string, params: any) => {
          if (touch && Array.isArray(params?.ids)) {
            let affected = 0;
            for (const row of base._rows) {
              if (row.source.id === params.sourceId && row.entityType === params.entityType && params.ids.includes(row.externalId)) { Object.assign(row, touch); affected++; }
            }
            return { execute: async () => ({ affected }) };
          }
          filters.push((r) => r.source.id === params.sourceId);
          return qb;
        },
        andWhere: (_e: string, params: any) => { filters.push((r) => r.entityType === params.entityType); return qb; },
        getRawOne: async () => {
          const matched = base._rows.filter((r: any) => filters.every((f) => f(r)));
          const max = matched.reduce((acc: Date | null, r: any) => {
            const value = r.externalUpdatedAt as Date | null;
            return value && (!acc || value > acc) ? value : acc;
          }, null);
          return { max };
        },
      };
      return qb;
    }),
  };
}

/** A fake `HierarchyService` (create/update/findOneEntity) — seeded with however many existing rows a test needs, tracking every create/update call for assertions without going anywhere near TypeORM's own
 *  transaction API (which the real services use internally and which these tests are not exercising). */
export function fakeHierarchyService() {
  const rows: Record<number, any> = {};
  let nextId = 1;
  const createCalls: any[] = [];
  const updateCalls: any[] = [];
  return {
    rows,
    createCalls,
    updateCalls,
    seed: (row: Record<string, unknown>) => { const id = nextId++; rows[id] = { id, ...row }; return id; },
    create: jest.fn(async (dto: Record<string, unknown>) => {
      const id = nextId++;
      rows[id] = { id, ...dto };
      createCalls.push(dto);
      return rows[id];
    }),
    update: jest.fn(async (id: number, dto: Record<string, unknown>) => {
      rows[id] = { ...rows[id], ...dto };
      updateCalls.push({ id, dto });
      return rows[id];
    }),
    findOneEntity: jest.fn(async (id: number) => rows[id]),
  };
}

/**
 * A fake meter inventory handler (the contract of MeterSyncHandler): the hierarchy fake plus the duplicate probe (`candidatesFor` maps a serial number to the CCB meters it "matches"), `validate` (a value that
 * is not text is refused, as the real one does), `exists`, an `update` that answers `changed` and `changedFields` like the real one, and a `create` that runs the caller's `afterCreate` step against the
 * mappings repository given — and takes the meter back if that step fails, exactly as the real transaction rolls it back.
 */
export function fakeMeterHandler(mappings?: { create: (partial: any) => any; save: (entity: any) => Promise<any> }) {
  const base = fakeHierarchyService();
  const candidatesFor = new Map<string, any[]>();
  return {
    ...base,
    candidatesFor,
    validate: jest.fn(async (fields: Record<string, unknown>) => {
      for (const [key, value] of Object.entries(fields)) {
        if (typeof value === 'boolean' || (typeof value === 'object' && value !== null && key !== 'technicalDetails')) throw new BadRequestException(`${key} must be text.`);
      }
      return fields;
    }),
    exists: jest.fn(async (id: number) => base.rows[id] !== undefined),
    create: jest.fn(async (dto: Record<string, unknown>, _actorId?: number, _actor?: unknown, options?: { afterCreate?: (manager: unknown, row: { id: number }) => Promise<void> }) => {
      const row = await base.create(dto);
      if (options?.afterCreate) {
        try {
          await options.afterCreate({ getRepository: () => mappings }, row);
        } catch (error) {
          delete base.rows[row.id];
          base.createCalls.pop();
          throw error;
        }
      }
      return row;
    }),
    update: jest.fn(async (id: number, dto: Record<string, unknown>, _actorId?: number, _actor?: unknown) => {
      const before = base.rows[id] ?? {};
      const changedFields = Object.entries(dto).filter(([key, value]) => before[key] !== value).map(([key]) => key);
      base.rows[id] = { ...before, ...dto };
      base.updateCalls.push({ id, dto });
      return { id, changed: changedFields.length > 0, changedFields };
    }),
    findDuplicateCandidates: jest.fn(async (fields: Record<string, unknown>) => candidatesFor.get(String(fields.serialNumber)) ?? []),
  };
}

/** A fake meter review queue (the real one is MeterSyncReviewService over TypeORM): one row per (source, entity type, external id). */
export function fakeReviewService() {
  const rows: any[] = [];
  let nextId = 1;
  const find = (sourceId: number, entityType: string, externalId: string) => rows.find((r) => r.sourceId === sourceId && r.entityType === entityType && r.externalId === externalId);
  return {
    rows,
    findForRecord: jest.fn(async (sourceId: number, entityType: string, externalId: string) => find(sourceId, entityType, externalId) ?? null),
    hold: jest.fn(async (input: any) => {
      const existing = find(input.source.id, input.entityType, input.externalId);
      const row = existing ?? { id: nextId++, sourceId: input.source.id, entityType: input.entityType, externalId: input.externalId };
      Object.assign(row, { status: 'pending', payload: input.payload, context: input.context, candidates: input.candidates, parentEntityId: input.parentEntityId, executionId: input.executionId });
      if (!existing) rows.push(row);
      return row;
    }),
    markCreatedIfPending: jest.fn(async () => undefined),
  };
}

/**
 * The value-mapping resolver with nothing to resolve (the default): every list value passes through as it was sent, and a test that exercises mappings builds the real service over fake repositories instead
 * (external-value-mapping.service.spec.ts). `unmapped` makes the listed words fail the way a word with no mapping does.
 */
export function fakeValueMappings(unmapped: Array<{ field: string; externalValue: string }> = []) {
  return {
    resolve: jest.fn(async (_sourceId: number, _entityType: string, fields: Record<string, unknown>) => {
      const problems = unmapped
        .filter((word) => String(fields[word.field] ?? '').trim() === word.externalValue)
        .map((word) => ({ field: word.field, fieldLabel: word.field, externalValue: word.externalValue, reason: 'unmapped', message: `${word.field} "${word.externalValue}" has no mapping for this source.` }));
      return { fields, problems };
    }),
    recordIssues: jest.fn(async (..._args: any[]): Promise<void> => undefined),
  };
}

/** The retry queue as a real in-memory store (the service's own contract: one row per record, a growing attempt count, a floor an incremental fetch must reach back to). */
export function fakeFailedRecords() {
  const rows: any[] = [];
  const key = (sourceId: number, entityType: string, externalId: string) => `${sourceId}:${entityType}:${externalId}`;
  const service = {
    _rows: rows,
    recordFailure: jest.fn(async (input: any) => {
      const existing = rows.find((r) => key(r.sourceId, r.entityType, r.externalId) === key(input.sourceId, input.entityType, input.externalId));
      if (existing) {
        existing.attempts += 1;
        existing.errorMessage = input.message;
        existing.retryable = input.retryable;
        if (input.externalUpdatedAt && (!existing.externalUpdatedAt || input.externalUpdatedAt < existing.externalUpdatedAt)) existing.externalUpdatedAt = input.externalUpdatedAt;
        return;
      }
      rows.push({ id: rows.length + 1, attempts: 1, ...input, errorMessage: input.message });
    }),
    clear: jest.fn(async (sourceId: number, entityType: string, externalId: string) => {
      const idx = rows.findIndex((r) => key(r.sourceId, r.entityType, r.externalId) === key(sourceId, entityType, externalId));
      if (idx >= 0) rows.splice(idx, 1);
    }),
    retryFloor: jest.fn(async (sourceId: number, entityType: string) => {
      const queued = rows.filter((r) => r.sourceId === sourceId && r.entityType === entityType && r.retryable);
      if (queued.length === 0) return { since: null, fullFetchNeeded: false };
      const times = queued.map((r) => r.externalUpdatedAt as Date | null).filter((t): t is Date => t instanceof Date);
      const since = times.length ? new Date(Math.min(...times.map((t) => t.getTime()))) : null;
      return { since, fullFetchNeeded: queued.some((r) => !r.externalUpdatedAt) };
    }),
    list: jest.fn(async (sourceId: number) => rows.filter((r) => r.sourceId === sourceId)),
  };
  return service as typeof service & Pick<SyncFailedRecordService, never>;
}

/** The adoption step with nothing to adopt (the default): every record is created. A test that exercises adoption builds the real service over fake repositories instead. */
export function fakeAdoption(candidate: (entityType: string, fields: Record<string, unknown>) => { entityId: number; matchedBy: string } | null = () => null) {
  return {
    findCandidate: jest.fn(async (_sourceId: number, entityType: string, fields: Record<string, unknown>, ..._rest: any[]): Promise<any> => candidate(entityType, fields)),
    recordAdoption: jest.fn(async (..._args: any[]): Promise<any> => undefined),
  };
}

/** The lifecycle step doing nothing (the default): nothing is archived, nothing is reactivated, every parent change is allowed. Loosely typed on purpose: a test reads any argument of a call and answers with any outcome. */
export function fakeLifecycle() {
  return {
    markGone: jest.fn(async (..._args: any[]): Promise<any> => ({ action: 'archived', entityId: 1, message: 'archived' })),
    reactivate: jest.fn(async (..._args: any[]): Promise<any> => null),
    reconcileMissing: jest.fn(async (..._args: any[]): Promise<any> => ({ mapped: 0, missing: 0, outcomes: [], suppressed: null })),
    checkReparent: jest.fn(async (..._args: any[]): Promise<any> => ({ allowed: true })),
    flagForReview: jest.fn(async (..._args: any[]): Promise<any> => true),
    recordReparent: jest.fn(async (..._args: any[]): Promise<any> => undefined),
  };
}

/** The data source the orchestrator reads a record's CURRENT parent from; `parents` maps `table:id` to the parent id. */
export function fakeDataSource(parents: Record<string, number> = {}) {
  return {
    parents,
    query: jest.fn(async (sql: string, params: unknown[]) => {
      const table = /FROM `(\w+)`/.exec(sql)?.[1];
      const parent = table ? parents[`${table}:${params[0]}`] : undefined;
      return parent === undefined ? [] : [{ parent_id: parent }];
    }),
  };
}

/** The real lock service over the fake repositories. */
export function realLockService(locks: ReturnType<typeof fakeSourceLocksRepo>, executions: ReturnType<typeof fakeExecutionsRepo>): SyncLockService {
  return new SyncLockService(locks as never, executions as never);
}
