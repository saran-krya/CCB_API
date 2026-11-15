import { MockAdapter } from './mock.adapter';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { FetchPageParams, FetchPageResult } from './provider-adapter.interface';

/** MockAdapter does real, synchronous, in-memory work only — no network, no Math.random, no wall-clock
 *  dependency beyond the (overridable) `mockBaseTimestampMs` default below. Nothing in this file mocks
 *  anything; every assertion exercises the adapter's actual dataset-generation/pagination/filtering logic. */
describe('MockAdapter (Phase 2 — Integration Synchronization Engine, controlled mock adapter)', () => {
  let adapter: MockAdapter;
  const DEFAULT_BASE_MS = 1700000000000; // MockAdapter's own default mockBaseTimestampMs

  beforeEach(() => {
    adapter = new MockAdapter();
  });

  describe('fetchPage — dataset size', () => {
    it('returns exactly mockRecordCount records (default 10) for "communities" on a full fetch (no updatedSince)', async () => {
      const result = await adapter.fetchPage({ authConfig: {}, entityType: MappedEntityType.COMMUNITY, pageSize: 100 });
      expect(result.records).toHaveLength(10);
      expect(result.hasMore).toBe(false);
      expect(result.nextCursor).toBeNull();
      expect(result.records.map((r) => r.externalId)).toEqual(Array.from({ length: 10 }, (_, i) => `communities-${i}`));
    });

    it('respects a custom authConfig.mockRecordCount', async () => {
      const result = await adapter.fetchPage({ authConfig: { mockRecordCount: 4 }, entityType: MappedEntityType.COMMUNITY, pageSize: 100 });
      expect(result.records).toHaveLength(4);
    });
  });

  describe('fetchPage — determinism', () => {
    it('returns byte-identical data when called twice with identical params', async () => {
      const params: FetchPageParams = { authConfig: { mockRecordCount: 6 }, entityType: MappedEntityType.PROPERTY, pageSize: 100 };
      const first = await adapter.fetchPage(params);
      const second = await adapter.fetchPage(params);
      expect(second).toEqual(first);
    });

    it('is deterministic across separate adapter instances too (no Math.random, no wall-clock dependency)', async () => {
      const params: FetchPageParams = { authConfig: { mockRecordCount: 5 }, entityType: MappedEntityType.UNIT, pageSize: 100 };
      const a = await new MockAdapter().fetchPage(params);
      const b = await new MockAdapter().fetchPage(params);
      expect(b).toEqual(a);
    });
  });

  describe('fetchPage — pagination', () => {
    it('a page smaller than the full dataset reports hasMore:true and a non-null nextCursor', async () => {
      const result = await adapter.fetchPage({ authConfig: { mockRecordCount: 10 }, entityType: MappedEntityType.COMMUNITY, pageSize: 3 });
      expect(result.records.map((r) => r.externalId)).toEqual(['communities-0', 'communities-1', 'communities-2']);
      expect(result.hasMore).toBe(true);
      expect(result.nextCursor).toBe('3');
    });

    it('passing the previous nextCursor back continues immediately after the previous page, with no gap or overlap', async () => {
      const authConfig = { mockRecordCount: 10 };
      const entityType = MappedEntityType.COMMUNITY;
      const first = await adapter.fetchPage({ authConfig, entityType, pageSize: 3 });
      const second = await adapter.fetchPage({ authConfig, entityType, pageSize: 3, cursor: first.nextCursor });
      expect(second.records.map((r) => r.externalId)).toEqual(['communities-3', 'communities-4', 'communities-5']);
      expect(second.hasMore).toBe(true);
      expect(second.nextCursor).toBe('6');
    });

    it('the final page reports hasMore:false and nextCursor:null exactly once every record has been returned', async () => {
      const result = await adapter.fetchPage({
        authConfig: { mockRecordCount: 10 },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 3,
        cursor: '9',
      });
      expect(result.records.map((r) => r.externalId)).toEqual(['communities-9']);
      expect(result.hasMore).toBe(false);
      expect(result.nextCursor).toBeNull();
    });

    it('walking the cursor end-to-end visits every record exactly once, in order, with no gaps, however many pages it takes', async () => {
      const authConfig = { mockRecordCount: 10 };
      const entityType = MappedEntityType.COMMUNITY;
      const pageSize = 3;

      const seenIds: string[] = [];
      let cursor: string | null | undefined;
      let hasMore = true;
      let pageCount = 0;

      while (hasMore) {
        const result: FetchPageResult = await adapter.fetchPage({ authConfig, entityType, pageSize, cursor });
        expect(result.records.length).toBeGreaterThan(0);
        expect(result.records.length).toBeLessThanOrEqual(pageSize);
        seenIds.push(...result.records.map((r) => r.externalId));
        hasMore = result.hasMore;
        cursor = result.nextCursor;
        pageCount += 1;
        if (pageCount > 20) throw new Error('pagination did not terminate within 20 pages — likely an infinite loop');
      }

      expect(seenIds).toEqual(Array.from({ length: 10 }, (_, i) => `communities-${i}`));
      expect(pageCount).toBe(4); // 3 + 3 + 3 + 1
      expect(cursor).toBeNull();
    });
  });

  describe('fetchPage — updatedSince filtering', () => {
    it('returns only records whose externalUpdatedAt is at or after the cutoff (boundary inclusive)', async () => {
      const updatedSince = new Date(DEFAULT_BASE_MS + 3000); // exactly record index 3's timestamp
      const result = await adapter.fetchPage({
        authConfig: { mockRecordCount: 10 },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 100,
        updatedSince,
      });
      expect(result.records.map((r) => r.externalId)).toEqual([
        'communities-3',
        'communities-4',
        'communities-5',
        'communities-6',
        'communities-7',
        'communities-8',
        'communities-9',
      ]);
    });

    it('excludes a record whose timestamp is 1ms before the cutoff', async () => {
      const updatedSince = new Date(DEFAULT_BASE_MS + 3000 + 1); // 1ms after record index 3's timestamp
      const result = await adapter.fetchPage({
        authConfig: { mockRecordCount: 10 },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 100,
        updatedSince,
      });
      expect(result.records).toHaveLength(6);
      expect(result.records[0].externalId).toBe('communities-4');
    });

    it('with no updatedSince, every record is returned (a full sync)', async () => {
      const result = await adapter.fetchPage({ authConfig: { mockRecordCount: 10 }, entityType: MappedEntityType.COMMUNITY, pageSize: 100 });
      expect(result.records).toHaveLength(10);
    });
  });

  describe('fetchPage — parent hierarchy', () => {
    it('"communities" records have no parentExternalId (root of the hierarchy)', async () => {
      const result = await adapter.fetchPage({ authConfig: { mockRecordCount: 3 }, entityType: MappedEntityType.COMMUNITY, pageSize: 100 });
      expect(result.records.every((r) => r.parentExternalId === undefined)).toBe(true);
    });

    const parentCases: [MappedEntityType, string][] = [
      [MappedEntityType.DEVELOPMENT, 'communities'],
      [MappedEntityType.PHASE, 'developments'],
      [MappedEntityType.PROPERTY, 'phases'],
      [MappedEntityType.UNIT, 'properties'],
    ];

    it.each(parentCases)('every "%s" record points parentExternalId at index 0 of its parent type (%s-0)', async (entityType, parentPrefix) => {
      const result = await adapter.fetchPage({ authConfig: { mockRecordCount: 3 }, entityType, pageSize: 100 });
      expect(result.records.every((r) => r.parentExternalId === `${parentPrefix}-0`)).toBe(true);
    });
  });

  describe('fetchPage — authConfig.mockInvalidExternalIds', () => {
    it('gives exactly the listed external id an empty fields object, leaving every other record unaffected', async () => {
      const result = await adapter.fetchPage({
        authConfig: { mockRecordCount: 5, mockInvalidExternalIds: ['communities-1'] },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 100,
      });
      const byId = new Map(result.records.map((r) => [r.externalId, r]));

      expect(byId.get('communities-1')?.fields).toEqual({});
      expect(byId.get('communities-0')?.fields).toEqual({
        name: 'Mock communities 0',
        code: 'MOCK-COM-0',
        description: 'Deterministic mock communities record #0',
      });
      for (const id of ['communities-0', 'communities-2', 'communities-3', 'communities-4']) {
        expect(byId.get(id)?.fields).not.toEqual({});
      }
    });
  });

  describe('fetchPage — authConfig.mockOrphanExternalIds', () => {
    it('gives exactly the listed external id a parentExternalId that does not exist anywhere in the dataset', async () => {
      const result = await adapter.fetchPage({
        authConfig: { mockRecordCount: 5, mockOrphanExternalIds: ['developments-2'] },
        entityType: MappedEntityType.DEVELOPMENT,
        pageSize: 100,
      });
      const byId = new Map(result.records.map((r) => [r.externalId, r]));

      expect(byId.get('developments-2')?.parentExternalId).toBe('communities-nonexistent');
      for (const id of ['developments-0', 'developments-1', 'developments-3', 'developments-4']) {
        expect(byId.get(id)?.parentExternalId).toBe('communities-0');
      }

      const communities = await adapter.fetchPage({ authConfig: { mockRecordCount: 5 }, entityType: MappedEntityType.COMMUNITY, pageSize: 100 });
      expect(communities.records.some((r) => r.externalId === 'communities-nonexistent')).toBe(false);
    });
  });

  describe('normalizeWebhookPayload', () => {
    it('normalizes a valid payload the same way one fetched record is normalized', () => {
      const result = adapter.normalizeWebhookPayload(MappedEntityType.UNIT, {
        id: 55,
        updatedAt: '2024-06-01T00:00:00.000Z',
        parentId: 'properties-2',
        fields: { unitNumber: 'U-55' },
      });
      expect(result).toEqual({
        externalId: '55',
        externalUpdatedAt: new Date('2024-06-01T00:00:00.000Z'),
        fields: { unitNumber: 'U-55' },
        parentExternalId: 'properties-2',
      });
    });

    it('leaves externalUpdatedAt and parentExternalId undefined when absent', () => {
      const result = adapter.normalizeWebhookPayload(MappedEntityType.COMMUNITY, { id: 'c-1', fields: {} });
      expect(result.externalUpdatedAt).toBeUndefined();
      expect(result.parentExternalId).toBeUndefined();
    });

    it('throws when the payload is missing a string/number "id"', () => {
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.COMMUNITY, { fields: {} })).toThrow(/missing a string\/number "id"/);
    });

    it('throws when the payload is missing a "fields" object', () => {
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.COMMUNITY, { id: 'c-1' })).toThrow(/missing a "fields" object/);
    });
  });
});
