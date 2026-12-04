import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import { IntegrationSourceService, INTERNAL_MANUAL_SOURCE_CODE } from './integration-source.service';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from './provider-profile/built-in-profiles';
import { ProviderProfileRegistry } from './provider-profile/provider-profile.registry';
import type { ProviderProfile } from './provider-profile/provider-profile.types';
import { MappedEntityType } from './entities/entity-source-mapping.entity';
import { IntegrationSourceType, ProviderKey } from './entities/integration-source.entity';
import { BUSINESS_ACCESS, BUSINESS_FULL_ACCESS, PLATFORM_ACCESS } from './integration-source-access';
import * as connectionTestRunner from './connection-test/connection-test.runner';
import { CONNECTION_TEST_BUSY_MESSAGE, CONNECTION_TEST_LIMITS } from './connection-test/connection-test.constants';
import { decryptSecret, encryptSecret } from '../../common/utils/encryption.util';

/**
 * Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). `ENCRYPTION_KEY` is
 * set/restored the same way smtp-config.service.spec.ts already does, for the same reason: authConfig is
 * encrypted with the real `encryptSecret`/`decryptSecret` (AES-256-GCM), which throws without a configured key.
 */
describe('IntegrationSourceService (Phase 1)', () => {
  let service: IntegrationSourceService;
  let sources: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock; create: jest.Mock; delete: jest.Mock; manager: { count: jest.Mock } };
  let audit: { record: jest.Mock };
  let contracts: { validate: jest.Mock };
  let originalKey: string | undefined;

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  beforeEach(() => {
    sources = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn((e) => ({ id: 1, createdAt: new Date(), updatedAt: new Date(), ...e })),
      create: jest.fn((e) => e),
      delete: jest.fn().mockResolvedValue(undefined),
      // how many mappings / sync runs point at a source (the foreign keys that stop its deletion): none, unless a test says otherwise
      manager: { count: jest.fn().mockResolvedValue(0) },
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    contracts = { validate: jest.fn() };
    service = new IntegrationSourceService(sources as never, audit as never, new ProviderProfileRegistry(), contracts as never);
  });

  describe('onModuleInit — seeding the built-in Manual source', () => {
    it('creates the INTERNAL_MANUAL row when none exists', async () => {
      sources.findOne.mockResolvedValue(null);

      await service.onModuleInit();

      expect(sources.save).toHaveBeenCalledWith(
        expect.objectContaining({ code: INTERNAL_MANUAL_SOURCE_CODE, sourceType: IntegrationSourceType.INTERNAL_MANUAL, isSystem: true, enabled: true }),
      );
    });

    it('is idempotent: does nothing when the row already exists', async () => {
      sources.findOne.mockResolvedValue({ id: 1, code: INTERNAL_MANUAL_SOURCE_CODE });

      await service.onModuleInit();

      expect(sources.save).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('rejects a duplicate code', async () => {
      sources.findOne.mockResolvedValue({ id: 9, code: 'ACME' });

      await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.ERP })).rejects.toThrow(ConflictException);
    });

    it('encrypts authConfig at rest and never returns it — only an authConfigured flag', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ name: 'Acme ERP', code: 'ACME', sourceType: IntegrationSourceType.ERP, authConfig: { apiKey: 'super-secret' } }, 7);

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
      expect(savedArg.authConfigEncrypted).not.toContain('super-secret');
      expect(result.authConfigured).toBe(true);
      expect((result as unknown as Record<string, unknown>).authConfig).toBeUndefined();
      expect((result as unknown as Record<string, unknown>).authConfigEncrypted).toBeUndefined();
    });

    it('reports authConfigured: false when no authConfig is given', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ name: 'Acme CRM', code: 'ACME2', sourceType: IntegrationSourceType.CRM });

      expect(result.authConfigured).toBe(false);
    });

    it('carries providerKey and fieldMapping through to the response (Add Integration catalog)', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({
        name: 'Acme REST', code: 'ACME_REST', sourceType: IntegrationSourceType.OTHER_EXTERNAL,
        providerKey: ProviderKey.GENERIC_REST_API,
        fieldMapping: { externalStatus: 'status', externalName: 'name' },
      });

      expect(result.providerKey).toBe(ProviderKey.GENERIC_REST_API);
      expect(result.fieldMapping).toEqual({ externalStatus: 'status', externalName: 'name' });
    });

    it('defaults providerKey and fieldMapping to null when omitted (the plain manual form)', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ name: 'Acme CRM', code: 'ACME3', sourceType: IntegrationSourceType.CRM });

      expect(result.providerKey).toBeNull();
      expect(result.fieldMapping).toBeNull();
    });

    it('carries ownershipRules, syncDirection and syncFrequency through to the response', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({
        name: 'Acme REST', code: 'ACME_REST2', sourceType: IntegrationSourceType.OTHER_EXTERNAL,
        ownershipRules: { communities: ['name', 'address'] },
        syncDirection: 'inbound',
        syncFrequency: 'manual',
      });

      expect(result.ownershipRules).toEqual({ communities: ['name', 'address'] });
      expect(result.syncDirection).toBe('inbound');
      expect(result.syncFrequency).toBe('manual');
    });
  });

  describe('ownershipRules — the real, enforced safeguard over billing/meter/cooling/operational fields', () => {
    it('rejects a billing field (Unit.monthlyRent is not in the ownable allow-list)', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme PMS', code: 'ACME_PMS', sourceType: IntegrationSourceType.PMS, ownershipRules: { units: ['monthlyRent'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects meter configuration (Unit.subMeter is not in the ownable allow-list)', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme PMS', code: 'ACME_PMS2', sourceType: IntegrationSourceType.PMS, ownershipRules: { units: ['subMeter'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects status (governed by the dedicated status-source mechanism, not generic field sync)', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme ERP', code: 'ACME_ERP', sourceType: IntegrationSourceType.ERP, ownershipRules: { communities: ['status'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an unknown entity type', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme ERP', code: 'ACME_ERP2', sourceType: IntegrationSourceType.ERP, ownershipRules: { not_a_real_entity: ['name'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts an ordinary master-data field', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({
        name: 'Acme PMS', code: 'ACME_PMS3', sourceType: IntegrationSourceType.PMS,
        ownershipRules: { properties: ['name', 'address'], units: ['bedrooms', 'bathrooms'] },
      });

      expect(result.ownershipRules).toEqual({ properties: ['name', 'address'], units: ['bedrooms', 'bathrooms'] });
    });

    it('also validates on update, not just create', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true });

      await expect(service.update(2, { ownershipRules: { units: ['monthlyRent'] } })).rejects.toThrow(BadRequestException);
    });
  });

  // Three states that must never be turned into each other by a save: an entity LEFT OUT (no choice: the source may own every field it may), an EMPTY LIST (the person chose none: the source owns nothing of
  // it) and a list. The screens unticking everything depends on the empty list being stored and read back as an empty list.
  describe('ownershipRules — "not configured", "none chosen" and a chosen list stay different through a save and a read', () => {
    const base = { name: 'Acme PMS', sourceType: IntegrationSourceType.PMS };

    it('stores an EMPTY list as an empty list and reads it back — nothing turns it into "every field", and the entities beside it are as sent', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ ...base, code: 'ACME_EMPTY', ownershipRules: { communities: [], units: ['bedrooms'] } });

      expect(result.ownershipRules).toEqual({ communities: [], units: ['bedrooms'] });
      expect(sources.create.mock.calls[0][0].ownershipRules).toEqual({ communities: [], units: ['bedrooms'] });
    });

    it('a source with no choice at all stores none (null) — nothing is made up for it', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ ...base, code: 'ACME_NONE' });

      expect(result.ownershipRules).toBeNull();
      expect(sources.create.mock.calls[0][0]).not.toHaveProperty('ownershipRules');
    });

    it('refuses an entry that is not a list: it is neither "none" nor "every field", and reading it as empty would lock the source out of the entity by accident', async () => {
      sources.findOne.mockResolvedValue(null);

      for (const bad of [null, 'name', { name: true }, ['name', 3]]) {
        await expect(service.create({ ...base, code: 'ACME_BAD', ownershipRules: { communities: bad as never } })).rejects.toThrow(BadRequestException);
      }
      await expect(service.create({ ...base, code: 'ACME_BAD', ownershipRules: { communities: null as never } })).rejects.toThrow(/must give each entity a list of field names/);
    });

    it('on update the rules it is SENT replace the stored ones whole — an entity that is sent as an empty list is none, an entity that is no longer sent is no choice', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true, ownershipRules: { communities: ['name', 'communityCode'], units: ['bedrooms'] } });

      const result = await service.update(2, { ownershipRules: { communities: [], units: ['bedrooms'] } });

      expect(result.ownershipRules).toEqual({ communities: [], units: ['bedrooms'] });
    });

    it('a save that does not send the rules leaves the stored ones exactly as they are (it is why a screen has to SEND "none")', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true, ownershipRules: { communities: ['name', 'communityCode'] } });

      const result = await service.update(2, { name: 'Renamed' });

      expect(result.ownershipRules).toEqual({ communities: ['name', 'communityCode'] });
    });

    it('rules saved before each entity had only its own code read as today's names: `code` is the community's own code, the retired `businessCode` is gone, and an empty list stays empty — a read never rewrites the row', async () => {
      const stored = { communities: ['name', 'code', 'businessCode'], properties: ['code'], units: [] as string[] };
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true, ownershipRules: stored });

      const result = await service.update(2, { name: 'Renamed' });

      expect(result.ownershipRules).toEqual({ communities: ['name', 'communityCode'], properties: ['propertyCode'], units: [] });
      expect(stored.communities).toEqual(['name', 'code', 'businessCode']);
    });
  });

  // The same for the field mapping: {} (the person emptied it) is stored and read back as {} — a mapping with nothing in it, not "never configured" (null).
  describe('fieldMapping — an explicitly empty mapping is kept apart from none', () => {
    it('stores {} as {} and a source that sent none as null', async () => {
      sources.findOne.mockResolvedValue(null);

      const emptied = await service.create({ name: 'Acme', code: 'ACME_MAP_EMPTY', sourceType: IntegrationSourceType.PMS, fieldMapping: {} });
      const none = await service.create({ name: 'Acme', code: 'ACME_MAP_NONE', sourceType: IntegrationSourceType.PMS });

      expect(emptied.fieldMapping).toEqual({});
      expect(none.fieldMapping).toBeNull();
    });

    it('on update, a mapping sent as {} replaces a stored one (the removed rows are gone); one that is not sent leaves it alone', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true, fieldMapping: { property_name: 'name' } });
      const replaced = await service.update(2, { fieldMapping: {} });
      expect(replaced.fieldMapping).toEqual({});

      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true, fieldMapping: { property_name: 'name' } });
      const untouched = await service.update(2, { name: 'Renamed' });
      expect(untouched.fieldMapping).toEqual({ property_name: 'name' });
    });
  });

  describe('testConnection — delegates to the connection-test runner, never fakes a result itself', () => {
    const outcome = { reachable: true, code: 'SUCCESS', message: 'ok', statusCode: 200, latencyMs: 12, testedEndpoint: 'GET /health', authentication: 'not_applicable' } as const;
    const request = { baseUrl: 'https://api.example.com', testEndpoint: '/health', authType: 'api_key' as const, apiKey: 'k-1' };

    afterEach(() => jest.restoreAllMocks());

    it('returns exactly what the runner reports, for the request it was given', async () => {
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue(outcome);

      const result = await service.testConnection(request);

      expect(spy).toHaveBeenCalledWith(request);
      expect(result).toEqual(outcome);
    });

    it('asks what the API style suggests, and sends the key in the style’s header — from the same metadata a sync reads', async () => {
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue(outcome);
      const keyed = { baseUrl: 'https://p.example/rest/v1', authType: 'api_key' as const, apiKey: 'k' };

      // a table-based API is tested with a read of its own, and its key goes in `apikey` — under its public identifier and under the older one a stored configuration may still name it by
      await service.testConnection({ ...keyed, apiStyle: 'table_based' });
      expect(spy).toHaveBeenLastCalledWith({ ...keyed, apiKeyHeader: 'apikey', testEndpoint: '/communities?select=*&limit=1', method: 'GET', expectedStatusCodes: [200] });
      await service.testConnection({ ...keyed, apiStyle: 'postgrest' as never });
      expect(spy).toHaveBeenLastCalledWith({ ...keyed, apiKeyHeader: 'apikey', testEndpoint: '/communities?select=*&limit=1', method: 'GET', expectedStatusCodes: [200] });

      // the contract-and-tables style tests the root of the address (it suggests no endpoint of its own); only the header of the key comes from the style
      await service.testConnection({ ...keyed, apiStyle: 'contract_and_tables' });
      expect(spy).toHaveBeenLastCalledWith({ ...keyed, apiKeyHeader: 'apikey' });

      // what the person typed is theirs: an endpoint, and a header
      await service.testConnection({ ...keyed, apiStyle: 'table_based', testEndpoint: '/health', apiKeyHeader: 'x-gateway-key' });
      expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ testEndpoint: '/health', apiKeyHeader: 'x-gateway-key' }));

      // no style, or the CCB contract: the request is exactly what was given
      await service.testConnection({ ...keyed, apiStyle: 'ccb_contract' });
      expect(spy).toHaveBeenLastCalledWith(keyed);
    });

    it('sends the provider ONE request when the same test is asked for twice at once (a double click, a retried request), and tests again once the first has finished', async () => {
      let finish!: (result: typeof outcome) => void;
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );

      const first = service.testConnection(request, undefined, 7);
      const second = service.testConnection({ ...request }, undefined, 7);
      expect(spy).toHaveBeenCalledTimes(1);

      finish(outcome);
      await expect(first).resolves.toEqual(outcome);
      await expect(second).resolves.toEqual(outcome);

      spy.mockResolvedValue(outcome);
      await service.testConnection(request, undefined, 7);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('does not join a different request, or the same request of another caller', async () => {
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockImplementation(() => new Promise(() => undefined));

      void service.testConnection(request, undefined, 7);
      void service.testConnection({ ...request, apiKey: 'k-2' }, undefined, 7);
      void service.testConnection(request, undefined, 8);

      expect(spy).toHaveBeenCalledTimes(3);
    });

    it('refuses a NEW test with HTTP 429 once the cap of different tests running at once is reached — an identical one still joins, and a finished one frees its place', async () => {
      const finishers: Array<(result: typeof outcome) => void> = [];
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockImplementation(
        () =>
          new Promise((resolve) => {
            finishers.push(resolve);
          }),
      );
      const distinct = (n: number) => ({ ...request, apiKey: `k-${n}` });
      const running = Array.from({ length: CONNECTION_TEST_LIMITS.maxConcurrentTests }, (_, n) => service.testConnection(distinct(n), undefined, 7));
      expect(spy).toHaveBeenCalledTimes(CONNECTION_TEST_LIMITS.maxConcurrentTests);

      // one more, different: refused, and no outbound request is made for it
      const refusal = await service.testConnection(distinct(99), undefined, 7).catch((error) => error);
      expect(refusal).toBeInstanceOf(HttpException);
      expect(refusal.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
      expect(refusal.message).toBe(CONNECTION_TEST_BUSY_MESSAGE);
      expect(spy).toHaveBeenCalledTimes(CONNECTION_TEST_LIMITS.maxConcurrentTests);

      // joining a test that is already running costs nothing, so it is never refused
      const joined = service.testConnection(distinct(0), undefined, 7);
      expect(spy).toHaveBeenCalledTimes(CONNECTION_TEST_LIMITS.maxConcurrentTests);

      // a test that finishes frees its place for the next
      finishers[0](outcome);
      await expect(running[0]).resolves.toEqual(outcome);
      await expect(joined).resolves.toEqual(outcome);
      void service.testConnection(distinct(99), undefined, 7);
      expect(spy).toHaveBeenCalledTimes(CONNECTION_TEST_LIMITS.maxConcurrentTests + 1);

      finishers.forEach((finish) => finish(outcome));
      await Promise.all(running);
    });

    it('a refused test never reaches the provider, and a caller without the connection access is refused before the cap is looked at', async () => {
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockImplementation(() => new Promise(() => undefined));
      for (let n = 0; n < CONNECTION_TEST_LIMITS.maxConcurrentTests; n++) void service.testConnection({ ...request, apiKey: `k-${n}` }, undefined, 7);

      await expect(service.testConnection({ ...request, apiKey: 'another' }, BUSINESS_ACCESS, 7)).rejects.toThrow(ForbiddenException);
      expect(spy).toHaveBeenCalledTimes(CONNECTION_TEST_LIMITS.maxConcurrentTests);
    });

    it('lets the next test run after one that failed (nothing stays "in flight")', async () => {
      const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockRejectedValueOnce(new Error('boom')).mockResolvedValue(outcome);

      await expect(service.testConnection(request, undefined, 7)).rejects.toThrow('boom');
      await expect(service.testConnection(request, undefined, 7)).resolves.toEqual(outcome);
      expect(spy).toHaveBeenCalledTimes(2);
    });
  });

  describe('the connection-test settings saved with a connection (authConfig.connectionTest)', () => {
    const connection = { baseUrl: 'https://api.example.com/v1', authType: 'api_key', apiKey: 'k-1' };
    const create = (authConfig: Record<string, unknown>) => service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, authConfig });
    const storedAuthConfig = () => JSON.parse(decryptSecret(sources.create.mock.calls[0][0].authConfigEncrypted)) as Record<string, unknown>;

    beforeEach(() => sources.findOne.mockResolvedValue(null));

    it('are stored with the connection, encrypted with it, when they could be tested', async () => {
      const connectionTest = { testEndpoint: '/health', method: 'GET', expectedStatusCodes: [200, 204], headers: { 'X-Tenant': 'acme' } };

      await create({ ...connection, connectionTest });

      expect(sources.save).toHaveBeenCalledTimes(1);
      expect(storedAuthConfig()).toEqual({ ...connection, connectionTest });
      expect(JSON.stringify(sources.create.mock.calls[0][0])).not.toContain('/health');
    });

    it('a connection saved without them is unchanged', async () => {
      await create(connection);

      expect(storedAuthConfig()).toEqual(connection);
    });

    it.each([
      ['an endpoint that names another host', { testEndpoint: 'https://evil.example.com/x' }],
      ['an endpoint that climbs out of the Base URL', { testEndpoint: '/../admin' }],
      ['a method that is not GET, HEAD or POST', { testEndpoint: '/health', method: 'DELETE' }],
      ['a body without POST', { testEndpoint: '/health', body: '{}' }],
      ['expected status codes that are not statuses', { testEndpoint: '/health', expectedStatusCodes: [99] }],
      ['a header CCB sets itself', { testEndpoint: '/health', headers: { Host: 'evil.example.com' } }],
      ['a setting nothing reads', { testEndpoint: '/health', timeoutMs: 600000 }],
    ])('refuses %s — whole, and nothing is saved', async (_label, connectionTest) => {
      await expect(create({ ...connection, connectionTest })).rejects.toThrow(BadRequestException);

      expect(sources.save).not.toHaveBeenCalled();
    });

    it('refuses settings that are not an object', async () => {
      for (const connectionTest of ['health', 42, null, ['a']]) {
        await expect(create({ ...connection, connectionTest })).rejects.toThrow(BadRequestException);
      }
      expect(sources.save).not.toHaveBeenCalled();
    });

    it('refuses an endpoint the Base URL it was saved with could not carry (a query string on the Base URL)', async () => {
      await expect(create({ baseUrl: 'https://api.example.com/v1?key=1', connectionTest: { testEndpoint: '/health' } })).rejects.toThrow(BadRequestException);
    });

    it('checks the settings of a connection saved without a Base URL for their own shape', async () => {
      await expect(create({ authType: 'none', connectionTest: { testEndpoint: '/health' } })).resolves.toBeDefined();
      await expect(create({ authType: 'none', connectionTest: { testEndpoint: '/../x' } })).rejects.toThrow(BadRequestException);
    });

    it('refuses a custom header that clashes with the saved authentication method\'s own header, and accepts an edit that carries the method and the settings but no key', async () => {
      const clash = { testEndpoint: '/health', headers: { 'x-token': 'other' } };
      await expect(create({ baseUrl: 'https://api.example.com/v1', authType: 'api_key', apiKeyHeader: 'X-Token', apiKey: 'k-1', connectionTest: clash })).rejects.toThrow(BadRequestException);
      expect(sources.save).not.toHaveBeenCalled();

      await expect(create({ baseUrl: 'https://api.example.com/v1', authType: 'api_key', apiKeyHeader: 'X-Token', connectionTest: { testEndpoint: '/health' } })).resolves.toBeDefined();
      await expect(create({ baseUrl: 'https://api.example.com/v1', authType: 'basic', connectionTest: { testEndpoint: '/health' } })).resolves.toBeDefined();
    });

    it('refuses expected statuses that are not success statuses', async () => {
      for (const expectedStatusCodes of [[301], [401], [404], [500]]) {
        await expect(create({ ...connection, connectionTest: { testEndpoint: '/health', expectedStatusCodes } })).rejects.toThrow(BadRequestException);
      }
      expect(sources.save).not.toHaveBeenCalled();
    });

    it('are validated on update too, and an update that carries no connection is not touched by this check', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: false, sourceType: IntegrationSourceType.EPMS });

      await expect(service.update(2, { authConfig: { ...connection, connectionTest: { testEndpoint: '/../x' } } })).rejects.toThrow(BadRequestException);
      expect(sources.save).not.toHaveBeenCalled();

      await expect(service.update(2, { authConfig: { ...connection, connectionTest: { testEndpoint: '/health' } } })).resolves.toBeDefined();
      await expect(service.update(2, { name: 'Renamed' })).resolves.toBeDefined();
    });
  });

  describe('update — protecting the built-in Manual source', () => {
    it('refuses to disable the system source', async () => {
      sources.findOne.mockResolvedValue({ id: 1, code: INTERNAL_MANUAL_SOURCE_CODE, isSystem: true, enabled: true });

      await expect(service.update(1, { enabled: false })).rejects.toThrow(ConflictException);
    });

    it('allows disabling a non-system source', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true });

      const result = await service.update(2, { enabled: false });

      expect(result.enabled).toBe(false);
    });
  });

  describe('remove — protecting the built-in Manual source', () => {
    it('refuses to delete the system source', async () => {
      sources.findOne.mockResolvedValue({ id: 1, code: INTERNAL_MANUAL_SOURCE_CODE, isSystem: true });

      await expect(service.remove(1)).rejects.toThrow(ConflictException);
      expect(sources.delete).not.toHaveBeenCalled();
    });

    it('allows deleting a non-system source', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false });

      const result = await service.remove(2);

      expect(result).toEqual({ deleted: true });
      expect(sources.delete).toHaveBeenCalledWith(2);
    });

    it('refuses, in words and with the way out, to delete a source that has synchronized records — nothing is removed', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false });
      sources.manager.count.mockImplementation(async (entity: { name: string }) => (entity.name === 'EntitySourceMapping' ? 12 : 0));

      await expect(service.remove(2)).rejects.toThrow(/cannot be deleted\. Disable it instead/);
      await expect(service.remove(2)).rejects.toThrow(ConflictException);
      expect(sources.delete).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses the same for a source that only has a run history (a run that created nothing)', async () => {
      sources.findOne.mockResolvedValue({ id: 3, code: 'ACME2', isSystem: false });
      sources.manager.count.mockImplementation(async (entity: { name: string }) => (entity.name === 'SyncExecution' ? 1 : 0));

      await expect(service.remove(3)).rejects.toThrow(ConflictException);
      expect(sources.delete).not.toHaveBeenCalled();
    });
  });

  describe('regenerateWebhookSecret — issuing a brand-new webhook secret', () => {
    it('returns a non-empty plain-text secret, stores it encrypted, and the ciphertext decrypts back to exactly that secret', async () => {
      sources.findOne.mockResolvedValue({ id: 5, code: 'ACME', isSystem: false, webhookSecretEncrypted: null });

      const result = await service.regenerateWebhookSecret(5);

      expect(result.webhookSecret).toEqual(expect.any(String));
      expect(result.webhookSecret.length).toBeGreaterThan(0);

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.webhookSecretEncrypted).toEqual(expect.any(String));
      expect(savedArg.webhookSecretEncrypted).not.toBe(result.webhookSecret);
      expect(decryptSecret(savedArg.webhookSecretEncrypted)).toBe(result.webhookSecret);
    });

    it('replaces the secret on every call — a second regeneration never reuses the first secret', async () => {
      sources.findOne.mockResolvedValue({ id: 5, code: 'ACME', isSystem: false, webhookSecretEncrypted: null });

      const first = await service.regenerateWebhookSecret(5);
      const second = await service.regenerateWebhookSecret(5);

      expect(second.webhookSecret).not.toBe(first.webhookSecret);
    });

    it('throws NotFoundException when the source does not exist', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(service.regenerateWebhookSecret(999)).rejects.toThrow(NotFoundException);
    });
  });

  describe('nextScheduledSyncAt — computed via computeNextScheduledSync on create/update', () => {
    it('create() with syncFrequency "hourly" schedules the next sync about an hour out', async () => {
      sources.findOne.mockResolvedValue(null);

      await service.create({ name: 'Acme PMS', code: 'ACME_HOURLY', sourceType: IntegrationSourceType.PMS, syncFrequency: 'hourly' });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBeInstanceOf(Date);
      expect(Math.abs(savedArg.nextScheduledSyncAt.getTime() - (Date.now() + 60 * 60 * 1000))).toBeLessThan(5000);
    });

    it('create() with no syncFrequency field at all leaves nextScheduledSyncAt null', async () => {
      sources.findOne.mockResolvedValue(null);

      await service.create({ name: 'Acme PMS', code: 'ACME_NOFREQ', sourceType: IntegrationSourceType.PMS });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBeNull();
    });

    it('update() setting syncFrequency to "daily" (previously unset) schedules the next sync about 24 hours out', async () => {
      sources.findOne.mockResolvedValue({ id: 3, code: 'ACME', isSystem: false, enabled: true, nextScheduledSyncAt: null });

      await service.update(3, { syncFrequency: 'daily' });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBeInstanceOf(Date);
      expect(Math.abs(savedArg.nextScheduledSyncAt.getTime() - (Date.now() + 24 * 60 * 60 * 1000))).toBeLessThan(5000);
    });

    it('update() without syncFrequency in the dto leaves an existing nextScheduledSyncAt completely untouched', async () => {
      const existingNextSync = new Date('2026-01-01T00:00:00.000Z');
      sources.findOne.mockResolvedValue({ id: 4, code: 'ACME', isSystem: false, enabled: true, nextScheduledSyncAt: existingNextSync });

      await service.update(4, { name: 'New Name' });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBe(existingNextSync);
    });
  });

  /** docs/INTEGRATION_RESPONSIBILITIES.md — the CONNECTION (authConfig, webhook secret, connection test) is the platform administrator's; everything else is the business's. */
  describe('responsibility split — the connection is the platform administrator\'s, every other setting the business\'s', () => {
    // A factory, not a shared object: the service assigns onto the entity it loads, so a shared fixture would carry one test's change into the next.
    const stored = (overrides: Record<string, unknown> = {}) => ({ id: 5, code: 'ACME', name: 'Acme', sourceType: IntegrationSourceType.EPMS, isSystem: false, enabled: false, supportedEntities: ['communities'], fieldMapping: null, ownershipRules: null, syncDirection: null, syncFrequency: null, ...overrides });
    const connection = { baseUrl: 'https://api.example.com/feed', authType: 'api_key', apiKey: 'super-secret' };

    describe('create (registration is the business\'s)', () => {
      it('refuses a platform-only caller: it registers nothing', async () => {
        await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS }, 7, PLATFORM_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses a connection from a business caller (403), saving nothing', async () => {
        await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, authConfig: connection }, 7, BUSINESS_ACCESS)).rejects.toThrow(/authConfig/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('registers a business source switched OFF while its connection is missing, and says only that the connection is not entered', async () => {
        sources.findOne.mockResolvedValue(null);

        const result = await service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS }, 7, BUSINESS_ACCESS);

        expect(sources.save.mock.calls[0][0].enabled).toBe(false);
        expect(result.connection).toEqual({ configured: false, canManage: false, health: null });
        expect(result.authConfigured).toBeUndefined();
        expect(result.webhookSecretConfigured).toBeUndefined();
      });

      it('refuses to register a source already switched on while its connection is missing', async () => {
        sources.findOne.mockResolvedValue(null);

        await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, enabled: true }, 7, BUSINESS_ACCESS)).rejects.toThrow(BadRequestException);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses the test source (it feeds invented records into the master data) to a business caller', async () => {
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });
    });

    describe('update', () => {
      it('refuses a connection from a business caller (403), saving nothing', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { authConfig: connection }, 7, BUSINESS_ACCESS)).rejects.toThrow(/authConfig/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses a platform-only caller any business setting, naming it, saving nothing', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { name: 'Renamed', syncFrequency: 'hourly' }, 7, PLATFORM_ACCESS)).rejects.toThrow(/name, syncFrequency/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('does not mistake resending a business setting unchanged for a change', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { name: 'Acme', supportedEntities: ['communities'], authConfig: connection }, 7, PLATFORM_ACCESS)).resolves.toBeDefined();
      });

      it('lets the platform administrator complete the connection — stored encrypted, audited as "connectionUpdated" and never with a value', async () => {
        sources.findOne.mockResolvedValue(stored());

        await service.update(5, { authConfig: connection }, 7, PLATFORM_ACCESS);

        const savedArg = sources.save.mock.calls[0][0];
        expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
        expect(savedArg.authConfigEncrypted).not.toContain('super-secret');
        const entry = audit.record.mock.calls[0][0];
        expect(entry.newValue.connectionUpdated).toBe(true);
        expect(JSON.stringify(entry)).not.toContain('super-secret');
        expect(JSON.stringify(entry)).not.toContain('api.example.com');
      });

      it('lets the platform administrator switch a source OFF (the security stop) but never ON', async () => {
        sources.findOne.mockResolvedValue(stored({ enabled: true }));
        await expect(service.update(5, { enabled: false }, 7, PLATFORM_ACCESS)).resolves.toBeDefined();

        sources.findOne.mockResolvedValue(stored({ enabled: false }));
        await expect(service.update(5, { enabled: true }, 7, PLATFORM_ACCESS)).rejects.toThrow(ForbiddenException);
      });

      it('refuses to switch a source ON while its connection is not entered, and allows it once it is', async () => {
        sources.findOne.mockResolvedValue(stored());
        await expect(service.update(5, { enabled: true }, 7, BUSINESS_ACCESS)).rejects.toThrow(BadRequestException);

        const encrypted = encryptSecret(JSON.stringify(connection));
        sources.findOne.mockReset();
        sources.findOne.mockResolvedValueOnce(stored()).mockResolvedValueOnce({ id: 5, authConfigEncrypted: encrypted });
        const result = await service.update(5, { enabled: true }, 7, BUSINESS_ACCESS);

        expect(result.enabled).toBe(true);
      });

      it('refuses to turn a business source into the test source', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });
    });

    describe('what each side is shown', () => {
      // Built inside the tests (never at describe time): encryptSecret needs the ENCRYPTION_KEY that beforeAll sets.
      const withSecrets = () => ({ id: 5, authConfigEncrypted: encryptSecret(JSON.stringify(connection)), webhookSecretEncrypted: encryptSecret('whsec') });
      const full = () => stored({ enabled: true, fieldMapping: { a: 'name' }, syncFrequency: 'hourly', createdAt: new Date(), updatedAt: new Date() });

      it('the business sees its settings and whether a connection is entered — never a credential flag, an address or a secret', async () => {
        sources.findOne.mockResolvedValueOnce(full()).mockResolvedValueOnce(withSecrets());

        const result = await service.findOne(5, BUSINESS_ACCESS);

        expect(result.fieldMapping).toEqual({ a: 'name' });
        expect(result.syncFrequency).toBe('hourly');
        expect(result.connection).toEqual({ configured: true, canManage: false, health: null });
        expect(result.authConfigured).toBeUndefined();
        expect(result.webhookSecretConfigured).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain('super-secret');
        expect(JSON.stringify(result)).not.toContain('api.example.com');
      });

      it('the platform administrator sees the registered list only: the business settings are withheld, the connection state is shown', async () => {
        sources.findOne.mockResolvedValueOnce(full()).mockResolvedValueOnce(withSecrets());

        const result = await service.findOne(5, PLATFORM_ACCESS);

        expect(result.fieldMapping).toBeNull();
        expect(result.supportedEntities).toBeNull();
        expect(result.syncFrequency).toBeNull();
        expect(result.connection.canManage).toBe(true);
        expect(result.authConfigured).toBe(true);
        expect(result.webhookSecretConfigured).toBe(true);
        expect(JSON.stringify(result)).not.toContain('super-secret');
      });
    });

    /** Full access to the integration part (INTEGRATION_SOURCE_MANAGE): the Connection step is the business's too — only the test source stays the platform's alone. */
    describe('a business caller with full access to the integration part works with the connection too', () => {
      it('registers a source WITH its connection — stored encrypted, audited as "connectionUpdated", and the source can start switched on', async () => {
        sources.findOne.mockResolvedValue(null);

        const result = await service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, authConfig: connection, enabled: true }, 7, BUSINESS_FULL_ACCESS);

        const savedArg = sources.save.mock.calls[0][0];
        expect(savedArg.enabled).toBe(true);
        expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
        expect(savedArg.authConfigEncrypted).not.toContain('super-secret');
        expect(audit.record.mock.calls[0][0].newValue.connectionUpdated).toBe(true);
        expect(JSON.stringify(audit.record.mock.calls[0][0])).not.toContain('super-secret');
        expect(result.connection).toMatchObject({ configured: true, canManage: true });
      });

      it('enters or replaces the connection of a registered source, together with its business settings', async () => {
        sources.findOne.mockResolvedValue(stored());

        await service.update(5, { name: 'Renamed', authConfig: connection }, 7, BUSINESS_FULL_ACCESS);

        const savedArg = sources.save.mock.calls[0][0];
        expect(savedArg.name).toBe('Renamed');
        expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
      });

      it('is shown whether credentials and a webhook secret are stored (never their values)', async () => {
        const encrypted = encryptSecret(JSON.stringify(connection));
        sources.findOne
          .mockResolvedValueOnce(stored({ createdAt: new Date(), updatedAt: new Date() }))
          .mockResolvedValueOnce({ id: 5, authConfigEncrypted: encrypted, webhookSecretEncrypted: encryptSecret('whsec') });

        const result = await service.findOne(5, BUSINESS_FULL_ACCESS);

        expect(result.connection).toMatchObject({ configured: true, canManage: true });
        expect(result.authConfigured).toBe(true);
        expect(result.webhookSecretConfigured).toBe(true);
        expect(JSON.stringify(result)).not.toContain('super-secret');
        expect(JSON.stringify(result)).not.toContain('whsec');
      });

      /** The edit screen fills its fields from `connection.details`: the stored connection WITHOUT its secrets. */
      describe('the connection as the edit screen is given it', () => {
        const full = { ...connection, apiKeyHeader: 'apikey', bearerToken: 'token-secret', connectionTest: { testEndpoint: '/ping', method: 'GET', expectedStatusCodes: [200, 206], headers: { Accept: 'application/json', 'X-Api-Token': 'header-secret' } } };
        const withEntity = (patch: Record<string, unknown> = {}) => stored({ createdAt: new Date(), updatedAt: new Date(), ...patch });

        it('carries the address, the method, the key header and the test definition — and which secrets are stored, never a secret', async () => {
          sources.findOne.mockResolvedValueOnce(withEntity()).mockResolvedValueOnce({ id: 5, authConfigEncrypted: encryptSecret(JSON.stringify(full)) });

          const { connection: view } = await service.findOne(5, BUSINESS_FULL_ACCESS);

          expect(view.details).toMatchObject({
            baseUrl: 'https://api.example.com/feed',
            authType: 'api_key',
            apiKeyHeader: 'apikey',
            secrets: { apiKey: true, bearerToken: true, basicPassword: false },
            test: { endpoint: '/ping', method: 'GET', expectedStatusCodes: [200, 206], headers: { Accept: 'application/json', 'X-Api-Token': '********' } },
          });
          expect(JSON.stringify(view)).not.toMatch(/super-secret|token-secret|header-secret/);
        });

        it('is null when no connection is stored, and absent for a caller without the connection access', async () => {
          sources.findOne.mockResolvedValueOnce(withEntity()).mockResolvedValueOnce({ id: 5, authConfigEncrypted: null });
          expect((await service.findOne(5, BUSINESS_FULL_ACCESS)).connection.details).toBeNull();

          sources.findOne.mockResolvedValueOnce(withEntity()).mockResolvedValueOnce({ id: 5, authConfigEncrypted: encryptSecret(JSON.stringify(full)) });
          expect((await service.findOne(5, BUSINESS_ACCESS)).connection).not.toHaveProperty('details');
        });

        it('is never part of a list', async () => {
          sources.find.mockResolvedValue([withEntity()]);
          sources.findOne.mockResolvedValue({ id: 5, authConfigEncrypted: encryptSecret(JSON.stringify(full)) });
          const [row] = await service.findAll(BUSINESS_FULL_ACCESS);
          expect(row.connection).not.toHaveProperty('details');
        });

        it('comes back on the response of a save, so the screen after it shows what was saved', async () => {
          sources.findOne.mockResolvedValue(stored({ authConfigEncrypted: encryptSecret(JSON.stringify(full)), createdAt: new Date(), updatedAt: new Date() }));
          const result = await service.update(5, { name: 'Renamed' }, 7, BUSINESS_FULL_ACCESS);
          expect(result.connection.details).toMatchObject({ baseUrl: 'https://api.example.com/feed', secrets: { apiKey: true } });
        });
      });

      /** An edit that leaves a secret blank keeps the stored one — only while the authentication method is the stored method. */
      describe('saving the connection from the edit screen', () => {
        const base = { baseUrl: 'https://api.example.com/feed', authType: 'api_key', apiKey: 'super-secret', apiKeyHeader: 'apikey', bearerToken: 'token-secret', connectionTest: { testEndpoint: '/ping', headers: { 'X-Api-Token': 'header-secret', Accept: 'application/json' } } };
        const savedConnection = () => JSON.parse(decryptSecret(sources.save.mock.calls[0][0].authConfigEncrypted)) as Record<string, unknown>;
        const given = (config: Record<string, unknown> = base) => sources.findOne.mockResolvedValue(stored({ authConfigEncrypted: encryptSecret(JSON.stringify(config)), createdAt: new Date(), updatedAt: new Date() }));

        it('keeps the stored key and access token when the save leaves them blank, and saves the address that was changed', async () => {
          given();
          await service.update(5, { authConfig: { baseUrl: 'https://api.example.com/v2', authType: 'api_key', apiKeyHeader: 'apikey' } }, 7, BUSINESS_FULL_ACCESS);
          expect(savedConnection()).toMatchObject({ baseUrl: 'https://api.example.com/v2', authType: 'api_key', apiKey: 'super-secret', bearerToken: 'token-secret', apiKeyHeader: 'apikey' });
        });

        it('replaces a secret the person typed, and keeps the other one', async () => {
          given();
          await service.update(5, { authConfig: { baseUrl: 'https://api.example.com/feed', authType: 'api_key', apiKey: 'new-key' } }, 7, BUSINESS_FULL_ACCESS);
          expect(savedConnection()).toMatchObject({ apiKey: 'new-key', bearerToken: 'token-secret' });
        });

        it('never carries a key into another authentication method', async () => {
          given();
          await service.update(5, { authConfig: { baseUrl: 'https://api.example.com/feed', authType: 'basic', basicUsername: 'svc', basicPassword: 'pw' } }, 7, BUSINESS_FULL_ACCESS);
          const saved = savedConnection();
          expect(saved).toMatchObject({ authType: 'basic', basicPassword: 'pw' });
          expect(saved).not.toHaveProperty('apiKey');
          expect(saved).not.toHaveProperty('bearerToken');
        });

        it('keeps a masked header as it was stored, and saves a removed header as removed', async () => {
          given();
          await service.update(5, { authConfig: { baseUrl: 'https://api.example.com/feed', authType: 'api_key', connectionTest: { testEndpoint: '/ping', headers: { 'X-Api-Token': '********' } } } }, 7, BUSINESS_FULL_ACCESS);
          expect((savedConnection().connectionTest as { headers: Record<string, string> }).headers).toEqual({ 'X-Api-Token': 'header-secret' });
        });

        it('refuses a masked header that has nothing stored behind it, and saves nothing', async () => {
          given();
          await expect(service.update(5, { authConfig: { baseUrl: 'https://api.example.com/feed', authType: 'api_key', connectionTest: { headers: { 'X-Other-Token': '********' } } } }, 7, BUSINESS_FULL_ACCESS)).rejects.toThrow(/X-Other-Token/);
          expect(sources.save).not.toHaveBeenCalled();
        });

        it('leaves the stored connection exactly as it is when the save carries none', async () => {
          const encrypted = encryptSecret(JSON.stringify(base));
          sources.findOne.mockResolvedValue(stored({ authConfigEncrypted: encrypted, createdAt: new Date(), updatedAt: new Date() }));
          await service.update(5, { name: 'Renamed' }, 7, BUSINESS_FULL_ACCESS);
          expect(sources.save.mock.calls[0][0].authConfigEncrypted).toBe(encrypted);
        });

        it('a test of the saved source takes the stored secret for a blank one — and the request that reaches the runner carries no source id', async () => {
          given();
          const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue({ ok: true } as never);
          await service.testConnection({ baseUrl: 'https://api.example.com/feed', authType: 'api_key', apiKeyHeader: 'apikey', sourceId: 5 }, BUSINESS_FULL_ACCESS);
          expect(spy.mock.calls[0][0]).toMatchObject({ apiKey: 'super-secret', bearerToken: 'token-secret', apiKeyHeader: 'apikey' });
          expect(spy.mock.calls[0][0]).not.toHaveProperty('sourceId');
          spy.mockRestore();
        });

        it('a test that names no saved source is exactly what it was — a blank key stays blank', async () => {
          const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue({ ok: true } as never);
          await service.testConnection({ baseUrl: 'https://api.example.com/feed', authType: 'api_key' }, BUSINESS_FULL_ACCESS);
          expect(spy.mock.calls[0][0]).not.toHaveProperty('apiKey', 'super-secret');
          spy.mockRestore();
        });

        it('a sync contract check of the saved source takes the stored secret too, and an unknown source is not found', async () => {
          given();
          contracts.validate.mockResolvedValue({ valid: true });
          await service.validateSyncContract({ baseUrl: 'https://api.example.com/feed', authType: 'api_key', sourceId: 5 }, BUSINESS_FULL_ACCESS);
          expect(contracts.validate.mock.calls[0][0].connection).toMatchObject({ apiKey: 'super-secret', bearerToken: 'token-secret' });

          sources.findOne.mockResolvedValue(null);
          await expect(service.validateSyncContract({ baseUrl: 'https://api.example.com/feed', authType: 'api_key', sourceId: 99 }, BUSINESS_FULL_ACCESS)).rejects.toThrow(NotFoundException);
        });

        it('a caller without the connection access is refused before anything stored is read', async () => {
          given();
          await expect(service.update(5, { authConfig: { baseUrl: 'https://x.example.com', authType: 'none' } }, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
          await expect(service.testConnection({ baseUrl: 'https://x.example.com', sourceId: 5 }, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        });
      });

      it('can run a connection test and generate the webhook secret', async () => {
        const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue({ ok: true } as never);
        await expect(service.testConnection({ baseUrl: 'https://api.example.com/health' }, BUSINESS_FULL_ACCESS)).resolves.toBeDefined();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();

        sources.findOne.mockResolvedValue(stored());
        const issued = await service.regenerateWebhookSecret(5, 7, BUSINESS_FULL_ACCESS);
        expect(issued.webhookSecret).toEqual(expect.any(String));
        expect(JSON.stringify(audit.record.mock.calls[0][0])).not.toContain(issued.webhookSecret);
      });

      it('still cannot register, or turn a source into, the test source — that is the platform\'s own authority', async () => {
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_FULL_ACCESS)).rejects.toThrow(ForbiddenException);

        sources.findOne.mockResolvedValue(stored());
        await expect(service.update(5, { sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_FULL_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('the platform administrator, who holds the platform permission, may still register the test source', async () => {
        sources.findOne.mockResolvedValue(null);
        // The platform administrator cannot register at all (it holds no business code); the test source takes `platform` AND `business`, as an account given both does.
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK }, 7, { ...PLATFORM_ACCESS, business: true })).resolves.toBeDefined();
      });
    });

    describe('the connection routes are refused below the route too', () => {
      it('a business caller cannot run a connection test', async () => {
        const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest');

        await expect(service.testConnection({ baseUrl: 'https://api.example.com/health' }, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      });

      it('a business caller cannot generate the webhook secret', async () => {
        await expect(service.regenerateWebhookSecret(5, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });
    });
  });

  describe('provider profiles — the provider a source is bound to decides what it may be, be given and do', () => {
    const profilesWith = (mutate: (profile: ProviderProfile) => void): ProviderProfileRegistry => {
      const profiles = BUILT_IN_PROVIDER_PROFILES.map((p) => JSON.parse(JSON.stringify(p)) as ProviderProfile);
      mutate(profiles.find((p) => p.key === 'custom_pms') as ProviderProfile);
      return new ProviderProfileRegistry(profiles);
    };
    const serviceWith = (registry: ProviderProfileRegistry) => new IntegrationSourceService(sources as never, audit as never, registry, contracts as never);
    const create = (patch: Record<string, unknown> = {}) =>
      service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms', ...patch } as never);
    const saved = () => sources.create.mock.calls[0][0] as Record<string, unknown>;
    const stored = (patch: Record<string, unknown> = {}) => ({
      id: 2, code: 'ACME', name: 'Acme', isSystem: false, enabled: false, sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms', profileVersion: 1,
      supportedEntities: ['communities'], syncDirection: null, fieldMapping: null, ...patch,
    });

    beforeEach(() => sources.findOne.mockResolvedValue(null));

    describe('registering a source', () => {
      it('binds it to the provider it names, pinned to the newest version of that provider, and says so in the response', async () => {
        const response = await create();

        expect(saved()).toMatchObject({ providerKey: 'custom_pms', profileVersion: 1 });
        expect(response.providerKey).toBe('custom_pms');
        expect(response.profile).toEqual({
          key: 'custom_pms', version: 1, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', status: 'implemented', statusLabel: 'Implemented', executable: true, message: null, legacy: false,
        });
      });

      it('pins the NEWEST version when the provider has several', async () => {
        const next = JSON.parse(JSON.stringify(BUILT_IN_PROVIDER_PROFILES.find((p) => p.key === 'custom_pms'))) as ProviderProfile;
        next.version = 2;
        const registry = new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES.map((p) => JSON.parse(JSON.stringify(p)) as ProviderProfile), next]);

        await serviceWith(registry).create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms' } as never);

        expect(saved()).toMatchObject({ providerKey: 'custom_pms', profileVersion: 2 });
      });

      it('binds a source that names no provider (the plain manual form) to the default profile, pinning nothing', async () => {
        const response = await create({ providerKey: undefined });

        expect(saved()).toMatchObject({ providerKey: null, profileVersion: null });
        expect(response.profile).toMatchObject({ key: null, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', status: 'implemented', executable: true });
      });

      it.each([
        ['salesforce_crm', IntegrationSourceType.CRM],
        ['sap_erp', IntegrationSourceType.ERP],
        ['oracle_erp', IntegrationSourceType.ERP],
      ])('refuses a source of the planned provider %s — it could never run — and saves nothing', async (providerKey, sourceType) => {
        await expect(create({ providerKey, sourceType })).rejects.toThrow(BadRequestException);
        await expect(create({ providerKey, sourceType })).rejects.toThrow(/is planned: no connector exists for it yet/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses an unknown provider', async () => {
        await expect(create({ providerKey: 'acme_pms' })).rejects.toThrow('Unknown provider profile "acme_pms".');
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses a source type that is not the provider\u2019s category (the category is a classification, and it must agree), naming the category in words', async () => {
        await expect(create({ providerKey: 'custom_pms', sourceType: IntegrationSourceType.CRM })).rejects.toThrow('The provider "Generic REST API" is for the Property Management System category (source type "pms"), not "crm".');
        await expect(create({ providerKey: 'custom_pms', sourceType: IntegrationSourceType.ERP })).rejects.toThrow('The provider "Generic REST API" is for the Property Management System category (source type "pms"), not "erp".');
        await expect(create({ providerKey: 'generic_rest_api', sourceType: IntegrationSourceType.PMS })).rejects.toThrow('The provider "Generic REST API" is for the Other category (source type "other_external"), not "pms".');
        expect(sources.save).not.toHaveBeenCalled();
      });

      it.each([
        ['custom_pms', IntegrationSourceType.PMS, 'Property Management System'],
        ['custom_epms', IntegrationSourceType.EPMS, 'Enterprise Property Management System'],
        ['other_erp', IntegrationSourceType.ERP, 'Enterprise Resource Planning'],
        ['other_crm', IntegrationSourceType.CRM, 'Customer Relationship Management'],
        ['generic_rest_api', IntegrationSourceType.OTHER_EXTERNAL, 'Other'],
      ])('registers a source of the system category of %s through the SAME configuration, saves the category and reads it back as Generic REST API plus that category', async (providerKey, sourceType, categoryLabel) => {
        const response = await create({
          providerKey,
          sourceType,
          code: `SRC_${providerKey}`,
          supportedEntities: ['communities', 'properties', 'units', 'master_meters', 'sub_meters'],
          syncDirection: 'inbound',
          syncFrequency: 'daily',
          authConfig: { baseUrl: 'https://api.example.com/ccb', authType: 'api_key', apiKey: 'k' },
          fieldMapping: { property_name: 'name' },
        });

        expect(saved()).toMatchObject({ providerKey, profileVersion: 1, sourceType });
        expect(response).toMatchObject({ providerKey, sourceType });
        expect(response.profile).toMatchObject({ name: 'Generic REST API', category: sourceType, categoryLabel, status: 'implemented', executable: true, legacy: false });
      });

      it('refuses to start a source enabled when its provider cannot run (here: planned), and says why', async () => {
        await expect(create({ providerKey: 'sap_erp', sourceType: IntegrationSourceType.ERP, enabled: true })).rejects.toThrow(/is planned/);
      });

      it('refuses entity types the provider does not supply, naming what it does supply', async () => {
        const onlyUnits = profilesWith((profile) => {
          profile.entities = { [MappedEntityType.UNIT]: ccbContractEntity() };
          profile.defaults = { entities: [MappedEntityType.UNIT] };
        });

        await expect(serviceWith(onlyUnits).create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms', supportedEntities: ['communities', 'units'] } as never)).rejects.toThrow(
          /does not supply communities\. It supplies: units/,
        );
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('accepts every entity type the REST profiles supply, meters included', async () => {
        await expect(create({ supportedEntities: ['communities', 'properties', 'units', 'master_meters', 'sub_meters'] })).resolves.toBeDefined();
      });

      it('refuses a sync direction the provider does not implement (REST profiles are inbound only)', async () => {
        await expect(create({ syncDirection: 'bidirectional' })).rejects.toThrow(/supports inbound synchronization; "bidirectional" is not implemented/);
        await expect(create({ syncDirection: 'outbound' })).rejects.toThrow(BadRequestException);
        await expect(create({ syncDirection: 'inbound' })).resolves.toBeDefined();
      });

      it('refuses an authentication method the provider does not accept', async () => {
        const apiKeyOnly = profilesWith((profile) => {
          profile.auth = { methods: ['api_key'], default: 'api_key' };
        });
        const registered = (authType: string) =>
          serviceWith(apiKeyOnly).create({
            name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms',
            authConfig: { baseUrl: 'https://api.example.com', authType, apiKey: 'k', basicUsername: 'u', basicPassword: 'p' },
          } as never);

        await expect(registered('basic')).rejects.toThrow(/does not accept "basic" authentication\. It accepts: api_key/);
        await expect(registered('api_key')).resolves.toBeDefined();
      });

      it('refuses a malformed field mapping, and accepts both stored shapes', async () => {
        await expect(create({ fieldMapping: { entities: { units: { rent: 'monthlyRent' } } } })).rejects.toThrow(/"monthlyRent" is not a field a source may own on units/);
        await expect(create({ fieldMapping: { property_name: 5 } })).rejects.toThrow(/must name a CCB field/);
        await expect(create({ fieldMapping: { property_name: 'name' } })).resolves.toBeDefined();
        await expect(create({ code: 'ACME2', fieldMapping: { default: { nm: 'name' }, entities: { units: { unit_no: 'unitNumber', old: null } } } })).resolves.toBeDefined();
      });

      it('needs no provider for the two internal kinds: the test source and a type with no connection', async () => {
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK } as never, 7, { ...PLATFORM_ACCESS, business: true })).resolves.toBeDefined();
      });

      it('records the provider and its version in the audit trail', async () => {
        await create();
        expect(audit.record.mock.calls[0][0].newValue).toMatchObject({ providerKey: 'custom_pms', profileVersion: 1 });
      });
    });

    describe('the API style a source is stored under — public identifiers out, existing configurations never rewritten', () => {
      it('registers a source under the PUBLIC identifier, even when a client names the style by the identifier it had before', async () => {
        await create({ connectorSettings: { apiStyle: 'postgrest' } });
        expect(saved().connectorSettings).toEqual({ apiStyle: 'table_based' });
        sources.create.mockClear();
        await create({ code: 'ACME2', connectorSettings: { apiStyle: 'contract_and_tables' } });
        expect(saved().connectorSettings).toEqual({ apiStyle: 'contract_and_tables' });
      });

      it('keeps the spelling of a source that stays on its style, and writes the public identifier when the person changes the style', async () => {
        sources.findOne.mockResolvedValue(stored({ connectorSettings: { apiStyle: 'postgrest', entities: { units: { table: 'units' } } } }));
        await service.update(2, { connectorSettings: { apiStyle: 'table_based', entities: { units: { table: 'flats' } } } });
        expect(sources.save.mock.calls[0][0].connectorSettings).toEqual({ apiStyle: 'postgrest', entities: { units: { table: 'flats' } } });

        sources.save.mockClear();
        sources.findOne.mockResolvedValue(stored({ connectorSettings: { apiStyle: 'postgrest' } }));
        await service.update(2, { connectorSettings: { apiStyle: 'contract_and_tables' } });
        expect(sources.save.mock.calls[0][0].connectorSettings).toEqual({ apiStyle: 'contract_and_tables' });
      });

      it('leaves the settings of a source alone when a request does not touch them', async () => {
        sources.findOne.mockResolvedValue(stored({ connectorSettings: { apiStyle: 'postgrest' } }));
        await service.update(2, { name: 'Renamed' });
        expect(sources.save.mock.calls[0][0].connectorSettings).toEqual({ apiStyle: 'postgrest' });
      });

      it('shows the public identifier whatever spelling is stored — and never touches what is stored', async () => {
        const row = stored({ connectorSettings: { apiStyle: 'postgrest' }, createdAt: new Date(), updatedAt: new Date() }) as Record<string, unknown>;
        sources.findOne.mockResolvedValue(row);

        const view = await service.findOne(2);

        expect(view.connectorSettings).toEqual({ apiStyle: 'table_based' });
        expect(row.connectorSettings).toEqual({ apiStyle: 'postgrest' });
        expect(JSON.stringify(view)).not.toMatch(/postgrest/i);
      });
    });

    describe('updating a source', () => {
      it('re-binds it when another provider is named — to that provider\u2019s newest version, and only to one that can run', async () => {
        sources.findOne.mockResolvedValue(stored());

        await service.update(2, { providerKey: 'other_erp', sourceType: IntegrationSourceType.ERP });

        expect(sources.save.mock.calls[0][0]).toMatchObject({ providerKey: 'other_erp', profileVersion: 1, sourceType: IntegrationSourceType.ERP });
        sources.save.mockClear();
        await expect(service.update(2, { providerKey: 'salesforce_crm', sourceType: IntegrationSourceType.CRM })).rejects.toThrow(/is planned/);
        await expect(service.update(2, { providerKey: 'acme_pms' })).rejects.toThrow(/Unknown provider profile/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('lets a source go back to the default (no provider)', async () => {
        sources.findOne.mockResolvedValue(stored());
        await service.update(2, { providerKey: null });
        expect(sources.save.mock.calls[0][0]).toMatchObject({ providerKey: null, profileVersion: null });
      });

      it('leaves the pinned version alone when the provider is not changed', async () => {
        sources.findOne.mockResolvedValue(stored({ profileVersion: 1 }));
        await service.update(2, { name: 'Renamed' });
        expect(sources.save.mock.calls[0][0]).toMatchObject({ providerKey: 'custom_pms', profileVersion: 1, name: 'Renamed' });
      });

      it('keeps a source saved before categories were offered under one connector (a former template key, nothing pinned) editable and unpinned, reading as Generic REST API with its category', async () => {
        sources.findOne.mockResolvedValue(stored({ profileVersion: null }));

        const response = await service.update(2, { name: 'Renamed' });

        expect(sources.save.mock.calls[0][0]).toMatchObject({ providerKey: 'custom_pms', profileVersion: null, name: 'Renamed' });
        expect(response.profile).toMatchObject({ name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', executable: true, legacy: true });
      });

      it('refuses to switch ON a source whose provider cannot run — but lets it be renamed, switched off and deleted', async () => {
        sources.findOne.mockResolvedValue(stored({ providerKey: 'salesforce_crm', sourceType: IntegrationSourceType.CRM, profileVersion: null, enabled: false }));
        await expect(service.update(2, { enabled: true })).rejects.toThrow(/is planned/);
        expect(sources.save).not.toHaveBeenCalled();

        await expect(service.update(2, { name: 'Renamed' })).resolves.toBeDefined();

        sources.findOne.mockResolvedValue(stored({ providerKey: 'salesforce_crm', sourceType: IntegrationSourceType.CRM, profileVersion: null, enabled: true }));
        await expect(service.update(2, { enabled: false })).resolves.toBeDefined(); // a source switched on before the provider was known to be planned can be switched off

        sources.findOne.mockResolvedValue(stored({ providerKey: 'salesforce_crm', sourceType: IntegrationSourceType.CRM }));
        await expect(service.remove(2)).resolves.toEqual({ deleted: true });
      });

      it('refuses to replace the connection of a source whose provider cannot run — with a method named or not — and still lets it be renamed', async () => {
        sources.findOne.mockResolvedValue(stored({ providerKey: 'salesforce_crm', sourceType: IntegrationSourceType.CRM, profileVersion: null }));
        await expect(service.update(2, { authConfig: { baseUrl: 'https://api.example.com' } } as never)).rejects.toThrow(/is planned/);
        await expect(service.update(2, { authConfig: { baseUrl: 'https://api.example.com', authType: 'api_key', apiKey: 'k' } } as never)).rejects.toThrow(/is planned/);
        expect(sources.save).not.toHaveBeenCalled();

        await expect(service.update(2, { name: 'Renamed' })).resolves.toBeDefined();
      });

      it('refuses to switch ON a source of an unknown provider, or of a version the registry does not hold', async () => {
        sources.findOne.mockResolvedValue(stored({ providerKey: 'acme_pms' }));
        await expect(service.update(2, { enabled: true })).rejects.toThrow('Unknown provider profile "acme_pms".');
        sources.findOne.mockResolvedValue(stored({ profileVersion: 9 }));
        await expect(service.update(2, { enabled: true })).rejects.toThrow(/no version 9/);
      });

      it('holds only what CHANGES to the profile: an older source stays editable, and cannot add what the provider does not supply', async () => {
        const onlyUnits = profilesWith((profile) => {
          profile.entities = { [MappedEntityType.UNIT]: ccbContractEntity() };
          profile.defaults = { entities: [MappedEntityType.UNIT] };
        });
        sources.findOne.mockResolvedValue(stored({ supportedEntities: ['communities'] })); // saved before the provider narrowed
        const narrowed = serviceWith(onlyUnits);

        await expect(narrowed.update(2, { name: 'Renamed' })).resolves.toBeDefined();
        await expect(narrowed.update(2, { supportedEntities: ['communities'] })).resolves.toBeDefined(); // unchanged
        await expect(narrowed.update(2, { supportedEntities: ['communities', 'properties'] })).rejects.toThrow(/does not supply properties/);
      });

      it('holds a stored sync direction to the profile only when it changes (a source that saved bidirectional before stays editable)', async () => {
        sources.findOne.mockResolvedValue(stored({ syncDirection: 'bidirectional' }));
        await expect(service.update(2, { name: 'Renamed' })).resolves.toBeDefined();
        await expect(service.update(2, { syncDirection: 'bidirectional' })).resolves.toBeDefined();
        await expect(service.update(2, { syncDirection: 'outbound' })).rejects.toThrow(/not implemented/);
      });

      it('refuses a source-type change that contradicts the provider the source is bound to', async () => {
        sources.findOne.mockResolvedValue(stored());
        await expect(service.update(2, { sourceType: IntegrationSourceType.CRM })).rejects.toThrow('The provider "Generic REST API" is for the Property Management System category (source type "pms"), not "crm".');
        await expect(service.update(2, { sourceType: IntegrationSourceType.PMS })).resolves.toBeDefined();
      });

      it('lets a source with no provider change its type freely (the manual form)', async () => {
        sources.findOne.mockResolvedValue(stored({ providerKey: null, profileVersion: null }));
        await expect(service.update(2, { sourceType: IntegrationSourceType.CRM })).resolves.toBeDefined();
      });

      it('holds a naming of a new provider to everything the source then has', async () => {
        const onlyUnits = profilesWith((profile) => {
          profile.entities = { [MappedEntityType.UNIT]: ccbContractEntity() };
          profile.defaults = { entities: [MappedEntityType.UNIT] };
        });
        sources.findOne.mockResolvedValue(stored({ providerKey: 'other_erp', sourceType: IntegrationSourceType.ERP, supportedEntities: ['communities'] }));

        await expect(serviceWith(onlyUnits).update(2, { providerKey: 'custom_pms', sourceType: IntegrationSourceType.PMS })).rejects.toThrow(/does not supply communities/);
      });

      it('records the provider and its version in the audit trail', async () => {
        sources.findOne.mockResolvedValue(stored());
        await service.update(2, { providerKey: 'other_erp', sourceType: IntegrationSourceType.ERP });
        expect(audit.record.mock.calls[0][0]).toMatchObject({ oldValue: expect.objectContaining({ providerKey: 'custom_pms', profileVersion: 1 }), newValue: expect.objectContaining({ providerKey: 'other_erp', profileVersion: 1 }) });
      });
    });

    describe('what a source response says about its provider', () => {
      it('carries the profile of every source — runnable, planned, unknown and legacy alike — so a card needs no catalog lookup', async () => {
        sources.find.mockResolvedValue([
          { ...stored({ id: 1 }), createdAt: new Date(), updatedAt: new Date() },
          { ...stored({ id: 2, providerKey: 'sap_erp', sourceType: IntegrationSourceType.ERP, profileVersion: null }), createdAt: new Date(), updatedAt: new Date() },
          { ...stored({ id: 3, providerKey: 'ghost' }), createdAt: new Date(), updatedAt: new Date() },
          { ...stored({ id: 4, providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.EPMS }), createdAt: new Date(), updatedAt: new Date() },
        ]);
        sources.findOne.mockResolvedValue({ authConfigEncrypted: null, webhookSecretEncrypted: null });

        const all = await service.findAll();

        expect(all.map((s) => s.profile)).toEqual([
          { key: 'custom_pms', version: 1, name: 'Generic REST API', category: 'pms', categoryLabel: 'Property Management System', status: 'implemented', statusLabel: 'Implemented', executable: true, message: null, legacy: false },
          { key: 'sap_erp', version: 1, name: 'SAP', category: 'erp', categoryLabel: 'Enterprise Resource Planning', status: 'planned', statusLabel: 'Planned', executable: false, message: expect.stringMatching(/is planned/), legacy: true },
          { key: 'ghost', version: 1, name: 'ghost', category: 'pms', categoryLabel: 'Property Management System', status: null, statusLabel: null, executable: false, message: 'Unknown provider profile "ghost".', legacy: false },
          { key: null, version: 1, name: 'Generic REST API', category: 'epms', categoryLabel: 'Enterprise Property Management System', status: 'implemented', statusLabel: 'Implemented', executable: true, message: null, legacy: true },
        ]);
        expect(all.map((s) => s.providerKey)).toEqual(['custom_pms', 'sap_erp', 'ghost', null]);
      });
    });

    describe('the connection test, under a provider profile', () => {
      const outcome = { reachable: true, code: 'SUCCESS', message: 'ok', statusCode: 200, latencyMs: 12, testedEndpoint: 'GET /health', authentication: 'not_applicable' } as const;
      afterEach(() => jest.restoreAllMocks());

      it('refuses a planned or unknown provider — there is nothing to test — and sends nothing', async () => {
        const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue(outcome);
        await expect(service.testConnection({ providerKey: 'salesforce_crm', baseUrl: 'https://api.example.com' })).rejects.toThrow(/is planned/);
        await expect(service.testConnection({ providerKey: 'acme_pms', baseUrl: 'https://api.example.com' })).rejects.toThrow(/Unknown provider profile/);
        expect(spy).not.toHaveBeenCalled();
      });

      it('fills in what the request leaves out from the profile\u2019s connection test — and never what the request says — and never hands the runner the provider key', async () => {
        const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue(outcome);
        const registry = profilesWith((profile) => {
          profile.connectionTest = { endpoint: '/health', method: 'HEAD', expectedStatusCodes: [200, 204] };
        });

        await serviceWith(registry).testConnection({ providerKey: 'custom_pms', baseUrl: 'https://api.example.com' });
        expect(spy).toHaveBeenLastCalledWith({ baseUrl: 'https://api.example.com', testEndpoint: '/health', method: 'HEAD', expectedStatusCodes: [200, 204] });

        await serviceWith(registry).testConnection({ providerKey: 'custom_pms', baseUrl: 'https://api.example.com', testEndpoint: '/ping', method: 'GET', expectedStatusCodes: [200] });
        expect(spy).toHaveBeenLastCalledWith({ baseUrl: 'https://api.example.com', testEndpoint: '/ping', method: 'GET', expectedStatusCodes: [200] });
      });

      it('answers a CONFIGURATION_ERROR result — like every other thing wrong with a test — for an authentication method the provider does not accept, and sends nothing', async () => {
        const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue(outcome);
        const registry = profilesWith((profile) => {
          profile.auth = { methods: ['none', 'api_key'], default: 'none' };
        });

        const result = await serviceWith(registry).testConnection({ providerKey: 'custom_pms', baseUrl: 'https://api.example.com', authType: 'basic', basicUsername: 'u', basicPassword: 'p' });

        expect(result).toMatchObject({ reachable: false, code: 'CONFIGURATION_ERROR', latencyMs: 0, authentication: 'not_verified' });
        expect(result.message).toMatch(/does not accept "basic" authentication\. It accepts: none, api_key/);
        expect(JSON.stringify(result)).not.toContain('"p"');
        expect(spy).not.toHaveBeenCalled();
      });

      it('applies the default profile to a request that names none, leaving the request as it was', async () => {
        const spy = jest.spyOn(connectionTestRunner, 'runConnectionTest').mockResolvedValue(outcome);
        await service.testConnection({ baseUrl: 'https://api.example.com', authType: 'api_key', apiKey: 'k' });
        expect(spy).toHaveBeenCalledWith({ baseUrl: 'https://api.example.com', authType: 'api_key', apiKey: 'k' });
      });
    });

    describe('sync contract validation — a separate question from the connection test', () => {
      const result = { valid: true, code: 'VALID', message: 'ok', profile: { key: 'custom_pms', version: 1, name: 'Generic REST API' }, entities: [] } as const;
      const request = { providerKey: 'custom_pms', baseUrl: 'https://api.example.com', authType: 'api_key' as const, apiKey: 'sk-secret', entityTypes: [MappedEntityType.COMMUNITY], fieldMapping: { nm: 'name' } };

      beforeEach(() => contracts.validate.mockResolvedValue(result));
      afterEach(() => jest.restoreAllMocks());

      it('hands the connection as entered, the entities and the mapping to the validation — and the provider key beside it, never inside it', async () => {
        await expect(service.validateSyncContract(request, undefined, 7)).resolves.toEqual(result);

        expect(contracts.validate).toHaveBeenCalledWith({
          providerKey: 'custom_pms',
          connection: { baseUrl: 'https://api.example.com', authType: 'api_key', apiKey: 'sk-secret', apiKeyHeader: undefined, bearerToken: undefined, basicUsername: undefined, basicPassword: undefined },
          entityTypes: [MappedEntityType.COMMUNITY],
          fieldMapping: { nm: 'name' },
        });
      });

      it('validates against the default profile when no provider is named', async () => {
        await service.validateSyncContract({ baseUrl: 'https://api.example.com' }, undefined, 7);
        expect(contracts.validate).toHaveBeenCalledWith(expect.objectContaining({ providerKey: null }));
      });

      it('refuses a planned or unknown provider, and asks the provider for nothing', async () => {
        await expect(service.validateSyncContract({ ...request, providerKey: 'oracle_erp' })).rejects.toThrow(/is planned/);
        await expect(service.validateSyncContract({ ...request, providerKey: 'acme_pms' })).rejects.toThrow(/Unknown provider profile/);
        expect(contracts.validate).not.toHaveBeenCalled();
      });

      it('is for the connection access only — refused below the route as well', async () => {
        await expect(service.validateSyncContract(request, BUSINESS_ACCESS, 7)).rejects.toThrow(ForbiddenException);
        await expect(service.validateStoredSyncContract(5, {}, BUSINESS_ACCESS, 7)).rejects.toThrow(ForbiddenException);
        expect(contracts.validate).not.toHaveBeenCalled();
      });

      it('sends the provider ONE request when the same validation is asked for twice at once, and shares the cap with the connection test', async () => {
        let finish!: (value: typeof result) => void;
        contracts.validate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));

        const first = service.validateSyncContract(request, undefined, 7);
        const second = service.validateSyncContract({ ...request }, undefined, 7);
        expect(contracts.validate).toHaveBeenCalledTimes(1);
        finish(result);
        await expect(first).resolves.toEqual(result);
        await expect(second).resolves.toEqual(result);

        // distinct checks of either kind fill the same places; the next is refused (429), not queued
        contracts.validate.mockImplementation(() => new Promise(() => undefined));
        jest.spyOn(connectionTestRunner, 'runConnectionTest').mockImplementation(() => new Promise(() => undefined));
        for (let n = 0; n < 5; n++) void service.validateSyncContract({ ...request, apiKey: `k-${n}` }, undefined, 7);
        for (let n = 0; n < 5; n++) void service.testConnection({ baseUrl: 'https://api.example.com', apiKey: `t-${n}`, authType: 'api_key' }, undefined, 7);
        await expect(service.validateSyncContract({ ...request, apiKey: 'one-too-many' }, undefined, 7)).rejects.toThrow(HttpException);
      });

      describe('of a saved source', () => {
        const connection = { baseUrl: 'https://api.example.com/v1', authType: 'api_key', apiKey: 'sk-stored-secret' };
        const row = (patch: Record<string, unknown> = {}) => ({
          id: 5, sourceType: IntegrationSourceType.PMS, providerKey: 'custom_pms', profileVersion: 1, supportedEntities: ['communities', 'units'],
          fieldMapping: { entities: { communities: { nm: 'name' } } }, authConfigEncrypted: encryptSecret(JSON.stringify(connection)), ...patch,
        });

        it('validates with the stored connection, the source\u2019s own entities, provider, pinned version and mapping', async () => {
          sources.findOne.mockResolvedValue(row());

          await expect(service.validateStoredSyncContract(5, {}, undefined, 7)).resolves.toEqual(result);

          expect(contracts.validate).toHaveBeenCalledWith({
            providerKey: 'custom_pms', profileVersion: 1, connection, entityTypes: ['communities', 'units'], fieldMapping: { entities: { communities: { nm: 'name' } } },
          });
          expect(sources.findOne).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ authConfigEncrypted: true }) }));
        });

        it('checks a source that predates provider profiles (nothing pinned) against version 1 — the contract it was built against — not against the newest version', async () => {
          sources.findOne.mockResolvedValue(row({ profileVersion: null }));
          await service.validateStoredSyncContract(5, {}, undefined, 7);
          expect(contracts.validate).toHaveBeenCalledWith(expect.objectContaining({ providerKey: 'custom_pms', profileVersion: 1 }));

          sources.findOne.mockResolvedValue(row({ providerKey: null, profileVersion: null, sourceType: IntegrationSourceType.EPMS }));
          await service.validateStoredSyncContract(5, {}, undefined, 7);
          expect(contracts.validate).toHaveBeenLastCalledWith(expect.objectContaining({ providerKey: null, profileVersion: 1 }));
        });

        it('lets the caller narrow the entity types', async () => {
          sources.findOne.mockResolvedValue(row());
          await service.validateStoredSyncContract(5, { entityTypes: [MappedEntityType.UNIT] }, undefined, 7);
          expect(contracts.validate).toHaveBeenCalledWith(expect.objectContaining({ entityTypes: ['units'] }));
        });

        it('never returns the stored connection', async () => {
          sources.findOne.mockResolvedValue(row());
          const answer = await service.validateStoredSyncContract(5, {}, undefined, 7);
          expect(JSON.stringify(answer)).not.toContain('sk-stored-secret');
        });

        it('says so when there is no such source, no connection yet, or a provider that cannot run', async () => {
          sources.findOne.mockResolvedValue(null);
          await expect(service.validateStoredSyncContract(5, {}, undefined, 7)).rejects.toThrow(NotFoundException);

          sources.findOne.mockResolvedValue(row({ authConfigEncrypted: null }));
          await expect(service.validateStoredSyncContract(5, {}, undefined, 7)).rejects.toThrow(/connection \(base URL and credentials\) has not been entered/);

          sources.findOne.mockResolvedValue(row({ providerKey: 'sap_erp', sourceType: IntegrationSourceType.ERP, profileVersion: null }));
          await expect(service.validateStoredSyncContract(5, {}, undefined, 7)).rejects.toThrow(/is planned/);
          expect(contracts.validate).not.toHaveBeenCalled();
        });
      });
    });
  });
});
