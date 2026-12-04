import { GenericRestAdapter, PageInspection } from '../adapters/generic-rest.adapter';
import { SafeTargetError } from '../../../common/utils/connection-test.util';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { REQUIRED_FIELDS_BY_ENTITY } from '../integration.constants';
import { BUILT_IN_PROVIDER_PROFILES, ccbContractEntity } from '../provider-profile/built-in-profiles';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { PROFILE_CONNECTOR, PROFILE_STATUS, ProviderProfile } from '../provider-profile/provider-profile.types';
import { SyncContractService, SYNC_CONTRACT_LIMITS } from './sync-contract.service';
import { ContractCheck, SYNC_CONTRACT_CODE, SyncContractRequest } from './sync-contract.types';

// The service's own logic — which profile, which connection, which entity types, and how each page report becomes a result. The adapter is a double (its request/answer behaviour is proven in the adapter
// specs and, end to end over real sockets, in profile-sync.e2e.spec.ts); the registry and the network-error classifier are the real ones.
const inspectPage = jest.fn();
const adapter = { inspectPage } as unknown as GenericRestAdapter;

const check = (id: string, ok = true, severity: ContractCheck['severity'] = 'error', message = `${id} message`): ContractCheck => ({ id, severity, ok, message });
const inspection = (patch: Partial<PageInspection> = {}): PageInspection => ({
  request: 'GET /pms',
  latencyMs: 12,
  status: 200,
  json: true,
  checks: [check('status'), check('json'), check('records-list'), check('record-id')],
  recordCount: 2,
  hasMore: false,
  sampleFieldNames: ['name', 'communityCode'],
  ...patch,
});

const connection = { baseUrl: 'https://api.example.com/pms', authType: 'api_key', apiKey: 'sk-live-SECRET-KEY' };
const request = (patch: Partial<SyncContractRequest> = {}): SyncContractRequest => ({ providerKey: 'custom_pms', connection, ...patch });

const withProfiles = (...extra: ProviderProfile[]): SyncContractService => new SyncContractService(new ProviderProfileRegistry([...BUILT_IN_PROVIDER_PROFILES, ...extra]), adapter);
const service = (): SyncContractService => withProfiles();

const acme = (version: number, entities: Array<MappedEntityType>, patch: Partial<ProviderProfile> = {}): ProviderProfile => ({
  key: 'acme_pms',
  version,
  name: 'Acme PMS',
  description: 'A test profile.',
  sourceType: IntegrationSourceType.PMS,
  connector: PROFILE_CONNECTOR.GENERIC_REST,
  status: PROFILE_STATUS.TEMPLATE,
  listed: true,
  logo: 'pms',
  auth: { methods: ['none', 'api_key', 'bearer', 'basic'], default: 'none' },
  connectionTest: {},
  syncDirections: ['inbound'],
  webhook: true,
  entities: Object.fromEntries(entities.map((type) => [type, ccbContractEntity()])),
  defaults: {},
  ...patch,
});

describe('SyncContractService.validate', () => {
  beforeEach(() => {
    inspectPage.mockReset();
    inspectPage.mockResolvedValue(inspection());
  });

  describe('a provider that cannot be validated is a result, not an exception', () => {
    it.each([
      ['Salesforce', 'salesforce_crm', /planned: no connector exists/],
      ['SAP', 'sap_erp', /planned/],
      ['Oracle', 'oracle_erp', /planned/],
      ['an unknown provider', 'made_up_provider', /Unknown provider profile "made_up_provider"/],
    ])('%s', async (_label, providerKey, message) => {
      const result = await service().validate(request({ providerKey }));

      expect(result).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR', entities: [] });
      expect(result.message).toMatch(message);
      expect(inspectPage).not.toHaveBeenCalled();
    });

    it('names the provider it was asked about', async () => {
      expect((await service().validate(request({ providerKey: 'sap_erp' }))).profile).toEqual({ key: 'sap_erp', version: 1, name: 'SAP' });
      expect((await service().validate(request({ providerKey: 'nope' }))).profile).toEqual({ key: 'nope', version: 1, name: 'nope' });
    });

    it('refuses a provider that does not run on the REST connector (the test source)', async () => {
      const result = await service().validate(request({ providerKey: 'internal_test_mock' }));
      expect(result).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR' });
      expect(result.message).toBe('Test source (mock) does not run on the REST connector, so there is no synchronization request to validate.');
      expect(inspectPage).not.toHaveBeenCalled();
    });

    it('refuses a provider version the registry does not hold', async () => {
      const result = await service().validate(request({ providerKey: 'custom_pms', profileVersion: 9 }));
      expect(result.message).toBe('Provider profile "Generic REST API" has no version 9.');
      expect(inspectPage).not.toHaveBeenCalled();
    });

    it('tells a request that is not what it should be what is wrong with it', async () => {
      expect((await service().validate({ providerKey: 42 } as never)).message).toBe('The provider key must be text.');
      expect((await service().validate({ providerKey: 'custom_pms', profileVersion: '1' } as never)).message).toBe('The provider profile version must be a whole number.');
      expect((await service().validate({ providerKey: 'custom_pms', connection, entityTypes: 'units' } as never)).message).toBe('The entity types must be a list.');
      expect((await service().validate(null as never)).message).toMatch(/Enter the Base URL/);
      expect(inspectPage).not.toHaveBeenCalled();
    });

    it('never throws, whatever it is given', async () => {
      const garbage: unknown[] = [
        undefined,
        null,
        'text',
        42,
        [],
        {},
        { connection: null },
        { connection: 'text' },
        { connection: [] },
        { providerKey: 42, connection },
        { providerKey: {}, connection },
        { providerKey: 'custom_pms', connection, entityTypes: 'units' },
        { providerKey: 'custom_pms', connection: { baseUrl: {} } },
        { providerKey: 'custom_pms', connection, profileVersion: '1' },
        { providerKey: 'custom_pms', connection, profileVersion: 1.5 },
        { providerKey: 'custom_pms', connection, entityTypes: {} },
      ];
      for (const input of garbage) {
        const run = service().validate(input as SyncContractRequest);
        await expect(run).resolves.toMatchObject({ valid: false });
      }
    });
  });

  describe('the connection is checked first, with the connection test’s own rules', () => {
    it.each([
      ['no Base URL', { authType: 'none' }, /Enter the Base URL/],
      ['a Base URL that is not an address', { baseUrl: 'api.example.com', authType: 'none' }, /not a valid address/],
      ['a Base URL with a space in it', { baseUrl: 'not a url', authType: 'none' }, /must not contain spaces/],
      ['an address with another scheme', { baseUrl: 'ftp://files.example.com', authType: 'none' }, /Only http:\/\/ and https:\/\//],
      ['credentials in the address', { baseUrl: 'https://user:pw@api.example.com', authType: 'none' }, /Remove the user name and password/],
      ['an API key method without a key', { baseUrl: 'https://api.example.com', authType: 'api_key' }, /Enter the API key/],
      ['a bearer method without a token', { baseUrl: 'https://api.example.com', authType: 'bearer' }, /Enter the bearer token/],
      ['an unknown method', { baseUrl: 'https://api.example.com', authType: 'oauth2' }, /Unknown authentication method/],
    ])('%s is a configuration error, and nothing is sent', async (_label, bad, message) => {
      const result = await service().validate(request({ connection: bad }));

      expect(result).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR', entities: [] });
      expect(result.message).toMatch(message);
      expect(inspectPage).not.toHaveBeenCalled();
    });

    it('allows a query string on the Base URL — no endpoint is joined below it', async () => {
      await service().validate(request({ connection: { baseUrl: 'https://api.example.com/rest/v1?select=id', authType: 'none' }, entityTypes: [MappedEntityType.COMMUNITY] }));
      expect(inspectPage).toHaveBeenCalledTimes(1);
    });

    it('refuses an authentication method the provider does not accept', async () => {
      const bearerOnly = acme(1, [MappedEntityType.COMMUNITY], { auth: { methods: ['bearer'], default: 'bearer' } });
      const result = await withProfiles(bearerOnly).validate(request({ providerKey: 'acme_pms', connection }));

      expect(result).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR' });
      expect(result.message).toBe('Acme PMS does not accept API key authentication.');
      expect(inspectPage).not.toHaveBeenCalled();

      await expect(withProfiles(bearerOnly).validate(request({ providerKey: 'acme_pms', connection: { baseUrl: 'https://api.example.com', authType: 'bearer', bearerToken: 't' } }))).resolves.toMatchObject({ valid: true });
      expect((await withProfiles(bearerOnly).validate(request({ providerKey: 'acme_pms', connection: { baseUrl: 'https://api.example.com' } }))).message).toBe('Acme PMS does not accept unauthenticated authentication.');
    });
  });

  describe('which entity types are checked', () => {
    const ask = async (entityTypes?: MappedEntityType[], providerKey = 'custom_pms') => {
      const result = await service().validate(request({ providerKey, entityTypes }));
      return result.entities.map((entity) => entity.entityType);
    };

    it('every one the provider supplies, in synchronization order, when none are named', async () => {
      expect(await ask()).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER]);
      expect(await ask([])).toHaveLength(5);
    });

    it('only the ones named, again in synchronization order and once each', async () => {
      expect(await ask([MappedEntityType.UNIT, MappedEntityType.COMMUNITY, MappedEntityType.UNIT])).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.UNIT]);
    });

    it('flags an entity type the provider does not supply, without asking anything for it', async () => {
      const result = await withProfiles(acme(1, [MappedEntityType.COMMUNITY])).validate(request({ providerKey: 'acme_pms', entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.UNIT] }));

      expect(result.entities.map((entity) => [entity.entityType, entity.valid, entity.code])).toEqual([
        [MappedEntityType.COMMUNITY, true, SYNC_CONTRACT_CODE.VALID],
        [MappedEntityType.UNIT, false, SYNC_CONTRACT_CODE.CONFIGURATION_ERROR],
      ]);
      expect(result.entities[1].message).toBe('The provider profile "Acme PMS" does not supply units.');
      expect(inspectPage).toHaveBeenCalledTimes(1);
    });

    it('flags a name that is no entity type at all', async () => {
      const result = await service().validate(request({ entityTypes: ['made_up' as MappedEntityType, MappedEntityType.COMMUNITY] }));
      expect(result.entities.map((entity) => entity.entityType)).toEqual([MappedEntityType.COMMUNITY, 'made_up']);
      expect(result.entities[1]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.CONFIGURATION_ERROR, message: 'This is not an entity type CCB synchronizes.' });
    });

    it('shows a name that is no entity type only as something short and harmless', async () => {
      const long = `${'x'.repeat(200)}<script>alert(1)</script>`;
      const result = await service().validate(request({ entityTypes: [long as MappedEntityType, {} as unknown as MappedEntityType, '<>()' as MappedEntityType] }));

      expect(result.entities.map((entity) => entity.entityType)).toEqual(['x'.repeat(40), 'objectObject', '(unnamed)']);
      expect(result.entities.every((entity) => !entity.valid && entity.code === SYNC_CONTRACT_CODE.CONFIGURATION_ERROR)).toBe(true);
    });

    it('has nothing to check for a provider that supplies nothing (a registry cannot hold one — this is the guard behind it)', async () => {
      const empty = { ...acme(1, [MappedEntityType.COMMUNITY]), entities: {} } as ProviderProfile;
      const stub = { forRegistration: () => ({ profile: empty, requestedKey: 'acme_pms', version: 1, executable: true, refusal: null, message: null, legacy: false }), resolve: jest.fn() };
      const result = await new SyncContractService(stub as unknown as ProviderProfileRegistry, adapter).validate(request({ providerKey: 'acme_pms' }));

      expect(result).toMatchObject({ valid: false, code: 'CONFIGURATION_ERROR', message: 'Nothing to check: the provider profile supplies no entity types.', entities: [] });
      expect(inspectPage).not.toHaveBeenCalled();
    });
  });

  describe('what each page is asked with', () => {
    it('one small page, no cursor, no updatedSince, the profile, and the mapping the source will use', async () => {
      const fieldMapping = { default: { shared: 'description' }, entities: { communities: { nm: 'name', cd: 'communityCode' } } };

      await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.UNIT], fieldMapping }));

      expect(inspectPage).toHaveBeenCalledTimes(2);
      const [community, communityOptions] = inspectPage.mock.calls[0];
      expect(community).toMatchObject({ authConfig: connection, entityType: MappedEntityType.COMMUNITY, pageSize: SYNC_CONTRACT_LIMITS.pageSize, cursor: null, updatedSince: null });
      expect(community.profile.key).toBe('custom_pms');
      // `mapFields` is the WHOLE mapping a sync applies to a record (the rename mapping and the field rules together); `mapping` stays the rename part
      expect(communityOptions).toEqual({ mapping: { shared: 'description', nm: 'name', cd: 'communityCode' }, mapFields: expect.any(Function), requiredFields: REQUIRED_FIELDS_BY_ENTITY[MappedEntityType.COMMUNITY] });
      expect(inspectPage.mock.calls[1][1]).toEqual({ mapping: { shared: 'description' }, mapFields: expect.any(Function), requiredFields: REQUIRED_FIELDS_BY_ENTITY[MappedEntityType.UNIT] });
    });

    it('a legacy flat mapping reads for every entity type, and the profile’s defaults sit under the source’s own', async () => {
      const profile = acme(1, [MappedEntityType.COMMUNITY]);
      (profile.entities[MappedEntityType.COMMUNITY] as { defaultFieldMapping?: Record<string, string> }).defaultFieldMapping = { cname: 'name', ccode: 'communityCode' };

      await withProfiles(profile).validate(request({ providerKey: 'acme_pms', fieldMapping: { ccode: 'description' } }));

      expect(inspectPage.mock.calls[0][1].mapping).toEqual({ cname: 'name', ccode: 'description' });
    });

    it('sends the connection as it is — the credentials reach the adapter, and nothing else does', async () => {
      await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY] }));
      expect(inspectPage.mock.calls[0][0].authConfig).toBe(connection);
    });
  });

  describe('which version of the profile', () => {
    const v1 = acme(1, [MappedEntityType.COMMUNITY]);
    const v2 = acme(2, [MappedEntityType.COMMUNITY, MappedEntityType.UNIT]);

    it('a request that names none is a source about to be registered: the newest', async () => {
      const result = await withProfiles(v1, v2).validate(request({ providerKey: 'acme_pms' }));
      expect(result.profile).toEqual({ key: 'acme_pms', version: 2, name: 'Acme PMS' });
      expect(result.entities.map((entity) => entity.entityType)).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.UNIT]);
    });

    it('a request that names one is a saved source: that version, however many came after', async () => {
      const result = await withProfiles(v1, v2).validate(request({ providerKey: 'acme_pms', profileVersion: 1 }));
      expect(result.profile).toEqual({ key: 'acme_pms', version: 1, name: 'Acme PMS' });
      expect(result.entities.map((entity) => entity.entityType)).toEqual([MappedEntityType.COMMUNITY]);
    });

    it('no provider named is the default profile', async () => {
      const result = await service().validate({ connection: { baseUrl: 'https://api.example.com', authType: 'none' } });
      expect(result.profile).toEqual({ key: 'generic_rest_api', version: 1, name: 'Generic REST API' });
      expect(result.entities).toHaveLength(5);
    });
  });

  describe('what a page report becomes', () => {
    const one = async (page: PageInspection) => {
      inspectPage.mockResolvedValue(page);
      const result = await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY] }));
      return { result, entity: result.entities[0] };
    };

    it('VALID: it can be read, and says how many records it held', async () => {
      const { result, entity } = await one(inspection());

      expect(entity).toMatchObject({
        entityType: MappedEntityType.COMMUNITY,
        valid: true,
        code: SYNC_CONTRACT_CODE.VALID,
        statusCode: 200,
        testedRequest: 'GET /pms',
        recordCount: 2,
        hasMore: false,
        sampleFieldNames: ['name', 'communityCode'],
        latencyMs: 12,
      });
      expect(entity.message).toBe('The endpoint answered in the structure the synchronization reads (2 records on the page).');
      expect(entity.checks).toHaveLength(4);
      expect(result).toMatchObject({ valid: true, code: 'VALID', profile: { key: 'custom_pms', version: 1, name: 'Generic REST API' } });
      expect(result.message).toBe('Every checked entity type answered in the structure the synchronization reads.');
    });

    it('says "1 record" for one, and points at the warnings there are', async () => {
      const { entity } = await one(inspection({ recordCount: 1, checks: [check('status'), check('parent-id', false, 'warning'), check('updated-at', false, 'warning')] }));
      expect(entity.valid).toBe(true);
      expect(entity.message).toBe('The endpoint answered in the structure the synchronization reads (1 record on the page). 2 warnings below.');
    });

    it('EMPTY_PAGE is valid — the structure is right, there is just no record to check it against', async () => {
      const { result, entity } = await one(inspection({ recordCount: 0, sampleFieldNames: [] }));
      expect(entity).toMatchObject({ valid: true, code: SYNC_CONTRACT_CODE.EMPTY_PAGE, recordCount: 0 });
      expect(entity.message).toMatch(/holds no records, so the structure of a record could not be checked/);
      expect(result.valid).toBe(true);
      expect(result.message).toBe('Every checked entity type answered in the structure the synchronization reads (1 with an empty page, whose records could not be checked).');
    });

    it('INVALID_STRUCTURE: the first failing error check says why', async () => {
      const { result, entity } = await one(
        inspection({ checks: [check('status'), check('json'), check('records-list'), check('record-id', false, 'error', '2 of 5 sampled records have no text or number id at "id".'), check('record-fields', false, 'error', 'later')] }),
      );
      expect(entity).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE, message: '2 of 5 sampled records have no text or number id at "id".' });
      expect(result).toMatchObject({ valid: false, code: 'INVALID' });
      expect(result.message).toBe('1 of 1 entity type did not answer in the structure the synchronization reads: communities.');
    });

    it('a failing WARNING does not make an entity invalid', async () => {
      const { entity } = await one(inspection({ checks: [check('status'), check('required-fields', false, 'warning')] }));
      expect(entity).toMatchObject({ valid: true, code: SYNC_CONTRACT_CODE.VALID });
    });

    it('INVALID_JSON: it is not JSON (a web page)', async () => {
      const { entity } = await one(inspection({ json: false, checks: [check('status'), check('json', false)], recordCount: undefined, sampleFieldNames: [] }));
      expect(entity).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_JSON });
      expect(entity.message).toBe('The answer is not JSON (it may be a web page). The synchronization reads JSON.');
      expect(entity).not.toHaveProperty('recordCount');
    });

    it.each([
      [401, SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED, 'The provider refused the configured credentials at this endpoint (HTTP 401).'],
      [403, SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED, 'The provider refused the configured credentials at this endpoint (HTTP 403).'],
      [404, SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND, "This entity's endpoint was not found (HTTP 404). Check the Base URL and the path the provider profile uses."],
      [301, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The endpoint redirected (HTTP 301). Redirects are never followed.'],
      [302, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The endpoint redirected (HTTP 302). Redirects are never followed.'],
      [429, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The provider is limiting requests (HTTP 429). Wait a moment and validate again.'],
      [500, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The provider reported a server error (HTTP 500).'],
      [503, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The provider reported a server error (HTTP 503).'],
      [400, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The endpoint answered HTTP 400, which is not a success status.'],
      [199, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The endpoint answered HTTP 199, which is not a success status.'],
    ])('HTTP %i is %s', async (status, code, message) => {
      const { entity } = await one(inspection({ status, json: undefined, checks: [check('status', false)], recordCount: undefined, sampleFieldNames: [] }));
      expect(entity).toMatchObject({ valid: false, code, message, statusCode: status });
    });

    it('CONFIGURATION_ERROR: the request could not be built', async () => {
      const { entity } = await one({ request: '', latencyMs: 0, configError: 'This source has no base URL configured — set one in its connection settings.', checks: [], sampleFieldNames: [] });
      expect(entity).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.CONFIGURATION_ERROR, message: 'This source has no base URL configured — set one in its connection settings.', testedRequest: 'GET /' });
    });

    it('words every failure of the network layer the way the connection test does', async () => {
      const raised = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error('raw detail 10.1.2.3 SECRET-KEY'), { code, ...extra });
      const failure = async (networkError: unknown) => (await one({ request: 'GET /pms', latencyMs: 4, networkError, checks: [], sampleFieldNames: [] })).entity;

      expect(await failure(new SafeTargetError('BLOCKED', 'This address is not reachable from here.'))).toMatchObject({ code: SYNC_CONTRACT_CODE.BLOCKED, valid: false });
      expect((await failure(new SafeTargetError('BLOCKED', 'x'))).message).toMatch(/Loopback, private-network, link-local and cloud-metadata addresses are blocked/);
      expect(await failure(new SafeTargetError('UNRESOLVED', 'x'))).toMatchObject({ code: SYNC_CONTRACT_CODE.HOST_UNREACHABLE });
      expect(await failure(raised('ENOTFOUND'))).toMatchObject({ code: SYNC_CONTRACT_CODE.HOST_UNREACHABLE });
      expect(await failure(raised('ECONNREFUSED'))).toMatchObject({ code: SYNC_CONTRACT_CODE.CONNECTION_FAILED });
      expect(await failure(raised('ECONNRESET'))).toMatchObject({ code: SYNC_CONTRACT_CODE.CONNECTION_FAILED });
      expect(await failure(raised('CERT_HAS_EXPIRED'))).toMatchObject({ code: SYNC_CONTRACT_CODE.TLS_ERROR });
      expect(await failure(raised('DEPTH_ZERO_SELF_SIGNED_CERT'))).toMatchObject({ code: SYNC_CONTRACT_CODE.TLS_ERROR });
      expect(await failure(raised('EPROTO'))).toMatchObject({ code: SYNC_CONTRACT_CODE.TLS_ERROR });
      expect(await failure(raised('ERR_INVALID_CHAR'))).toMatchObject({ code: SYNC_CONTRACT_CODE.CONFIGURATION_ERROR });
      expect(await failure(new Error('anything else'))).toMatchObject({ code: SYNC_CONTRACT_CODE.CONNECTION_FAILED, message: 'The connection to the provider failed.' });
      expect(await failure('a string')).toMatchObject({ code: SYNC_CONTRACT_CODE.CONNECTION_FAILED });
      for (const error of [raised('ECONNREFUSED'), raised('CERT_HAS_EXPIRED'), new Error('anything else')]) {
        expect(JSON.stringify(await failure(error))).not.toMatch(/10\.1\.2\.3|SECRET-KEY|raw detail/);
      }
    });

    it('TIMEOUT does not quote the connection test’s limit — a page has its own', async () => {
      const timeout = Object.assign(new Error('timeout'), { name: 'AbortError' });
      const { entity } = await one({ request: 'GET /pms', latencyMs: 5000, networkError: timeout, checks: [], sampleFieldNames: [] });
      expect(entity).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.TIMEOUT, message: 'The provider did not respond in time.', latencyMs: 5000 });
    });

    it('a page far larger than the cap is a structure problem of the provider, not a connection failure', async () => {
      const { entity } = await one({ request: 'GET /pms', latencyMs: 900, networkError: new Error('The response was too large.'), checks: [], sampleFieldNames: [] });
      expect(entity).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE });
      expect(entity.message).toMatch(/larger than the 5 MB a synchronization reads for one page/);
    });

    it('an adapter that throws (it should not) is "could not be checked", never an exception, never its message', async () => {
      inspectPage.mockRejectedValue(new Error('internal detail SECRET'));
      const result = await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY] }));
      expect(result.entities[0]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.CONNECTION_FAILED, message: 'The endpoint could not be checked.' });
      expect(JSON.stringify(result)).not.toContain('SECRET');
    });
  });

  describe('several entity types', () => {
    it('one failing does not stop the others, and the result says which', async () => {
      inspectPage
        .mockResolvedValueOnce(inspection())
        .mockResolvedValueOnce(inspection({ status: 404, json: undefined, checks: [check('status', false)], recordCount: undefined, sampleFieldNames: [] }))
        .mockResolvedValueOnce(inspection({ recordCount: 0, sampleFieldNames: [] }));

      const result = await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT] }));

      expect(inspectPage).toHaveBeenCalledTimes(3);
      expect(result.entities.map((entity) => [entity.entityType, entity.valid, entity.code])).toEqual([
        [MappedEntityType.COMMUNITY, true, SYNC_CONTRACT_CODE.VALID],
        [MappedEntityType.PROPERTY, false, SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND],
        [MappedEntityType.UNIT, true, SYNC_CONTRACT_CODE.EMPTY_PAGE],
      ]);
      expect(result).toMatchObject({ valid: false, code: 'INVALID', message: '1 of 3 entity types did not answer in the structure the synchronization reads: properties.' });
    });

    it('asks one entity type at a time, in order', async () => {
      const order: string[] = [];
      let running = 0;
      let overlapped = false;
      inspectPage.mockImplementation(async (params: { entityType: string }) => {
        running += 1;
        overlapped ||= running > 1;
        order.push(params.entityType);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running -= 1;
        return inspection();
      });

      await service().validate(request());

      expect(overlapped).toBe(false);
      expect(order).toEqual([MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER]);
    });

    it('stops asking when the time allowed for the whole validation has run out, and says which were not checked', async () => {
      const now = jest.spyOn(Date, 'now');
      let clock = 0;
      now.mockImplementation(() => clock);
      inspectPage.mockImplementation(async () => {
        clock += SYNC_CONTRACT_LIMITS.totalBudgetMs / 2 + 1;
        return inspection();
      });
      try {
        const result = await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER] }));

        expect(inspectPage).toHaveBeenCalledTimes(2);
        expect(result.entities.map((entity) => entity.code)).toEqual([SYNC_CONTRACT_CODE.VALID, SYNC_CONTRACT_CODE.VALID, SYNC_CONTRACT_CODE.TIMEOUT, SYNC_CONTRACT_CODE.TIMEOUT]);
        expect(result.entities[2]).toMatchObject({ valid: false, testedRequest: 'GET /', message: 'Not checked: the time allowed for the whole validation ran out. Validate this entity on its own.' });
        expect(result.valid).toBe(false);
      } finally {
        now.mockRestore();
      }
    });
  });

  describe('a Table API source whose address is ONE endpoint (the request of the wrong API style)', () => {
    const TABLE = { apiStyle: 'table_based' };
    const TYPES = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT];
    const TABLE_NOT_FOUND =
      "This entity's endpoint was not found (HTTP 404). The Table-Based REST API style asks for a separate address for each entity type (the Base URL followed by the table name); check the Base URL and the table name.";
    const SUGGESTION = 'This address answers the Generic REST API pattern (one address that takes the entity type as a parameter), not a table-based one. Choose "Generic REST API" as the API style.';
    const notFound = (): PageInspection => inspection({ status: 404, json: undefined, checks: [check('status', false)], recordCount: undefined, sampleFieldNames: [] });

    it('says what the Table API asked for when nothing answers it — and, when the profile\'s own request fails too, suggests nothing', async () => {
      inspectPage.mockResolvedValue(notFound());

      const result = await service().validate(request({ connectorSettings: TABLE, entityTypes: TYPES }));

      expect(inspectPage).toHaveBeenCalledTimes(4); // one table request per entity type, then ONE probe of the profile's own request
      expect(result.entities.map((entity) => entity.message)).toEqual([TABLE_NOT_FOUND, TABLE_NOT_FOUND, TABLE_NOT_FOUND]);
      expect(result.entities.some((entity) => entity.suggestedApiStyle !== undefined)).toBe(false);
      expect(result.message).toBe('3 of 3 entity types did not answer in the structure the synchronization reads: communities, properties, units.');
    });

    it('suggests the CCB contract when the profile\'s own request answers at that address — on every entity type that missed — asked once, with the connection as entered', async () => {
      inspectPage
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(inspection({ request: 'GET /pms' })); // the probe: the CCB contract

      const result = await service().validate(request({ connectorSettings: TABLE, entityTypes: TYPES }));

      expect(inspectPage).toHaveBeenCalledTimes(4);
      const probe = inspectPage.mock.calls[3][0];
      expect(probe).toMatchObject({ entityType: MappedEntityType.COMMUNITY, settings: null, pageSize: SYNC_CONTRACT_LIMITS.pageSize });
      expect(probe.authConfig).toBe(connection);
      for (const entity of result.entities) {
        expect(entity).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND, suggestedApiStyle: 'ccb_contract', message: `${TABLE_NOT_FOUND} ${SUGGESTION}` });
      }
      expect(result).toMatchObject({
        valid: false,
        code: 'INVALID',
        message: '3 of 3 entity types did not answer in the structure the synchronization reads: communities, properties, units. The same address answers the Generic REST API pattern: choose it as the API style.',
      });
    });

    it('annotates only the entity types that missed; one that answered stays as it is', async () => {
      inspectPage
        .mockResolvedValueOnce(inspection())
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(inspection({ recordCount: 0, sampleFieldNames: [] }))
        .mockResolvedValueOnce(inspection());

      const result = await service().validate(request({ connectorSettings: TABLE, entityTypes: TYPES }));

      expect(inspectPage).toHaveBeenCalledTimes(4);
      expect(inspectPage.mock.calls[3][0].entityType).toBe(MappedEntityType.PROPERTY); // the first entity type that missed
      expect(result.entities.map((entity) => entity.suggestedApiStyle)).toEqual([undefined, 'ccb_contract', undefined]);
    });

    it('treats an answer that is not a list (an envelope of its own) as a miss too', async () => {
      inspectPage
        .mockResolvedValueOnce(inspection({ checks: [check('status'), check('json'), check('records-list', false)], recordCount: undefined, sampleFieldNames: [] }))
        .mockResolvedValueOnce(inspection());

      const result = await service().validate(request({ connectorSettings: TABLE, entityTypes: [MappedEntityType.COMMUNITY] }));

      expect(inspectPage).toHaveBeenCalledTimes(2);
      expect(result.entities[0]).toMatchObject({ valid: false, code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE, suggestedApiStyle: 'ccb_contract' });
    });

    it('does not probe when the Table API answers, or when the failure is not a miss (a refused key says so, as it always did)', async () => {
      inspectPage.mockResolvedValueOnce(inspection()).mockResolvedValueOnce(inspection({ status: 401, json: undefined, checks: [check('status', false)], recordCount: undefined, sampleFieldNames: [] }));

      const result = await service().validate(request({ connectorSettings: TABLE, entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY] }));

      expect(inspectPage).toHaveBeenCalledTimes(2);
      expect(result.entities.every((entity) => entity.suggestedApiStyle === undefined)).toBe(true);
      expect(result.entities[1]).toMatchObject({ code: SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED });
    });

    it('never probes a source that already speaks the CCB contract: its 404 keeps its own sentence', async () => {
      inspectPage.mockResolvedValue(notFound());

      const result = await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY] }));

      expect(inspectPage).toHaveBeenCalledTimes(1);
      expect(result.entities[0]).toMatchObject({ code: SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND, message: "This entity's endpoint was not found (HTTP 404). Check the Base URL and the path the provider profile uses." });
      expect(result.entities[0].suggestedApiStyle).toBeUndefined();
    });
  });

  it('puts no credential, URL or provider text in anything it returns', async () => {
    inspectPage.mockResolvedValueOnce(inspection({ networkError: Object.assign(new Error('connect to https://api.example.com/pms?apikey=sk-live-SECRET-KEY failed'), { code: 'ECONNREFUSED' }), checks: [], status: undefined, recordCount: undefined }));
    inspectPage.mockResolvedValueOnce(inspection({ status: 401, json: undefined, checks: [check('status', false)], recordCount: undefined, sampleFieldNames: [] }));
    inspectPage.mockResolvedValueOnce(inspection());

    const result = await service().validate(request({ entityTypes: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT] }));

    expect(JSON.stringify(result)).not.toMatch(/sk-live|SECRET|apikey|api\.example\.com/);
  });
});
