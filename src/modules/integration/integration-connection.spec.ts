import { authTypeOf, connectionDetailsOf, fillBlankSecrets, MASKED_HEADER_VALUE, mergeStoredConnection, unmaskHeaders } from './integration-connection';

// Fake values only: nothing here is a real key, host or account.
const stored = {
  baseUrl: 'https://project.example.test/rest/v1',
  authType: 'api_key',
  apiKey: 'SECRET-KEY-1',
  apiKeyHeader: 'apikey',
  bearerToken: 'SECRET-TOKEN-1',
  connectionTest: {
    testEndpoint: '/communities?select=*&limit=1',
    method: 'GET',
    expectedStatusCodes: [200, 206],
    headers: { Accept: 'application/json', 'X-Api-Token': 'SECRET-HEADER-1', 'X-Tenant': 'north' },
  },
};

describe('the view of a stored connection (what an edit screen may be shown)', () => {
  it('returns every non-secret value and says which secrets are stored — never a secret', () => {
    const details = connectionDetailsOf(stored)!;
    expect(details).toMatchObject({
      baseUrl: 'https://project.example.test/rest/v1',
      authType: 'api_key',
      apiKeyHeader: 'apikey',
      secrets: { apiKey: true, bearerToken: true, basicPassword: false },
      test: { endpoint: '/communities?select=*&limit=1', method: 'GET', expectedStatusCodes: [200, 206], body: null },
    });
    expect(JSON.stringify(details)).not.toMatch(/SECRET-KEY-1|SECRET-TOKEN-1|SECRET-HEADER-1/);
  });

  it('masks the value of a header whose name looks like a credential and shows the others', () => {
    expect(connectionDetailsOf(stored)!.test.headers).toEqual({ Accept: 'application/json', 'X-Api-Token': MASKED_HEADER_VALUE, 'X-Tenant': 'north' });
  });

  it('reads a bearer, a basic and a no-authentication connection', () => {
    expect(connectionDetailsOf({ baseUrl: 'https://a.example.test', authType: 'bearer', bearerToken: 't' })).toMatchObject({ authType: 'bearer', secrets: { apiKey: false, bearerToken: true, basicPassword: false } });
    const basic = connectionDetailsOf({ baseUrl: 'https://a.example.test', authType: 'basic', basicUsername: 'svc', basicPassword: 'pw' })!;
    expect(basic).toMatchObject({ authType: 'basic', basicUsername: 'svc', secrets: { basicPassword: true } });
    expect(JSON.stringify(basic)).not.toContain('"pw"');
    expect(connectionDetailsOf({ baseUrl: 'https://a.example.test' })).toMatchObject({ authType: 'none', secrets: { apiKey: false, bearerToken: false, basicPassword: false }, test: { method: 'GET', headers: null, expectedStatusCodes: null } });
  });

  it('is null when nothing is stored, and tolerates a stored value that is not a connection', () => {
    expect(connectionDetailsOf(null)).toBeNull();
    expect(connectionDetailsOf('nope')).toBeNull();
    expect(authTypeOf({ authType: 'oauth2' })).toBe('none');
  });

  it('does not report a secret that belongs to another method (a key left over under bearer is not stored for it)', () => {
    expect(connectionDetailsOf({ baseUrl: 'https://a.example.test', authType: 'bearer', apiKey: 'left-over', bearerToken: 't' })!.secrets).toEqual({ apiKey: false, bearerToken: true, basicPassword: false });
  });
});

describe('completing a submitted connection with the stored one', () => {
  it('keeps the stored key and access token when the submitted ones are blank and the method is unchanged', () => {
    expect(fillBlankSecrets(stored, { authType: 'api_key', apiKey: '', bearerToken: undefined })).toEqual({ apiKey: 'SECRET-KEY-1', bearerToken: 'SECRET-TOKEN-1' });
    expect(fillBlankSecrets(stored, { authType: 'api_key', apiKey: '   ' })).toMatchObject({ apiKey: 'SECRET-KEY-1' });
  });

  it('never replaces a secret the person typed', () => {
    expect(fillBlankSecrets(stored, { authType: 'api_key', apiKey: 'NEW-KEY', bearerToken: 'NEW-TOKEN' })).toEqual({});
  });

  it('fills nothing when the method changed — a key never travels into another method', () => {
    expect(fillBlankSecrets(stored, { authType: 'bearer' })).toEqual({});
    expect(fillBlankSecrets({ authType: 'bearer', bearerToken: 't' }, { authType: 'api_key' })).toEqual({});
    expect(fillBlankSecrets({ authType: 'basic', basicPassword: 'pw' }, { authType: 'none' })).toEqual({});
  });

  it('fills the password of an unchanged basic connection, and nothing when nothing is stored', () => {
    expect(fillBlankSecrets({ authType: 'basic', basicUsername: 'svc', basicPassword: 'pw' }, { authType: 'basic', basicUsername: 'svc' })).toEqual({ basicPassword: 'pw' });
    expect(fillBlankSecrets(null, { authType: 'api_key' })).toEqual({});
  });

  it('restores a masked header from the stored one, whatever the case of its name', () => {
    expect(unmaskHeaders(stored, { Accept: 'application/json', 'x-api-token': MASKED_HEADER_VALUE })).toEqual({ headers: { Accept: 'application/json', 'x-api-token': 'SECRET-HEADER-1' } });
  });

  it('reports a masked header that has nothing stored behind it instead of sending the mask', () => {
    const result = unmaskHeaders(stored, { 'X-Other-Token': MASKED_HEADER_VALUE });
    expect(result.headers).toBeUndefined();
    expect(result.problem).toMatch(/X-Other-Token/);
  });

  it('merges a whole submitted connection: blanks are filled, everything else is what was submitted (a removed header stays removed)', () => {
    const submitted = {
      baseUrl: 'https://project.example.test/rest/v2',
      authType: 'api_key',
      apiKeyHeader: 'apikey',
      connectionTest: { testEndpoint: '/other', headers: { 'X-Api-Token': MASKED_HEADER_VALUE } },
    };
    const { config, problem } = mergeStoredConnection(stored, submitted);
    expect(problem).toBeUndefined();
    expect(config).toMatchObject({ baseUrl: 'https://project.example.test/rest/v2', apiKey: 'SECRET-KEY-1', bearerToken: 'SECRET-TOKEN-1' });
    expect(config.connectionTest).toEqual({ testEndpoint: '/other', headers: { 'X-Api-Token': 'SECRET-HEADER-1' } });
    expect(submitted).not.toHaveProperty('apiKey'); // the submitted object is never mutated
  });

  it('keeps nothing of the old test definition that the submission left out', () => {
    const { config } = mergeStoredConnection(stored, { baseUrl: 'https://project.example.test/rest/v1', authType: 'api_key', apiKeyHeader: 'apikey' });
    expect(config).not.toHaveProperty('connectionTest');
    expect(config).toMatchObject({ apiKey: 'SECRET-KEY-1' });
  });

  it('reports the unrestorable header instead of saving a mask', () => {
    const { problem } = mergeStoredConnection(null, { baseUrl: 'https://a.example.test', authType: 'none', connectionTest: { headers: { Authorization: MASKED_HEADER_VALUE } } });
    expect(problem).toMatch(/Authorization/);
  });
});
