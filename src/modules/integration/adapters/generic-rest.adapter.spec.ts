import { GenericRestAdapter } from './generic-rest.adapter';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';

// GenericRestAdapter never touches encryption itself (its authConfig arrives already decrypted — see
// FetchPageParams' own doc comment), so unlike IntegrationSourceService/SyncOrchestratorService specs this
// file needs no ENCRYPTION_KEY setup at all. It DOES reuse connection-test.util's `safeFetch`/`buildAuthHeaders`
// (the same SSRF guard and auth-header builder the "Test connection" button uses) — those are already
// exhaustively tested in connection-test.util.spec.ts, so they're mocked out here exactly the way that file
// mocks `node:dns/promises`: `jest.mock(...)` followed by a `require(...)` of the now-mocked module. This file's
// own job is GenericRestAdapter's OWN request-building/response-parsing/validation logic layered on top.
jest.mock('../../../common/utils/connection-test.util', () => ({
  safeFetch: jest.fn(),
  buildAuthHeaders: jest.fn(),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { safeFetch, buildAuthHeaders } = require('../../../common/utils/connection-test.util') as {
  safeFetch: jest.Mock;
  buildAuthHeaders: jest.Mock;
};

/** A minimal fake `Response` — GenericRestAdapter only ever reads `.ok`/`.status` and awaits `.json()`. */
function fakeResponse(overrides: { ok?: boolean; status?: number; json?: () => Promise<unknown> } = {}): Response {
  return {
    ok: overrides.ok ?? true,
    status: overrides.status ?? 200,
    json: overrides.json ?? (async () => ({ records: [], nextCursor: null, hasMore: false })),
  } as unknown as Response;
}

describe('GenericRestAdapter (Phase 2 — Integration Synchronization Engine)', () => {
  let adapter: GenericRestAdapter;

  beforeEach(() => {
    adapter = new GenericRestAdapter();
    safeFetch.mockReset();
    buildAuthHeaders.mockReset();
    buildAuthHeaders.mockReturnValue({});
  });

  describe('fetchPage — base URL validation', () => {
    it('throws a clear error when authConfig.baseUrl is missing', async () => {
      await expect(adapter.fetchPage({ authConfig: {}, entityType: MappedEntityType.COMMUNITY, pageSize: 10 })).rejects.toThrow(
        /no base URL configured/i,
      );
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('throws when authConfig.baseUrl is an empty string', async () => {
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: '' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/no base URL configured/i);
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('throws when authConfig.baseUrl is present but not a string', async () => {
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 12345 }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/no base URL configured/i);
      expect(safeFetch).not.toHaveBeenCalled();
    });

    it('rejects (rather than silently misfetching) when baseUrl cannot be parsed as a URL at all', async () => {
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'not a url' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow();
      expect(safeFetch).not.toHaveBeenCalled();
    });
  });

  describe('fetchPage — request building', () => {
    it('builds the request URL with entityType/pageSize/cursor/updatedSince as query params, and forwards buildAuthHeaders() into safeFetch', async () => {
      buildAuthHeaders.mockReturnValue({ 'X-Test': 'yes' });
      safeFetch.mockResolvedValue(fakeResponse());
      const updatedSince = new Date('2024-01-15T10:00:00.000Z');
      const authConfig = { baseUrl: 'https://api.example.com/sync', authType: 'bearer', bearerToken: 'tok' };

      await adapter.fetchPage({ authConfig, entityType: MappedEntityType.UNIT, pageSize: 25, cursor: 'abc123', updatedSince });

      expect(buildAuthHeaders).toHaveBeenCalledWith(authConfig);
      expect(safeFetch).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = safeFetch.mock.calls[0];
      const url = new URL(calledUrl as string);
      expect(`${url.origin}${url.pathname}`).toBe('https://api.example.com/sync');
      expect(url.searchParams.get('entityType')).toBe('units');
      expect(url.searchParams.get('pageSize')).toBe('25');
      expect(url.searchParams.get('cursor')).toBe('abc123');
      expect(url.searchParams.get('updatedSince')).toBe('2024-01-15T10:00:00.000Z');
      // a sync page is given its own time limit (20 s: longer than the connection test's few seconds)
      expect(calledInit).toEqual({ headers: { 'X-Test': 'yes' }, timeoutMs: 20_000 });
    });

    it('omits the cursor and updatedSince query params entirely when not provided', async () => {
      safeFetch.mockResolvedValue(fakeResponse());
      await adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/sync' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 });
      const [calledUrl] = safeFetch.mock.calls[0];
      const url = new URL(calledUrl as string);
      expect(url.searchParams.has('cursor')).toBe(false);
      expect(url.searchParams.has('updatedSince')).toBe(false);
      expect(url.searchParams.get('entityType')).toBe('communities');
      expect(url.searchParams.get('pageSize')).toBe('10');
    });

    it('also omits cursor when cursor is an empty string (falsy)', async () => {
      safeFetch.mockResolvedValue(fakeResponse());
      await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/sync' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
        cursor: '',
      });
      const [calledUrl] = safeFetch.mock.calls[0];
      const url = new URL(calledUrl as string);
      expect(url.searchParams.has('cursor')).toBe(false);
    });
  });

  describe('fetchPage — HTTP-level failures', () => {
    it('throws when the HTTP response is not ok', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ ok: false, status: 503 }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/HTTP 503/);
    });

    it('includes the entity type being fetched in the non-ok error message', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ ok: false, status: 500 }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.UNIT, pageSize: 10 }),
      ).rejects.toThrow(/units/);
    });

    it('throws a clear error when the response body is not valid JSON', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({
          json: async () => {
            throw new SyntaxError('Unexpected token < in JSON');
          },
        }),
      );
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/did not return valid JSON/i);
    });
  });

  describe('fetchPage — response shape validation', () => {
    it('throws when the parsed body is not an object', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => 'not-an-object' }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/Unexpected response shape/i);
    });

    it('throws when the parsed body is null', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => null }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/Unexpected response shape/i);
    });

    it('throws when the parsed body has no "records" array', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ nextCursor: null, hasMore: false }) }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/Unexpected response shape/i);
    });

    it('throws when "records" is present but not an array', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ records: { 0: {} }, nextCursor: null, hasMore: false }) }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/Unexpected response shape/i);
    });

    it('throws when a record entry is not an object', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ records: ['not-an-object'], nextCursor: null, hasMore: false }) }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/is not an object/);
    });

    it('throws when a record is missing a string/number "id"', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ records: [{ fields: {} }], nextCursor: null, hasMore: false }) }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/missing a string\/number "id"/);
    });

    it('throws when a record is missing a "fields" object', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ records: [{ id: 'ext-1' }], nextCursor: null, hasMore: false }) }));
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/missing a "fields" object/);
    });

    it('throws when "fields" is present but null', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({ json: async () => ({ records: [{ id: 'ext-1', fields: null }], nextCursor: null, hasMore: false }) }),
      );
      await expect(
        adapter.fetchPage({ authConfig: { baseUrl: 'https://api.example.com/' }, entityType: MappedEntityType.COMMUNITY, pageSize: 10 }),
      ).rejects.toThrow(/missing a "fields" object/);
    });
  });

  describe('fetchPage — successful mapping to NormalizedExternalRecord[]', () => {
    it('maps every field correctly: numeric id -> string, a parseable updatedAt -> Date, a present parentId -> string', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({
          json: async () => ({
            records: [{ id: 42, updatedAt: '2024-03-01T00:00:00.000Z', parentId: 7, fields: { name: 'Acme' } }],
            nextCursor: 'cursor-xyz',
            hasMore: true,
          }),
        }),
      );

      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.PROPERTY,
        pageSize: 2,
      });

      expect(result.nextCursor).toBe('cursor-xyz');
      expect(result.hasMore).toBe(true);
      expect(result.records).toEqual([
        {
          externalId: '42',
          externalUpdatedAt: new Date('2024-03-01T00:00:00.000Z'),
          fields: { name: 'Acme' },
          // the record as the source sent it, whole: it becomes the mapping's source_record
          sourceRecord: { id: 42, updatedAt: '2024-03-01T00:00:00.000Z', parentId: 7, fields: { name: 'Acme' } },
          parentExternalId: '7',
        },
      ]);
    });

    it('leaves externalUpdatedAt and parentExternalId undefined when updatedAt/parentId are absent', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({ json: async () => ({ records: [{ id: 'ext-2', fields: { name: 'Beta' } }], nextCursor: null, hasMore: false }) }),
      );
      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
      });
      expect(result.records[0]).toEqual({
        externalId: 'ext-2',
        externalUpdatedAt: undefined,
        fields: { name: 'Beta' },
        sourceRecord: { id: 'ext-2', fields: { name: 'Beta' } },
        parentExternalId: undefined,
      });
    });

    it('leaves externalUpdatedAt undefined when updatedAt does not parse as a date', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({ json: async () => ({ records: [{ id: 'x', updatedAt: 'not-a-date', fields: {} }], nextCursor: null, hasMore: false }) }),
      );
      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
      });
      expect(result.records[0].externalUpdatedAt).toBeUndefined();
    });

    it('treats a falsy-but-present parentId (0) as present, not absent', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({ json: async () => ({ records: [{ id: 'x', parentId: 0, fields: {} }], nextCursor: null, hasMore: false }) }),
      );
      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
      });
      expect(result.records[0].parentExternalId).toBe('0');
    });

    it('normalizes a non-string nextCursor to null and coerces a truthy non-boolean hasMore with Boolean()', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ records: [], nextCursor: 123, hasMore: 'yes' }) }));
      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
      });
      expect(result.nextCursor).toBeNull();
      expect(result.hasMore).toBe(true);
    });

    it('defaults nextCursor to null and hasMore to false when both are absent from the response', async () => {
      safeFetch.mockResolvedValue(fakeResponse({ json: async () => ({ records: [] }) }));
      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
      });
      expect(result.nextCursor).toBeNull();
      expect(result.hasMore).toBe(false);
    });

    it('maps multiple records in order', async () => {
      safeFetch.mockResolvedValue(
        fakeResponse({
          json: async () => ({
            records: [
              { id: 'a', fields: { n: 1 } },
              { id: 'b', fields: { n: 2 } },
              { id: 'c', fields: { n: 3 } },
            ],
            nextCursor: null,
            hasMore: false,
          }),
        }),
      );
      const result = await adapter.fetchPage({
        authConfig: { baseUrl: 'https://api.example.com/' },
        entityType: MappedEntityType.COMMUNITY,
        pageSize: 10,
      });
      expect(result.records.map((r) => r.externalId)).toEqual(['a', 'b', 'c']);
    });
  });

  describe('normalizeWebhookPayload', () => {
    it('parses a single valid payload the same way fetchPage parses one record', () => {
      const result = adapter.normalizeWebhookPayload(MappedEntityType.UNIT, {
        id: 99,
        updatedAt: '2024-05-01T00:00:00.000Z',
        parentId: 'prop-1',
        fields: { unitNumber: 'U-1' },
      });
      expect(result).toEqual({
        externalId: '99',
        externalUpdatedAt: new Date('2024-05-01T00:00:00.000Z'),
        fields: { unitNumber: 'U-1' },
        sourceRecord: { id: 99, updatedAt: '2024-05-01T00:00:00.000Z', parentId: 'prop-1', fields: { unitNumber: 'U-1' } },
        parentExternalId: 'prop-1',
      });
    });

    it('throws when the payload is missing a string/number "id"', () => {
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.UNIT, { fields: {} })).toThrow(/missing a string\/number "id"/);
    });

    it('throws when the payload is missing a "fields" object', () => {
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.UNIT, { id: 'x' })).toThrow(/missing a "fields" object/);
    });

    it('throws when the payload itself is not an object', () => {
      expect(() => adapter.normalizeWebhookPayload(MappedEntityType.UNIT, null as unknown as Record<string, unknown>)).toThrow(
        /is not an object/,
      );
    });

    it('performs no network call — pure parsing', () => {
      adapter.normalizeWebhookPayload(MappedEntityType.COMMUNITY, { id: '1', fields: {} });
      expect(safeFetch).not.toHaveBeenCalled();
      expect(buildAuthHeaders).not.toHaveBeenCalled();
    });
  });
});
