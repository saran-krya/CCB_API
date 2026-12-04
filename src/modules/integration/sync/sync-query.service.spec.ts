import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Actor } from '../../../common/security/actor';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncExecutionStatus } from '../entities/sync-execution.entity';
import { ConflictResolution, SyncRecordAction, SyncRecordResult } from '../entities/sync-record-result.entity';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto } from '../dto/sync-query.dto';
import { BUSINESS_ACCESS, PLATFORM_ACCESS } from '../integration-source-access';
import { INTEGRATION_ACCESS_MESSAGE } from '../integration.constants';
import { SyncQueryService } from './sync-query.service';

/**
 * Behavior coverage for SyncQueryService itself — NOT a permission spec. This service is not route-gated;
 * `SyncController` above it names INTEGRATION_SOURCE_SYNC / INTEGRATION_SOURCE_VIEW on every route (see
 * sync-controller-permission.spec.ts); the service only decides how a run's technical error text is shown
 * to the caller's access. All three constructor dependencies are plain jest.fn()-based mocks,
 * not the in-memory fake repos sync-orchestrator.service.spec.ts uses — this service's own logic (guard
 * clauses, which fields get written, which query builder gets which where-clause) is simple enough to assert
 * directly against mock calls.
 */
describe('SyncQueryService', () => {
  let executionsRepo: { createQueryBuilder: jest.Mock; findOne: jest.Mock };
  let recordResultsRepo: { findOne: jest.Mock; save: jest.Mock; createQueryBuilder: jest.Mock };
  let auditService: { record: jest.Mock };
  let hierarchyUpdate: jest.Mock;
  let service: SyncQueryService;

  const ACTOR: Actor = { kind: 'user', id: 7, roleNames: ['SUPER_ADMIN'] };

  /** A fully-populated SyncRecordResult fixture, in the `conflict` state resolveConflict() expects to find
   *  (non-empty conflictDetails, conflictResolution still `pending`) -- override just what a given test
   *  cares about. */
  const makeRecord = (overrides: Record<string, unknown> = {}): SyncRecordResult =>
    ({
      id: 1,
      execution: { id: 55 },
      entityType: MappedEntityType.UNIT,
      externalId: 'ext-1',
      ccbEntityId: 42,
      action: SyncRecordAction.CONFLICT,
      errorMessage: null,
      retryable: false,
      conflictDetails: [{ field: 'name', ccbValue: 'Y', externalValue: 'X', conflictingSourceId: 3 }],
      conflictResolution: ConflictResolution.PENDING,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    }) as unknown as SyncRecordResult;

  /** A chainable query-builder stub: where/andWhere/orderBy/skip/take all return itself, and
   *  getManyAndCount() -- the real paginate() util's own final call -- resolves to the [items, total] tuple
   *  paginate() destructures, so the whole call chain (createQueryBuilder().where().andWhere().orderBy() then
   *  paginate()'s own .skip().take().getManyAndCount()) completes without error. */
  const makeQueryBuilderStub = (getManyAndCountResult: [unknown[], number] = [[], 0]) => {
    const qb = {
      where: jest.fn(),
      andWhere: jest.fn(),
      orderBy: jest.fn(),
      skip: jest.fn(),
      take: jest.fn(),
      getManyAndCount: jest.fn().mockResolvedValue(getManyAndCountResult),
    };
    qb.where.mockReturnValue(qb);
    qb.andWhere.mockReturnValue(qb);
    qb.orderBy.mockReturnValue(qb);
    qb.skip.mockReturnValue(qb);
    qb.take.mockReturnValue(qb);
    return qb;
  };

  beforeEach(() => {
    executionsRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn() };
    // listExecutions / getExecution also ask the results table, in one grouped query, what each run did beyond created / updated / skipped (adopted, archived, reactivated, held): empty unless a test says otherwise.
    const noLifecycleCounts = () => {
      const chain: any = {};
      for (const method of ['select', 'addSelect', 'where', 'andWhere', 'groupBy', 'addGroupBy']) chain[method] = jest.fn(() => chain);
      chain.getRawMany = jest.fn().mockResolvedValue([]);
      return chain;
    };
    recordResultsRepo = { findOne: jest.fn(), save: jest.fn(), createQueryBuilder: jest.fn(() => noLifecycleCounts()) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };
    hierarchyUpdate = jest.fn().mockResolvedValue(undefined);
    // the mappings and retry-queue repositories only serve the master-data review / failed-record / entity-status reads, which have their own spec
    service = new SyncQueryService(executionsRepo as any, recordResultsRepo as any, {} as any, {} as any, auditService as any);
  });

  describe('resolveConflict()', () => {
    it('throws NotFoundException when the record result does not exist', async () => {
      recordResultsRepo.findOne.mockResolvedValue(null);

      await expect(service.resolveConflict(1, ConflictResolution.KEPT_CCB, hierarchyUpdate, ACTOR)).rejects.toThrow(NotFoundException);
      expect(hierarchyUpdate).not.toHaveBeenCalled();
      expect(recordResultsRepo.save).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the record has no conflictDetails at all (null)', async () => {
      recordResultsRepo.findOne.mockResolvedValue(makeRecord({ conflictDetails: null }));

      await expect(service.resolveConflict(1, ConflictResolution.KEPT_CCB, hierarchyUpdate, ACTOR)).rejects.toThrow(BadRequestException);
      expect(recordResultsRepo.save).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when conflictDetails is an empty array', async () => {
      recordResultsRepo.findOne.mockResolvedValue(makeRecord({ conflictDetails: [] }));

      await expect(service.resolveConflict(1, ConflictResolution.KEPT_CCB, hierarchyUpdate, ACTOR)).rejects.toThrow(BadRequestException);
      expect(recordResultsRepo.save).not.toHaveBeenCalled();
    });

    it('throws BadRequestException when the conflict was already resolved (conflictResolution is not pending)', async () => {
      recordResultsRepo.findOne.mockResolvedValue(makeRecord({ conflictResolution: ConflictResolution.KEPT_CCB }));

      await expect(service.resolveConflict(1, ConflictResolution.APPLIED_EXTERNAL, hierarchyUpdate, ACTOR)).rejects.toThrow(BadRequestException);
      expect(hierarchyUpdate).not.toHaveBeenCalled();
      expect(recordResultsRepo.save).not.toHaveBeenCalled();
    });

    it('kept_ccb: never invokes the hierarchy callback, saves conflictResolution=kept_ccb, and writes exactly one audit entry', async () => {
      recordResultsRepo.findOne.mockResolvedValue(makeRecord());
      recordResultsRepo.save.mockImplementation(async (entity: SyncRecordResult) => entity);

      const result = await service.resolveConflict(1, ConflictResolution.KEPT_CCB, hierarchyUpdate, ACTOR);

      expect(hierarchyUpdate).not.toHaveBeenCalled();
      expect(recordResultsRepo.save).toHaveBeenCalledTimes(1);
      expect(recordResultsRepo.save).toHaveBeenCalledWith(expect.objectContaining({ conflictResolution: ConflictResolution.KEPT_CCB }));
      expect(result.conflictResolution).toBe(ConflictResolution.KEPT_CCB);
      expect(auditService.record).toHaveBeenCalledTimes(1);
    });

    it('applied_external: invokes the hierarchy callback exactly once with (ccbEntityId, fields, actor) built from conflictDetails, then saves conflictResolution=applied_external', async () => {
      recordResultsRepo.findOne.mockResolvedValue(
        makeRecord({
          ccbEntityId: 99,
          conflictDetails: [{ field: 'name', ccbValue: 'Y', externalValue: 'X', conflictingSourceId: 3 }],
        }),
      );
      recordResultsRepo.save.mockImplementation(async (entity: SyncRecordResult) => entity);

      const result = await service.resolveConflict(1, ConflictResolution.APPLIED_EXTERNAL, hierarchyUpdate, ACTOR);

      expect(hierarchyUpdate).toHaveBeenCalledTimes(1);
      expect(hierarchyUpdate).toHaveBeenCalledWith(99, { name: 'X' }, ACTOR);
      expect(recordResultsRepo.save).toHaveBeenCalledWith(expect.objectContaining({ conflictResolution: ConflictResolution.APPLIED_EXTERNAL }));
      expect(result.conflictResolution).toBe(ConflictResolution.APPLIED_EXTERNAL);
      expect(auditService.record).toHaveBeenCalledTimes(1);
    });

    it('applied_external: builds one fields key per conflictDetails entry when more than one field conflicts', async () => {
      recordResultsRepo.findOne.mockResolvedValue(
        makeRecord({
          ccbEntityId: 99,
          conflictDetails: [
            { field: 'name', ccbValue: 'OldName', externalValue: 'NewName', conflictingSourceId: 3 },
            { field: 'status', ccbValue: 'ACTIVE', externalValue: 'INACTIVE', conflictingSourceId: 4 },
          ],
        }),
      );
      recordResultsRepo.save.mockImplementation(async (entity: SyncRecordResult) => entity);

      await service.resolveConflict(1, ConflictResolution.APPLIED_EXTERNAL, hierarchyUpdate, ACTOR);

      expect(hierarchyUpdate).toHaveBeenCalledWith(99, { name: 'NewName', status: 'INACTIVE' }, ACTOR);
    });

    it('applied_external: throws BadRequestException rather than silently no-opping when the record has no matched ccbEntityId', async () => {
      // A conflict row should never exist without a matched CCB entity in practice, but if it somehow does,
      // the old behavior silently skipped the hierarchy write while STILL recording conflictResolution as
      // "applied_external" and auditing a success -- a false-success report. This is the real regression
      // test for that fix: the callback must never run, nothing gets saved, and no audit entry is written.
      recordResultsRepo.findOne.mockResolvedValue(makeRecord({ ccbEntityId: null }));

      await expect(service.resolveConflict(1, ConflictResolution.APPLIED_EXTERNAL, hierarchyUpdate, ACTOR)).rejects.toThrow(BadRequestException);

      expect(hierarchyUpdate).not.toHaveBeenCalled();
      expect(recordResultsRepo.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });
  });

  describe('getRecordResultEntityType()', () => {
    it("returns the found record's entityType", async () => {
      recordResultsRepo.findOne.mockResolvedValue(makeRecord({ entityType: MappedEntityType.PROPERTY }));

      await expect(service.getRecordResultEntityType(1)).resolves.toBe(MappedEntityType.PROPERTY);
    });

    it('throws NotFoundException when no record result exists', async () => {
      recordResultsRepo.findOne.mockResolvedValue(null);

      await expect(service.getRecordResultEntityType(999)).rejects.toThrow(NotFoundException);
    });
  });

  describe('listExecutions()', () => {
    it("scopes its own query builder's where-clause to the given sourceId", async () => {
      const qb = makeQueryBuilderStub();
      executionsRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.listExecutions(7, { page: 1, limit: 20 } as ListSyncExecutionsQueryDto);

      expect(executionsRepo.createQueryBuilder).toHaveBeenCalledWith('e');
      expect(qb.where).toHaveBeenCalledWith('e.source = :sourceId', { sourceId: 7 });
      expect(result).toEqual({ items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 0 } });
    });

    it('orders by the allow-listed sortBy column when one is given', async () => {
      const qb = makeQueryBuilderStub();
      executionsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.listExecutions(7, { page: 1, limit: 20, sortBy: 'recordsFailed', sortOrder: 'ASC' } as ListSyncExecutionsQueryDto);

      expect(qb.orderBy).toHaveBeenCalledWith('e.recordsFailed', 'ASC');
    });

    it('falls back to the default sortBy column ("startedAt") for a sortBy value that is not on the allow-list — the SQL-injection guard', async () => {
      // `sortBy` is client-supplied and only `@IsString()`-validated -- a value like this interpolated
      // directly into `ORDER BY` would be a genuine injection primitive. This is the real regression test
      // for the allow-list fix: a value that isn't one of the known-safe column names must never reach the
      // query builder at all, regardless of what it contains.
      const qb = makeQueryBuilderStub();
      executionsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.listExecutions(7, { page: 1, limit: 20, sortBy: '(SELECT 1); DROP TABLE sync_executions; --' } as ListSyncExecutionsQueryDto);

      expect(qb.orderBy).toHaveBeenCalledWith('e.startedAt', 'DESC');
    });
  });

  describe('a run\'s technical error text (docs/INTEGRATION_RESPONSIBILITIES.md)', () => {
    const TECHNICAL = 'connect ECONNREFUSED 10.0.0.5:443 (feed.internal)';
    const failedRun = (overrides: Record<string, unknown> = {}) => ({
      id: 9,
      triggerType: 'manual',
      syncType: 'full',
      entityTypes: ['communities'],
      status: SyncExecutionStatus.FAILED,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      finishedAt: new Date('2026-01-01T00:00:05.000Z'),
      recordsFetched: 0,
      recordsCreated: 0,
      recordsUpdated: 0,
      recordsSkipped: 0,
      recordsFailed: 0,
      errorSummary: TECHNICAL,
      triggeredBy: 7,
      ...overrides,
    });
    const listOne = async (run: unknown, ...access: [] | [typeof BUSINESS_ACCESS]) => {
      executionsRepo.createQueryBuilder.mockReturnValue(makeQueryBuilderStub([[run], 1]));
      return (await service.listExecutions(7, { page: 1, limit: 20 } as ListSyncExecutionsQueryDto, ...access)).items[0];
    };

    it('the business reads a neutral sentence, never the host, port or account the text names', async () => {
      const item = await listOne(failedRun(), BUSINESS_ACCESS);

      expect(item.errorSummary).toBe(INTEGRATION_ACCESS_MESSAGE.ERROR_DETAIL_HIDDEN);
      expect(JSON.stringify(item)).not.toContain('10.0.0.5');
    });

    it('the platform administrator reads the technical text', async () => {
      expect((await listOne(failedRun(), PLATFORM_ACCESS)).errorSummary).toBe(TECHNICAL);
    });

    it('a caller that passes no access gets the restrictive view: forgetting it hides the text, it does not leak it', async () => {
      expect((await listOne(failedRun())).errorSummary).toBe(INTEGRATION_ACCESS_MESSAGE.ERROR_DETAIL_HIDDEN);
    });

    it('a run with no error shows none to either side', async () => {
      expect((await listOne(failedRun({ errorSummary: null }), BUSINESS_ACCESS)).errorSummary).toBeNull();
      expect((await listOne(failedRun({ errorSummary: null }), PLATFORM_ACCESS)).errorSummary).toBeNull();
    });

    it('getExecution applies the same rule', async () => {
      executionsRepo.findOne.mockResolvedValue({ ...failedRun(), source: { id: 7 } });

      expect((await service.getExecution(9, BUSINESS_ACCESS)).errorSummary).toBe(INTEGRATION_ACCESS_MESSAGE.ERROR_DETAIL_HIDDEN);
      expect((await service.getExecution(9, PLATFORM_ACCESS)).errorSummary).toBe(TECHNICAL);
    });
  });

  describe('connectionHealth() — what the connection did on the latest run', () => {
    const latest = (overrides: Record<string, unknown>) => executionsRepo.findOne.mockResolvedValue({ id: 1, startedAt: new Date('2026-01-01T00:00:00.000Z'), errorSummary: null, ...overrides });

    it('"never" when the source has not run', async () => {
      executionsRepo.findOne.mockResolvedValue(null);

      expect(await service.connectionHealth(7)).toEqual({ state: 'never', lastAttemptAt: null, lastError: null });
    });

    it('reads only the latest run of that source', async () => {
      latest({ status: SyncExecutionStatus.SUCCEEDED });

      await service.connectionHealth(7);

      expect(executionsRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { source: { id: 7 } }, order: { startedAt: 'DESC' } }));
    });

    it('"ok" after a run that succeeded, and after one whose RECORDS failed (the source was reached — that is the business\'s to read)', async () => {
      latest({ status: SyncExecutionStatus.SUCCEEDED });
      expect((await service.connectionHealth(7)).state).toBe('ok');

      latest({ status: SyncExecutionStatus.PARTIALLY_FAILED });
      expect((await service.connectionHealth(7)).state).toBe('ok');

      latest({ status: SyncExecutionStatus.FAILED, errorSummary: null });
      expect((await service.connectionHealth(7)).state).toBe('ok');
    });

    it('"failing", with the technical text, when the run died before it read a record', async () => {
      latest({ status: SyncExecutionStatus.FAILED, errorSummary: 'The external system responded with HTTP 401 while fetching communities.' });

      expect(await service.connectionHealth(7)).toEqual({
        state: 'failing',
        lastAttemptAt: '2026-01-01T00:00:00.000Z',
        lastError: 'The external system responded with HTTP 401 while fetching communities.',
      });
    });

    it('"running" while a run is in progress', async () => {
      latest({ status: SyncExecutionStatus.RUNNING });

      expect((await service.connectionHealth(7)).state).toBe('running');
    });
  });

  describe('listRecordResults()', () => {
    it("scopes its own query builder's where-clause to the given executionId, and andWhere's on action when one is given", async () => {
      const qb = makeQueryBuilderStub();
      recordResultsRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.listRecordResults(55, { page: 1, limit: 20, action: SyncRecordAction.FAILED } as ListSyncRecordResultsQueryDto);

      expect(recordResultsRepo.createQueryBuilder).toHaveBeenCalledWith('r');
      expect(qb.where).toHaveBeenCalledWith('r.execution = :executionId', { executionId: 55 });
      expect(qb.andWhere).toHaveBeenCalledWith('r.action = :action', { action: SyncRecordAction.FAILED });
      expect(result).toEqual({ items: [], pagination: { page: 1, limit: 20, total: 0, totalPages: 0 } });
    });

    it("andWhere's a harmless 1=1 (no-op filter) when no action filter is given", async () => {
      const qb = makeQueryBuilderStub();
      recordResultsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.listRecordResults(55, { page: 1, limit: 20 } as ListSyncRecordResultsQueryDto);

      expect(qb.andWhere).toHaveBeenCalledWith('1=1', { action: undefined });
    });

    it('orders by the allow-listed sortBy column when one is given', async () => {
      const qb = makeQueryBuilderStub();
      recordResultsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.listRecordResults(55, { page: 1, limit: 20, sortBy: 'entityType', sortOrder: 'ASC' } as ListSyncRecordResultsQueryDto);

      expect(qb.orderBy).toHaveBeenCalledWith('r.entityType', 'ASC');
    });

    it('falls back to the default sortBy column ("createdAt") for a sortBy value that is not on the allow-list — the SQL-injection guard', async () => {
      const qb = makeQueryBuilderStub();
      recordResultsRepo.createQueryBuilder.mockReturnValue(qb);

      await service.listRecordResults(55, { page: 1, limit: 20, sortBy: '(SELECT 1); DROP TABLE sync_record_results; --' } as ListSyncRecordResultsQueryDto);

      expect(qb.orderBy).toHaveBeenCalledWith('r.createdAt', 'DESC');
    });
  });
});
