import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Actor } from '../../../common/security/actor';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ConflictResolution, SyncRecordAction, SyncRecordResult } from '../entities/sync-record-result.entity';
import { ListSyncExecutionsQueryDto, ListSyncRecordResultsQueryDto } from '../dto/sync-query.dto';
import { SyncQueryService } from './sync-query.service';

/**
 * Behavior coverage for SyncQueryService itself — NOT a permission spec. This service is not route-gated;
 * `SyncController` above it carries the class-level `@Roles(...ADMINISTRATOR_ROLES)` (see
 * sync-controller-permission.spec.ts). All three constructor dependencies are plain jest.fn()-based mocks,
 * not the in-memory fake repos sync-orchestrator.service.spec.ts uses — this service's own logic (guard
 * clauses, which fields get written, which query builder gets which where-clause) is simple enough to assert
 * directly against mock calls.
 */
describe('SyncQueryService', () => {
  let executionsRepo: { createQueryBuilder: jest.Mock };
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
    executionsRepo = { createQueryBuilder: jest.fn() };
    recordResultsRepo = { findOne: jest.fn(), save: jest.fn(), createQueryBuilder: jest.fn() };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };
    hierarchyUpdate = jest.fn().mockResolvedValue(undefined);
    service = new SyncQueryService(executionsRepo as any, recordResultsRepo as any, auditService as any);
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
