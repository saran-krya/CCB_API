import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ListFailedRecordsQueryDto, ListReviewRecordsQueryDto } from '../dto/sync-query.dto';
import { SyncQueryService } from './sync-query.service';

/**
 * The master-data reads of SyncQueryService — the ones the source page's "Needs attention" tab, its per-entity status table and the Source card of a Community / Property / Unit page read: the retry queue,
 * the records that need a person, the status per entity type and the links of one record. The repositories are stubs; what is asserted is which rows are asked for and how they are worded.
 */
describe('SyncQueryService — master-data reads', () => {
  const NOW = new Date('2026-11-29T10:00:00.000Z');
  const EARLIER = new Date('2026-11-28T08:30:00.000Z');

  /** A chainable query-builder stub whose paginate() call (skip / take / getManyAndCount) resolves to the given rows. */
  const pagedBuilder = (rows: unknown[]) => {
    const qb: any = {};
    for (const method of ['where', 'andWhere', 'orderBy', 'addOrderBy', 'skip', 'take']) qb[method] = jest.fn(() => qb);
    qb.getManyAndCount = jest.fn().mockResolvedValue([rows, rows.length]);
    return qb;
  };
  /** A grouped (raw) query-builder stub. */
  const rawBuilder = (rows: unknown[]) => {
    const qb: any = {};
    for (const method of ['select', 'addSelect', 'where', 'andWhere', 'groupBy', 'addGroupBy']) qb[method] = jest.fn(() => qb);
    qb.getRawMany = jest.fn().mockResolvedValue(rows);
    return qb;
  };

  let mappings: { createQueryBuilder: jest.Mock; find: jest.Mock };
  let failedRecords: { createQueryBuilder: jest.Mock };
  let service: SyncQueryService;

  beforeEach(() => {
    mappings = { createQueryBuilder: jest.fn(), find: jest.fn() };
    failedRecords = { createQueryBuilder: jest.fn() };
    service = new SyncQueryService({} as never, {} as never, mappings as never, failedRecords as never, { record: jest.fn() } as never);
  });

  describe('listFailedRecords — the retry queue', () => {
    const row = (over: Record<string, unknown> = {}) => ({
      id: 5,
      entityType: MappedEntityType.UNIT,
      externalId: 'u-17',
      externalUpdatedAt: NOW,
      errorMessage: 'The parent property "p-9" is not in CCB yet.',
      retryable: true,
      attempts: 3,
      firstFailedAt: EARLIER,
      lastFailedAt: NOW,
      lastExecutionId: 41,
      ...over,
    });

    it('asks for one source’s queue, sorts it by the last failure unless told otherwise, and words each row', async () => {
      const qb = pagedBuilder([row()]);
      failedRecords.createQueryBuilder.mockReturnValue(qb);

      const page = await service.listFailedRecords(7, { page: 1, limit: 20 } as ListFailedRecordsQueryDto);

      expect(qb.where).toHaveBeenCalledWith('f.source = :sourceId', { sourceId: 7 });
      expect(qb.orderBy).toHaveBeenCalledWith('f.lastFailedAt', 'DESC');
      expect(page.items).toEqual([
        {
          id: 5,
          sourceId: 7,
          entityType: 'units',
          externalId: 'u-17',
          externalUpdatedAt: NOW.toISOString(),
          errorMessage: 'The parent property "p-9" is not in CCB yet.',
          retryable: true,
          attempts: 3,
          firstFailedAt: EARLIER.toISOString(),
          lastFailedAt: NOW.toISOString(),
          lastExecutionId: 41,
        },
      ]);
    });

    it('filters by entity type and by whether a retry can help, and keeps a record with no source time as null', async () => {
      const qb = pagedBuilder([row({ externalUpdatedAt: null, lastExecutionId: undefined })]);
      failedRecords.createQueryBuilder.mockReturnValue(qb);

      const page = await service.listFailedRecords(7, { page: 1, limit: 20, entityType: MappedEntityType.UNIT, retryable: false } as ListFailedRecordsQueryDto);

      expect(qb.andWhere).toHaveBeenCalledWith('f.entityType = :entityType', { entityType: 'units' });
      expect(qb.andWhere).toHaveBeenCalledWith('f.retryable = :retryable', { retryable: 0 });
      expect(page.items[0]).toMatchObject({ externalUpdatedAt: null, lastExecutionId: null });
    });

    it('sorts only by the allow-listed columns — anything else falls back to the last failure', async () => {
      const qb = pagedBuilder([]);
      failedRecords.createQueryBuilder.mockReturnValue(qb);

      await service.listFailedRecords(7, { page: 1, limit: 20, sortBy: 'attempts', sortOrder: 'ASC' } as ListFailedRecordsQueryDto);
      expect(qb.orderBy).toHaveBeenCalledWith('f.attempts', 'ASC');

      const hostile = pagedBuilder([]);
      failedRecords.createQueryBuilder.mockReturnValue(hostile);
      await service.listFailedRecords(7, { page: 1, limit: 20, sortBy: '1; DROP TABLE sync_failed_records' } as ListFailedRecordsQueryDto);
      expect(hostile.orderBy).toHaveBeenCalledWith('f.lastFailedAt', 'DESC');
    });
  });

  describe('listReviewRecords — the records that need a person', () => {
    it('lists only the mappings flagged for review, of one source, newest sync first', async () => {
      const qb = pagedBuilder([
        { id: 9, entityType: MappedEntityType.UNIT, entityId: 31, externalId: 'u-1', sourceStatus: 'missing', missingSince: EARLIER, reviewReason: 'Still has an active customer.', lastSeenAt: EARLIER, lastSyncedAt: NOW },
      ]);
      mappings.createQueryBuilder.mockReturnValue(qb);

      const page = await service.listReviewRecords(7, { page: 1, limit: 20 } as ListReviewRecordsQueryDto);

      expect(qb.where).toHaveBeenCalledWith('m.source = :sourceId', { sourceId: 7 });
      expect(qb.andWhere).toHaveBeenCalledWith('m.reviewReason IS NOT NULL');
      expect(qb.orderBy).toHaveBeenCalledWith('m.lastSyncedAt', 'DESC');
      expect(page.items).toEqual([
        {
          mappingId: 9,
          entityType: 'units',
          entityId: 31,
          externalId: 'u-1',
          sourceStatus: 'missing',
          missingSince: EARLIER.toISOString(),
          reviewReason: 'Still has an active customer.',
          lastSeenAt: EARLIER.toISOString(),
          lastSyncedAt: NOW.toISOString(),
        },
      ]);
    });

    it('leaves a time that is not set as null, and filters by entity type when asked', async () => {
      const qb = pagedBuilder([{ id: 2, entityType: MappedEntityType.PROPERTY, entityId: 4, externalId: 'p-2', sourceStatus: 'present', missingSince: null, reviewReason: 'Parent changed at the source: the unit is in use.', lastSeenAt: null, lastSyncedAt: null }]);
      mappings.createQueryBuilder.mockReturnValue(qb);

      const page = await service.listReviewRecords(7, { page: 1, limit: 20, entityType: MappedEntityType.PROPERTY } as ListReviewRecordsQueryDto);

      expect(qb.andWhere).toHaveBeenCalledWith('m.entityType = :entityType', { entityType: 'properties' });
      expect(page.items[0]).toMatchObject({ missingSince: null, lastSeenAt: null, lastSyncedAt: null });
    });
  });

  describe('getEntityStatus — one row per entity type a run processes', () => {
    it('counts what the source has linked, what is gone at the source, what waits for review and what is queued — in the order a run processes them', async () => {
      mappings.createQueryBuilder.mockReturnValue(
        rawBuilder([
          { entityType: 'communities', linked: '3', gone: '0', review: '0', lastSeen: NOW, lastSynced: NOW },
          { entityType: 'units', linked: '120', gone: '4', review: '2', lastSeen: EARLIER.toISOString(), lastSynced: NOW.toISOString() },
        ]),
      );
      failedRecords.createQueryBuilder.mockReturnValue(rawBuilder([{ entityType: 'units', n: '5' }]));

      const status = await service.getEntityStatus(7);

      expect(status.map((row) => row.entityType)).toEqual(['communities', 'properties', 'units', 'master_meters', 'sub_meters']);
      expect(status[0]).toEqual({ entityType: 'communities', linked: 3, goneAtSource: 0, needsReview: 0, failed: 0, lastSeenAt: NOW.toISOString(), lastSyncedAt: NOW.toISOString() });
      expect(status[1]).toEqual({ entityType: 'properties', linked: 0, goneAtSource: 0, needsReview: 0, failed: 0, lastSeenAt: null, lastSyncedAt: null });
      expect(status[2]).toEqual({ entityType: 'units', linked: 120, goneAtSource: 4, needsReview: 2, failed: 5, lastSeenAt: EARLIER.toISOString(), lastSyncedAt: NOW.toISOString() });
      // a type the source has nothing of is a row of zeros, never a made-up figure
      expect(status[3]).toEqual({ entityType: 'master_meters', linked: 0, goneAtSource: 0, needsReview: 0, failed: 0, lastSeenAt: null, lastSyncedAt: null });
    });

    it('REGRESSION — a source that supplies meters gets its meters counted (it was answered with three empty master-data rows, and its page said nothing had been synchronized)', async () => {
      // what the real run left for "Generic REST API METERS": 2 master meters and 5 sub meters mapped, nothing failed, nothing to review
      mappings.createQueryBuilder.mockReturnValue(
        rawBuilder([
          { entityType: 'master_meters', linked: '2', gone: '0', review: '0', lastSeen: NOW, lastSynced: NOW },
          { entityType: 'sub_meters', linked: '5', gone: '0', review: '0', lastSeen: NOW, lastSynced: EARLIER },
        ]),
      );
      failedRecords.createQueryBuilder.mockReturnValue(rawBuilder([]));

      const status = await service.getEntityStatus(16);

      const byType = Object.fromEntries(status.map((row) => [row.entityType, row]));
      expect(byType.master_meters).toEqual({ entityType: 'master_meters', linked: 2, goneAtSource: 0, needsReview: 0, failed: 0, lastSeenAt: NOW.toISOString(), lastSyncedAt: NOW.toISOString() });
      expect(byType.sub_meters).toEqual({ entityType: 'sub_meters', linked: 5, goneAtSource: 0, needsReview: 0, failed: 0, lastSeenAt: NOW.toISOString(), lastSyncedAt: EARLIER.toISOString() });
      expect(status.reduce((sum, row) => sum + row.linked, 0)).toBe(7);
    });

    it('counts a meter that left the source, one that waits for a person and one in the retry queue — each under its own meter type', async () => {
      mappings.createQueryBuilder.mockReturnValue(rawBuilder([{ entityType: 'sub_meters', linked: '9', gone: '2', review: '1', lastSeen: NOW, lastSynced: NOW }]));
      failedRecords.createQueryBuilder.mockReturnValue(rawBuilder([{ entityType: 'sub_meters', n: '3' }, { entityType: 'master_meters', n: '1' }]));

      const status = await service.getEntityStatus(16);

      expect(status.find((row) => row.entityType === 'sub_meters')).toMatchObject({ linked: 9, goneAtSource: 2, needsReview: 1, failed: 3 });
      expect(status.find((row) => row.entityType === 'master_meters')).toMatchObject({ linked: 0, failed: 1 });
    });

    it('reads one source’s mappings and one source’s retry queue — never another’s, and never the run history', async () => {
      const mappingQb = rawBuilder([]);
      const failedQb = rawBuilder([]);
      mappings.createQueryBuilder.mockReturnValue(mappingQb);
      failedRecords.createQueryBuilder.mockReturnValue(failedQb);

      await service.getEntityStatus(16);

      expect(mappingQb.where).toHaveBeenCalledWith('m.source = :sourceId', { sourceId: 16 });
      expect(failedQb.where).toHaveBeenCalledWith('f.source = :sourceId', { sourceId: 16 });
      // the figures come from the mappings (`COUNT(*)` of m), not from sync_executions: the service has no executions repository to read in this spec
      expect(mappingQb.addSelect).toHaveBeenCalledWith('COUNT(*)', 'linked');
    });
  });

  describe('listRecordLinks — where one record came from', () => {
    it('names every source that has the record, with the id the source uses for it and where it stands there', async () => {
      mappings.find.mockResolvedValue([
        { id: 11, source: { id: 4, name: 'Client CRM', code: 'CRM_1' }, externalId: 'a1b2', sourceStatus: 'present', reviewReason: null, lastSeenAt: NOW, lastSyncedAt: NOW },
        { id: 12, source: { id: 5, name: 'Old PMS', code: 'PMS_OLD' }, externalId: '77', sourceStatus: 'missing', reviewReason: 'Still has an active customer.', lastSeenAt: EARLIER, lastSyncedAt: undefined },
      ]);

      const links = await service.listRecordLinks(MappedEntityType.UNIT, 31);

      expect(mappings.find).toHaveBeenCalledWith({ where: { entityType: 'units', entityId: 31 }, relations: { source: true }, order: { lastSyncedAt: 'DESC' } });
      expect(links).toEqual([
        { mappingId: 11, sourceId: 4, sourceName: 'Client CRM', sourceCode: 'CRM_1', externalId: 'a1b2', sourceStatus: 'present', reviewReason: null, lastSeenAt: NOW.toISOString(), lastSyncedAt: NOW.toISOString() },
        { mappingId: 12, sourceId: 5, sourceName: 'Old PMS', sourceCode: 'PMS_OLD', externalId: '77', sourceStatus: 'missing', reviewReason: 'Still has an active customer.', lastSeenAt: EARLIER.toISOString(), lastSyncedAt: null },
      ]);
    });

    it('is an empty list for a record created inside CCB (it has no mapping), and never exposes the source’s connection', async () => {
      mappings.find.mockResolvedValue([]);
      expect(await service.listRecordLinks(MappedEntityType.COMMUNITY, 1)).toEqual([]);

      mappings.find.mockResolvedValue([{ id: 1, source: { id: 4, name: 'S', code: 'S', authConfigEncrypted: 'iv.tag.cipher', webhookSecretEncrypted: 'x' }, externalId: 'e', sourceStatus: 'present', reviewReason: null, lastSeenAt: null, lastSyncedAt: null }]);
      const [link] = await service.listRecordLinks(MappedEntityType.COMMUNITY, 1);
      expect(Object.keys(link).sort()).toEqual(['externalId', 'lastSeenAt', 'lastSyncedAt', 'mappingId', 'reviewReason', 'sourceCode', 'sourceId', 'sourceName', 'sourceStatus']);
      expect(JSON.stringify(link)).not.toMatch(/iv\.tag\.cipher|webhook|auth/i);
    });
  });
});
