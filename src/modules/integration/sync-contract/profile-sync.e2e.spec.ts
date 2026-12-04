import { Logger } from '@nestjs/common';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SafeTargetError } from '../../../common/utils/connection-test.util';
import { GenericRestAdapter } from '../adapters/generic-rest.adapter';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from '../provider-profile/built-in-profiles';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { PROFILE_CONNECTOR, PROFILE_STATUS, ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import { SyncContractService } from './sync-contract.service';
import { SYNC_CONTRACT_CODE } from './sync-contract.types';

/**
 * Provider profiles and the sync contract validation end to end, with REAL sockets: the real adapter, the real SSRF guard, the real request code and the real contract service talk to a real HTTP
 * server standing in for providers that speak several styles of API.
 *
 * Only two things are scripted, exactly as in connection-test.e2e.spec.ts: DNS answers with a public address (so the guard validates a public IP as it would for a real provider) and `http.request` —
 * which the code calls with that validated IP — is pointed at the local server. So the guard decides on the address it was shown, the request code runs untouched, and what the "provider" receives is
 * what a real one would. (A connection to this machine is refused by the guard by design, which is why the tests cannot simply call localhost — and why they can prove it does.)
 */
jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { lookup } = require('node:dns/promises') as { lookup: jest.Mock };

const mockProvider = { port: 0 };
jest.mock('node:http', () => {
  const actual = jest.requireActual('node:http');
  return {
    ...actual,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    request: (options: any, callback: any) => actual.request({ ...options, host: '127.0.0.1', port: mockProvider.port }, callback),
  };
});

jest.setTimeout(30_000);

const KEY = 'sk-live-E2E-SECRET-KEY';
const SECRET_TEXT = ['SECRET-VALUE', 'SECRET-HTML-BODY', 'bad key', KEY];
const EPOCH = Date.parse('2026-11-28T08:30:00.000Z') / 1000;

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
const seen: Seen[] = [];
const sockets = new Set<import('node:net').Socket>();

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const row = (type: string, n: number) => ({ id: `${type}-${n}`, updatedAt: `2024-03-0${n}T00:00:00.000Z`, parentId: 'parent-1', fields: { name: `SECRET-VALUE-${n}`, code: `CODE-${n}` } });

/** The CCB Generic REST contract with cursor paging over 7 records of any entity type. */
function ccbAnswer(query: URLSearchParams, total = 7) {
  const type = query.get('entityType') ?? 'unknown';
  const size = Number(query.get('pageSize') ?? 100);
  const start = query.get('cursor') ? Number((query.get('cursor') as string).slice(1)) : 0;
  const next = start + size < total ? `c${start + size}` : null;
  const numbers = Array.from({ length: total }, (_, i) => i + 1).slice(start, start + size);
  return { records: numbers.map((n) => row(type, n)), nextCursor: next, hasMore: next !== null };
}

/** A stand-in for several providers: the CCB contract, an API with its own paths / page numbers / epoch times, an offset API, a POST search API, an unpaged one, and every way an endpoint can misbehave. */
function provider(req: IncomingMessage, res: ServerResponse, body: string): void {
  const url = new URL(req.url ?? '/', 'http://provider.local');
  const query = url.searchParams;
  switch (url.pathname) {
    case '/ccb':
      return req.headers['x-api-key'] === KEY ? json(res, 200, ccbAnswer(query)) : json(res, 401, { error: `bad key ${String(req.headers['x-api-key'])}` });

    // page numbers, nested lists, ids and parents, Unix-seconds change times, the records' data under "attributes"
    case '/api/v2/communities':
    case '/api/v2/units': {
      const kind = url.pathname.endsWith('units') ? 'unit' : 'community';
      const size = Number(query.get('per_page') ?? 100);
      const page = Number(query.get('page') ?? 1);
      const all = Array.from({ length: 7 }, (_, i) => i + 1);
      const items = all.slice((page - 1) * size, page * size).map((n) => ({ key: `${kind}-${n}`, modified: EPOCH + n, property: { ref: `prop-${n}` }, attributes: { name: `SECRET-VALUE-${n}`, code: `${kind.toUpperCase()}-${n}` } }));
      return json(res, 200, { data: { items }, meta: { has_next: page * size < all.length } });
    }

    // offsets, the answer's records ARE the fields, and the provider never says the list is over
    case '/off/units': {
      const limit = Number(query.get('limit') ?? 100);
      const offset = Number(query.get('offset') ?? 0);
      const all = Array.from({ length: 7 }, (_, i) => i + 1);
      return json(res, 200, { results: all.slice(offset, offset + limit).map((n) => ({ id: n, name: `SECRET-VALUE-${n}`, code: `U-${n}` })) });
    }

    // POST with a JSON body: the page size and the cursor travel in the body
    case '/post/search': {
      const input = JSON.parse(body || '{}') as { index?: string; size?: number; after?: string; since?: number };
      const start = input.after ? Number(input.after.slice(1)) : 0;
      const size = input.size ?? 100;
      const all = Array.from({ length: 7 }, (_, i) => i + 1);
      const next = start + size < all.length ? `p${start + size}` : null;
      return json(res, 200, { hits: all.slice(start, start + size).map((n) => ({ id: `${input.index}-${n}`, source: { name: `SECRET-VALUE-${n}`, code: `P-${n}` } })), page: { next } });
    }

    // everything in one answer
    case '/all/sub_meters':
      return json(res, 200, { units: [1, 2, 3].map((n) => ({ id: n, f: { serial: `SM-${n}` } })) });

    // ── the ways an endpoint can answer a contract validation ──
    case '/v/good':
      return json(res, 200, ccbAnswer(query, 3));
    case '/v/html':
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return void res.end('<!DOCTYPE html><html><body>SECRET-HTML-BODY</body></html>');
    case '/v/unauthorized':
      return json(res, 401, { error: `bad key ${String(req.headers['x-api-key'])}` });
    case '/v/noid':
      return json(res, 200, { records: [row('x', 1), { fields: { name: 'SECRET-VALUE-no-id' } }, row('x', 3)], nextCursor: null, hasMore: false });
    case '/v/nofields':
      return json(res, 200, { records: [{ id: 'a' }, { id: 'b', fields: 'SECRET-VALUE' }], nextCursor: null, hasMore: false });
    case '/v/empty':
      return json(res, 200, { records: [], nextCursor: null, hasMore: false });
    case '/v/stuck':
      return json(res, 200, { records: [row('x', 1)], nextCursor: null, hasMore: true });
    case '/v/not-a-list':
      return json(res, 200, { items: [row('x', 1)], count: 1 });
    case '/v/redirect':
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      return void res.end();
    case '/v/slow':
      return; // never answers
    case '/v/big':
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(`{"records":[],"pad":"${'x'.repeat(6 * 1024 * 1024)}"}`);
    case '/v/server-error':
      return json(res, 500, { error: 'SECRET-VALUE boom' });
    default:
      return json(res, 404, { error: 'not found' });
  }
}

const listen = (): Promise<void> =>
  new Promise((resolve) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { createServer } = jest.requireActual('node:http') as typeof import('node:http');
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
        provider(req, res, body);
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      mockProvider.port = (server.address() as AddressInfo).port;
      resolve();
    });
  });

// ── profiles ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────

const acme = (key: string, entities: Partial<Record<MappedEntityType, ProfileEntityDefinition>>): ProviderProfile => ({
  key,
  version: 1,
  name: `Profile ${key}`,
  description: 'A profile for the end-to-end specs.',
  sourceType: IntegrationSourceType.PMS,
  connector: PROFILE_CONNECTOR.GENERIC_REST,
  status: PROFILE_STATUS.TEMPLATE,
  listed: true,
  logo: 'pms',
  auth: { methods: ['none', 'api_key', 'bearer', 'basic'], default: 'none' },
  connectionTest: {},
  syncDirections: ['inbound'],
  webhook: true,
  entities,
  defaults: {},
});
const at = (path: string, patch: Partial<ProfileEntityDefinition> = {}): ProfileEntityDefinition => ({ ...ccbContractEntity(), path, ...patch });

/** A different style of API for each entity type — and a different path for each. */
const styles = acme('styles', {
  [MappedEntityType.COMMUNITY]: {
    method: 'GET',
    path: '/api/v2/communities',
    params: { pageSize: { name: 'per_page' }, updatedSince: { name: 'modified_after', format: 'epoch_seconds' } },
    pagination: { type: 'page', pageParam: { name: 'page' }, hasMorePath: 'meta.has_next' },
    response: { recordsPath: 'data.items', idPath: 'key', updatedAtPath: 'modified', updatedAtFormat: 'epoch_seconds', parentIdPath: 'property.ref', fieldsPath: 'attributes' },
  },
  [MappedEntityType.UNIT]: {
    method: 'GET',
    path: '/off/units',
    params: { pageSize: { name: 'limit' } },
    pagination: { type: 'offset', offsetParam: { name: 'offset' } },
    response: { recordsPath: 'results', idPath: 'id', fieldsPath: '' },
  },
  [MappedEntityType.PROPERTY]: {
    method: 'POST',
    path: '/post/search',
    staticBody: { index: 'properties' },
    params: { pageSize: { name: 'size', in: 'body' }, updatedSince: { name: 'since', in: 'body', format: 'epoch_ms' } },
    pagination: { type: 'cursor', cursorParam: { name: 'after', in: 'body' }, nextCursorPath: 'page.next' },
    response: { recordsPath: 'hits', idPath: 'id', fieldsPath: 'source' },
  },
  [MappedEntityType.SUB_METER]: {
    method: 'GET',
    path: '/all/sub_meters',
    params: {},
    pagination: { type: 'none' },
    response: { recordsPath: 'units', idPath: 'id', fieldsPath: 'f' },
  },
});

/** One endpoint per way of answering a contract validation. */
const behaviours = acme('behaviours', {
  [MappedEntityType.COMMUNITY]: at('/v/good'),
  [MappedEntityType.PROPERTY]: at('/v/html'),
  [MappedEntityType.UNIT]: at('/v/noid'),
  [MappedEntityType.MASTER_METER]: at('/v/empty'),
  [MappedEntityType.SUB_METER]: at('/v/unauthorized'),
});
const misbehaviours = acme('misbehaviours', {
  [MappedEntityType.COMMUNITY]: at('/v/stuck'),
  [MappedEntityType.PROPERTY]: at('/v/missing-endpoint'),
  [MappedEntityType.UNIT]: at('/v/redirect'),
  [MappedEntityType.MASTER_METER]: at('/v/not-a-list'),
  [MappedEntityType.SUB_METER]: at('/v/nofields'),
});
const heavy = acme('heavy', { [MappedEntityType.COMMUNITY]: at('/v/big'), [MappedEntityType.PROPERTY]: at('/v/slow'), [MappedEntityType.UNIT]: at('/v/server-error') });

const registry = new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES, styles, behaviours, misbehaviours, heavy]);
const GENERIC = registry.latest('generic_rest_api') as ProviderProfile;
const PMS_CATEGORY = registry.latest('custom_pms') as ProviderProfile;

const BASE = 'http://api.provider.test';
const connection = (path = '', extra: Record<string, unknown> = {}) => ({ baseUrl: `${BASE}${path}`, authType: 'api_key', apiKey: KEY, ...extra });

/** The request the original adapter built, written out: the ground truth the profile-driven one must match. */
function originalContractUrl(baseUrl: string, input: { entityType: string; pageSize: number; cursor?: string; updatedSince?: Date }): string {
  const url = new URL(baseUrl);
  url.searchParams.set('entityType', input.entityType);
  url.searchParams.set('pageSize', String(input.pageSize));
  if (input.cursor) url.searchParams.set('cursor', input.cursor);
  if (input.updatedSince) url.searchParams.set('updatedSince', input.updatedSince.toISOString());
  return url.toString();
}

describe('provider profiles and the sync contract — real sockets, stand-in providers', () => {
  const adapter = new GenericRestAdapter();
  const contract = new SyncContractService(registry, adapter);

  beforeAll(listen);
  afterAll(async () => {
    sockets.forEach((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  beforeEach(() => {
    seen.length = 0;
    lookup.mockReset();
    lookup.mockResolvedValue([{ address: '93.184.216.34' }]);
  });

  /** Follows the cursor the way the orchestrator's loop does, and fails if a provider would keep it asking for ever. */
  async function walk(profile: ProviderProfile | undefined, entityType: MappedEntityType, authConfig: Record<string, unknown>, pageSize: number) {
    const pages: Array<{ ids: string[]; asked: string | null }> = [];
    const records = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const page = await adapter.fetchPage({ authConfig, entityType, pageSize, cursor, profile });
      pages.push({ ids: page.records.map((record) => record.externalId), asked: cursor });
      records.push(...page.records);
      if (!page.hasMore) return { pages, records };
      cursor = page.nextCursor;
    }
    throw new Error('the provider never ended the list');
  }

  describe('the original contract is requested byte for byte as before', () => {
    const updatedSince = new Date('2024-01-15T10:00:00.000Z');

    it.each([
      ['no profile', undefined],
      ['the Generic REST API profile', GENERIC],
      ['the PMS system category of Generic REST API', PMS_CATEGORY],
    ])('%s', async (_label, profile) => {
      await adapter.fetchPage({ authConfig: connection('/ccb'), entityType: MappedEntityType.COMMUNITY, pageSize: 3, profile });
      await adapter.fetchPage({ authConfig: connection('/ccb'), entityType: MappedEntityType.UNIT, pageSize: 3, cursor: 'c3', updatedSince, profile });

      const original = (entityType: string, extra: { cursor?: string; updatedSince?: Date } = {}) => {
        const url = new URL(originalContractUrl(`${BASE}/ccb`, { entityType, pageSize: 3, ...extra }));
        return `${url.pathname}${url.search}`;
      };
      expect(seen.map((request) => request.url)).toEqual([original('communities'), original('units', { cursor: 'c3', updatedSince })]);
      expect(seen[1].url).toBe('/ccb?entityType=units&pageSize=3&cursor=c3&updatedSince=2024-01-15T10%3A00%3A00.000Z');
      for (const request of seen) {
        expect(request.method).toBe('GET');
        expect(request.headers['x-api-key']).toBe(KEY);
        expect(request.headers.host).toBe('api.provider.test');
        expect(request.headers['content-type']).toBeUndefined();
        expect(request.body).toBe('');
      }
    });

    it('walks every page of a cursor provider: 3 + 3 + 1 records, each page asked with the cursor the last one named', async () => {
      for (const profile of [undefined, GENERIC, PMS_CATEGORY]) {
        seen.length = 0;
        const { pages, records } = await walk(profile, MappedEntityType.PROPERTY, connection('/ccb'), 3);

        expect(pages.map((page) => page.ids)).toEqual([
          ['properties-1', 'properties-2', 'properties-3'],
          ['properties-4', 'properties-5', 'properties-6'],
          ['properties-7'],
        ]);
        expect(pages.map((page) => page.asked)).toEqual([null, 'c3', 'c6']);
        expect(records[0]).toMatchObject({ externalUpdatedAt: new Date('2024-03-01T00:00:00.000Z'), parentExternalId: 'parent-1', fields: { name: 'SECRET-VALUE-1', code: 'CODE-1' } });
        expect(seen).toHaveLength(3);
      }
    });

    it('a Base URL with its own query string keeps it, in front of ours', async () => {
      await adapter.fetchPage({ authConfig: connection('/ccb?tenant=acme'), entityType: MappedEntityType.COMMUNITY, pageSize: 2 });
      expect(seen[0].url).toBe('/ccb?tenant=acme&entityType=communities&pageSize=2');
    });
  });

  describe('a profile’s own endpoints, paging and selectors', () => {
    it('page numbers: each entity type at its own path, 1, 2, 3, nested list and ids, Unix-seconds change times, the fields under "attributes"', async () => {
      const { pages, records } = await walk(styles, MappedEntityType.COMMUNITY, connection(), 3);

      expect(pages.map((page) => page.ids)).toEqual([['community-1', 'community-2', 'community-3'], ['community-4', 'community-5', 'community-6'], ['community-7']]);
      expect(seen.map((request) => request.url)).toEqual(['/api/v2/communities?per_page=3&page=1', '/api/v2/communities?per_page=3&page=2', '/api/v2/communities?per_page=3&page=3']);
      expect(records[0]).toEqual({
        externalId: 'community-1',
        externalUpdatedAt: new Date((EPOCH + 1) * 1000),
        fields: { name: 'SECRET-VALUE-1', code: 'COMMUNITY-1' },
        // the record exactly as the provider sent it (its own key, change time and parent reference beside the nested attributes)
        sourceRecord: { key: 'community-1', modified: EPOCH + 1, property: { ref: 'prop-1' }, attributes: { name: 'SECRET-VALUE-1', code: 'COMMUNITY-1' } },
        parentExternalId: 'prop-1',
      });
      expect(records[6].externalUpdatedAt).toEqual(new Date((EPOCH + 7) * 1000));
    });

    it('sends updatedSince the way the provider reads it (Unix seconds), below the Base URL’s own path', async () => {
      await adapter.fetchPage({ authConfig: connection(), entityType: MappedEntityType.COMMUNITY, pageSize: 3, updatedSince: new Date('2026-11-28T08:30:00.000Z'), profile: styles });
      expect(seen[0].url).toBe(`/api/v2/communities?per_page=3&page=1&modified_after=${EPOCH}`);
    });

    it('offsets: 0, 3, 6 — the records are the fields themselves, and a short page is the last', async () => {
      const { pages, records } = await walk(styles, MappedEntityType.UNIT, connection(), 3);

      expect(pages.map((page) => page.ids)).toEqual([['1', '2', '3'], ['4', '5', '6'], ['7']]);
      expect(seen.map((request) => request.url)).toEqual(['/off/units?limit=3&offset=0', '/off/units?limit=3&offset=3', '/off/units?limit=3&offset=6']);
      expect(records[0].fields).toEqual({ id: 1, name: 'SECRET-VALUE-1', code: 'U-1' });
    });

    it('POST with a JSON body: the constant field, the page size, the cursor and the time travel in the body, with a content type and a length', async () => {
      const { pages } = await walk(styles, MappedEntityType.PROPERTY, connection(), 3);

      expect(pages.map((page) => page.ids)).toEqual([['properties-1', 'properties-2', 'properties-3'], ['properties-4', 'properties-5', 'properties-6'], ['properties-7']]);
      expect(seen.map((request) => request.method)).toEqual(['POST', 'POST', 'POST']);
      expect(seen.map((request) => JSON.parse(request.body))).toEqual([{ index: 'properties', size: 3 }, { index: 'properties', size: 3, after: 'p3' }, { index: 'properties', size: 3, after: 'p6' }]);
      for (const request of seen) {
        expect(request.url).toBe('/post/search');
        expect(request.headers['content-type']).toBe('application/json');
        expect(request.headers['content-length']).toBe(String(Buffer.byteLength(request.body)));
        expect(request.headers['x-api-key']).toBe(KEY);
      }

      seen.length = 0;
      await adapter.fetchPage({ authConfig: connection(), entityType: MappedEntityType.PROPERTY, pageSize: 3, updatedSince: new Date('2026-11-28T08:30:00.000Z'), profile: styles });
      expect(JSON.parse(seen[0].body)).toEqual({ index: 'properties', size: 3, since: EPOCH * 1000 });
    });

    it('an unpaged provider is asked once', async () => {
      const { pages, records } = await walk(styles, MappedEntityType.SUB_METER, connection(), 100);
      expect(pages).toHaveLength(1);
      expect(records.map((record) => record.fields)).toEqual([{ serial: 'SM-1' }, { serial: 'SM-2' }, { serial: 'SM-3' }]);
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('/all/sub_meters');
    });

    it('a Base URL path is the root every entity path hangs from', async () => {
      await adapter.fetchPage({ authConfig: connection('/api/v2'), entityType: MappedEntityType.SUB_METER, pageSize: 3, profile: acme('rooted', { [MappedEntityType.SUB_METER]: at('/communities') }) }).catch(() => undefined);
      expect(seen[0].url).toBe('/api/v2/communities?entityType=sub_meters&pageSize=3');
    });

    it('which entity types can be asked incrementally follows the profile', () => {
      expect(adapter.incrementalFor(MappedEntityType.COMMUNITY, styles)).toBe(true);
      expect(adapter.incrementalFor(MappedEntityType.UNIT, styles)).toBe(false);
      expect(adapter.incrementalFor(MappedEntityType.SUB_METER, styles)).toBe(false);
    });
  });

  describe('the SSRF guard is the same one, and every request is subject to it', () => {
    const blocked = ['http://localhost:4000', 'http://127.0.0.1:8080', 'http://10.0.0.5', 'http://192.168.1.10', 'http://169.254.169.254', 'http://[::1]', 'http://[64:ff9b::a9fe:a9fe]'];

    it.each(blocked)('%s is refused before anything is sent — by a page fetch and by a POST alike', async (baseUrl) => {
      const config = { baseUrl, authType: 'api_key', apiKey: KEY };
      await expect(adapter.fetchPage({ authConfig: config, entityType: MappedEntityType.COMMUNITY, pageSize: 3 })).rejects.toBeInstanceOf(SafeTargetError);
      await expect(adapter.fetchPage({ authConfig: config, entityType: MappedEntityType.PROPERTY, pageSize: 3, profile: styles })).rejects.toBeInstanceOf(SafeTargetError);
      expect(seen).toHaveLength(0);
    });

    it('a name that resolves to a private address is refused, and the contract validation says BLOCKED', async () => {
      lookup.mockResolvedValue([{ address: '10.0.0.8' }]);

      const result = await contract.validate({ providerKey: 'custom_pms', connection: connection(), entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.UNIT] });

      expect(result.entities.map((entity) => entity.code)).toEqual([SYNC_CONTRACT_CODE.BLOCKED, SYNC_CONTRACT_CODE.BLOCKED]);
      expect(result.entities[0].message).toMatch(/Loopback, private-network, link-local and cloud-metadata addresses are blocked/);
      expect(seen).toHaveLength(0);
    });

    it('every request resolves for itself: a name that turns private between two requests is refused at the second (DNS rebinding)', async () => {
      lookup.mockResolvedValueOnce([{ address: '93.184.216.34' }]).mockResolvedValue([{ address: '10.0.0.8' }]);

      await adapter.fetchPage({ authConfig: connection('/ccb'), entityType: MappedEntityType.COMMUNITY, pageSize: 3 });
      await expect(adapter.fetchPage({ authConfig: connection('/ccb'), entityType: MappedEntityType.COMMUNITY, pageSize: 3, cursor: 'c3' })).rejects.toBeInstanceOf(SafeTargetError);

      expect(seen).toHaveLength(1);
    });

    it('a redirect is never followed — not by a page fetch, not by a validation — and the address it names is never asked', async () => {
      const profile = acme('redirecting', { [MappedEntityType.COMMUNITY]: at('/v/redirect') });

      await expect(adapter.fetchPage({ authConfig: connection(), entityType: MappedEntityType.COMMUNITY, pageSize: 3, profile })).rejects.toThrow('The external system responded with HTTP 302 while fetching communities.');
      const report = await adapter.inspectPage({ authConfig: connection(), entityType: MappedEntityType.COMMUNITY, pageSize: 3, profile });
      expect(report).toMatchObject({ status: 302, checks: [{ id: 'status', ok: false }] });

      expect(seen.map((request) => request.url.split('?')[0])).toEqual(['/v/redirect', '/v/redirect']);
      expect(seen.every((request) => request.headers.host === 'api.provider.test')).toBe(true);
    });
  });

  describe('sync contract validation', () => {
    const validate = (providerKey: string, entityTypes?: MappedEntityType[], extra: Record<string, unknown> = {}) =>
      contract.validate({ providerKey, connection: connection(), entityTypes, ...extra });

    it('a provider that answers the contract is VALID, and tells the field NAMES of its first record', async () => {
      const result = await validate('behaviours', [MappedEntityType.COMMUNITY]);

      expect(result).toMatchObject({ valid: true, code: 'VALID', profile: { key: 'behaviours', version: 1 } });
      expect(result.entities[0]).toMatchObject({ entityType: MappedEntityType.COMMUNITY, valid: true, code: SYNC_CONTRACT_CODE.VALID, statusCode: 200, testedRequest: 'GET /v/good', recordCount: 3, hasMore: false, sampleFieldNames: ['name', 'code'] });
      expect(result.entities[0].checks.filter((check) => check.severity === 'error').every((check) => check.ok)).toBe(true);
      expect(seen.map((request) => request.url)).toEqual(['/v/good?entityType=communities&pageSize=5']);
    });

    it('checks each entity type through its own endpoint, one page each, and tells every outcome apart', async () => {
      const result = await validate('behaviours');

      const by = Object.fromEntries(result.entities.map((entity) => [entity.entityType, entity]));
      expect(by[MappedEntityType.COMMUNITY]).toMatchObject({ valid: true, code: SYNC_CONTRACT_CODE.VALID });
      expect(by[MappedEntityType.PROPERTY]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_JSON, statusCode: 200 });
      expect(by[MappedEntityType.UNIT]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE, recordCount: 3 });
      expect(by[MappedEntityType.UNIT].message).toBe('1 of 3 sampled records has no text or number id at "id".');
      expect(by[MappedEntityType.MASTER_METER]).toMatchObject({ valid: true, code: SYNC_CONTRACT_CODE.EMPTY_PAGE, recordCount: 0 });
      expect(by[MappedEntityType.MASTER_METER].checks.find((check) => check.id === 'records-sample')).toMatchObject({ severity: 'warning', ok: false });
      expect(by[MappedEntityType.SUB_METER]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED, statusCode: 401 });
      expect(result).toMatchObject({ valid: false, code: 'INVALID' });
      expect(result.message).toBe('3 of 5 entity types did not answer in the structure the synchronization reads: properties, units, sub_meters.');
      expect(seen).toHaveLength(5);
    });

    it('tells a provider that is stuck, missing, redirecting, not a list, or without fields', async () => {
      const result = await validate('misbehaviours');

      const by = Object.fromEntries(result.entities.map((entity) => [entity.entityType, entity]));
      expect(by[MappedEntityType.COMMUNITY]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE, hasMore: true });
      expect(by[MappedEntityType.COMMUNITY].message).toMatch(/names no cursor at "nextCursor": a synchronization could never reach it/);
      expect(by[MappedEntityType.PROPERTY]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND, statusCode: 404 });
      expect(by[MappedEntityType.UNIT]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, statusCode: 302 });
      expect(by[MappedEntityType.MASTER_METER]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE });
      expect(by[MappedEntityType.MASTER_METER].message).toBe('The answer holds no list of records at "records".');
      expect(by[MappedEntityType.SUB_METER]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE });
      expect(by[MappedEntityType.SUB_METER].message).toMatch(/no fields object at "fields"/);
      // the redirect was asked once and not followed
      expect(seen.filter((request) => request.url.startsWith('/v/redirect'))).toHaveLength(1);
    });

    it('a wrong key is the provider refusing it, per entity — and the key is nowhere in the result', async () => {
      const result = await contract.validate({ providerKey: 'custom_pms', connection: { baseUrl: `${BASE}/ccb`, authType: 'api_key', apiKey: 'a-key-nobody-issued' }, entityTypes: [MappedEntityType.COMMUNITY] });

      expect(result.entities[0]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED, statusCode: 401 });
      expect(JSON.stringify(result)).not.toContain('a-key-nobody-issued');
      expect(seen[0].headers['x-api-key']).toBe('a-key-nobody-issued');
    });

    it('a provider that answers the contract at the Base URL itself validates through any REST profile, and every entity type', async () => {
      const result = await contract.validate({ providerKey: 'custom_pms', connection: connection('/ccb') });

      expect(result).toMatchObject({ valid: true, code: 'VALID', profile: { key: 'custom_pms', name: 'Generic REST API' } });
      expect(result.entities.map((entity) => entity.entityType)).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER]);
      expect(result.entities.every((entity) => entity.recordCount === 5)).toBe(true);
      expect(seen.map((request) => request.url)).toEqual(
        ['communities', 'properties', 'units', 'master_meters', 'sub_meters'].map((type) => `/ccb?entityType=${type}&pageSize=5`),
      );
    });

    it('says whether the CCB fields a new record needs can be produced from what the provider sends, under the mapping given — as a warning', async () => {
      const bare = await validate('behaviours', [MappedEntityType.COMMUNITY]);
      expect(bare.entities[0].checks.find((check) => check.id === 'required-fields')).toMatchObject({ severity: 'warning', ok: true });

      const missing = await validate('behaviours', [MappedEntityType.COMMUNITY], { fieldMapping: { entities: { communities: { name: 'description' } } } });
      const required = missing.entities[0].checks.find((check) => check.id === 'required-fields');
      expect(required).toMatchObject({ severity: 'warning', ok: false });
      expect(required?.message).toMatch(/The CCB fields? name, code could not be produced|The CCB field(s)? .*could not be produced/);
      // …and a warning does not make the entity invalid
      expect(missing.entities[0]).toMatchObject({ valid: true, code: SYNC_CONTRACT_CODE.VALID });
    });

    it('a planned provider is refused, with nothing asked', async () => {
      const result = await validate('sap_erp');
      expect(result).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR', entities: [] });
      expect(seen).toHaveLength(0);
    });

    it('a provider that never answers is a TIMEOUT, and the rest is still checked', async () => {
      const result = await validate('heavy', [MappedEntityType.PROPERTY, MappedEntityType.UNIT]);

      expect(result.entities.map((entity) => [entity.entityType, entity.code])).toEqual([
        [MappedEntityType.PROPERTY, SYNC_CONTRACT_CODE.TIMEOUT],
        [MappedEntityType.UNIT, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS],
      ]);
      expect(result.entities[0].message).toBe('The provider did not respond in time.');
      expect(result.entities[1].statusCode).toBe(500);
    }, 30_000);

    it('a page far larger than a page is a problem of the provider, said as such', async () => {
      const result = await validate('heavy', [MappedEntityType.COMMUNITY]);

      expect(result.entities[0]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE });
      expect(result.entities[0].message).toMatch(/larger than the 5 MB a synchronization reads for one page/);
    });
  });

  describe('nothing leaves a result or a log', () => {
    it('no credential, no field value and no provider text appears in anything returned, for any outcome', async () => {
      const everything: unknown[] = [];
      everything.push(await contract.validate({ providerKey: 'behaviours', connection: connection() }));
      everything.push(await contract.validate({ providerKey: 'misbehaviours', connection: connection() }));
      everything.push(await contract.validate({ providerKey: 'custom_pms', connection: connection('/ccb') }));
      everything.push(await contract.validate({ providerKey: 'custom_pms', connection: { baseUrl: `${BASE}/ccb`, authType: 'api_key', apiKey: 'wrong-key-1234' } }));
      lookup.mockRejectedValueOnce(Object.assign(new Error('getaddrinfo ENOTFOUND sk-live-E2E-SECRET-KEY.example'), { code: 'ENOTFOUND' }));
      everything.push(await contract.validate({ providerKey: 'custom_pms', connection: connection('/ccb'), entityTypes: [MappedEntityType.COMMUNITY] }));
      const failures: string[] = [];
      for (const profile of [undefined, behaviours, misbehaviours, styles]) {
        for (const entityType of Object.values(MappedEntityType)) {
          await adapter.fetchPage({ authConfig: connection(profile ? '' : '/ccb'), entityType, pageSize: 3, profile }).catch((error: Error) => failures.push(error.message));
        }
      }

      const text = JSON.stringify(everything) + failures.join('\n');
      for (const secret of [...SECRET_TEXT, 'wrong-key-1234']) expect(text).not.toContain(secret);
      expect(failures.length).toBeGreaterThan(0);
    });

    it('nothing is logged — not by the console, not by the process streams, not by Nest’s logger — through paging, validation and every failure', async () => {
      const sinks = [
        jest.spyOn(process.stdout, 'write').mockImplementation(() => true),
        jest.spyOn(process.stderr, 'write').mockImplementation(() => true),
        jest.spyOn(console, 'log').mockImplementation(),
        jest.spyOn(console, 'info').mockImplementation(),
        jest.spyOn(console, 'warn').mockImplementation(),
        jest.spyOn(console, 'error').mockImplementation(),
        jest.spyOn(console, 'debug').mockImplementation(),
        ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).flatMap((level) => [jest.spyOn(Logger, level).mockImplementation(), jest.spyOn(Logger.prototype, level).mockImplementation()]),
      ];
      try {
        await walk(undefined, MappedEntityType.UNIT, connection('/ccb'), 3);
        await walk(styles, MappedEntityType.COMMUNITY, connection(), 3);
        await walk(styles, MappedEntityType.PROPERTY, connection(), 3);
        await contract.validate({ providerKey: 'behaviours', connection: connection() });
        await contract.validate({ providerKey: 'misbehaviours', connection: connection() });
        await contract.validate({ providerKey: 'sap_erp', connection: connection() });
        await contract.validate({ providerKey: 'custom_pms', connection: { baseUrl: 'http://localhost:4000', authType: 'api_key', apiKey: KEY }, entityTypes: [MappedEntityType.COMMUNITY] });
        await adapter.fetchPage({ authConfig: connection(), entityType: MappedEntityType.COMMUNITY, pageSize: 3, profile: acme('missing', { [MappedEntityType.COMMUNITY]: at('/v/missing-endpoint') }) }).catch(() => undefined);

        for (const sink of sinks) expect(sink).not.toHaveBeenCalled();
      } finally {
        sinks.forEach((sink) => sink.mockRestore());
      }
    });
  });
});
