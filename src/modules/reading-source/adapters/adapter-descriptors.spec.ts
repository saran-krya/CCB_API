import { MqttReadingAdapter } from './mqtt.adapter';
import { FieldDescriptor, ReadingSourceAdapter } from './reading-source-adapter.interface';
import { RestPullAdapter } from './rest-pull.adapter';
import { SftpReadingAdapter, SftpTransport, formatHostKeyFingerprint } from './sftp-reading.adapter';
import { WebhookReadingAdapter } from './webhook.adapter';

/**
 * What the "Add meter reading source" form is GENERATED from. Besides what a field is (label, type, whether it is a connection setting), a descriptor says where the form shows it:
 * by default, only when another field has a value (`showWhen`), or under "Advanced settings" (`advanced`). These pin that nobody can hide what has to be entered, that every condition
 * names a real field, and exactly what each source type asks for by default — the form for a normal business administrator.
 */

const adapters = (): ReadingSourceAdapter[] => [new SftpReadingAdapter(() => ({}) as never), new RestPullAdapter(), new WebhookReadingAdapter(), new MqttReadingAdapter(() => ({}) as never)];
const fieldsOf = (adapter: ReadingSourceAdapter): FieldDescriptor[] => [...adapter.describe().configFields, ...adapter.describe().secretFields];
const byDefault = (fields: FieldDescriptor[]): string[] => fields.filter((f) => !f.advanced && !f.showWhen).map((f) => f.name);

describe('the fields of a source type, and where the form shows them', () => {
  it.each(adapters().map((a) => [a.key, a] as const))('%s: every condition names a field of the same source type, and never the field itself', (_key, adapter) => {
    const names = new Set(fieldsOf(adapter).map((f) => f.name));
    for (const field of fieldsOf(adapter)) {
      if (!field.showWhen) continue;
      expect(names.has(field.showWhen.field)).toBe(true);
      expect(field.showWhen.field).not.toBe(field.name);
    }
  });

  it.each(adapters().map((a) => [a.key, a] as const))('%s: a field that must be entered is never folded into Advanced settings (it may be asked only while a method is chosen)', (_key, adapter) => {
    for (const field of fieldsOf(adapter).filter((f) => f.required)) expect(field.advanced).toBeFalsy();
  });

  it('a REST credential is required exactly while its authentication method is the chosen one', () => {
    const required = new RestPullAdapter().describe().secretFields.filter((f) => f.required).map((f) => [f.name, f.showWhen?.equals]);
    expect(required).toEqual([
      ['authType', undefined],
      ['apiKey', 'api_key'],
      ['bearerToken', 'bearer'],
      ['basicUsername', 'basic'],
      ['oauthTokenUrl', 'oauth2_client_credentials'],
      ['clientId', 'oauth2_client_credentials'],
      ['clientSecret', 'oauth2_client_credentials'],
    ]);
  });

  it('the authentication methods are offered in words, not as identifiers (the values the adapter reads are unchanged)', () => {
    const options = new RestPullAdapter().describe().secretFields.find((f) => f.name === 'authType')?.options;
    expect(options).toEqual([
      { value: 'none', label: 'None' },
      { value: 'api_key', label: 'API key' },
      { value: 'bearer', label: 'Bearer token' },
      { value: 'basic', label: 'Username and password' },
      { value: 'oauth2_client_credentials', label: 'OAuth 2.0 (client credentials)' },
    ]);
  });

  it('shows each source type only what it needs by default — the rest is behind a condition or in Advanced settings', () => {
    const [sftp, rest, webhook, mqtt] = adapters().map((a) => a.describe());
    expect(byDefault(sftp.configFields)).toEqual(['host', 'port', 'remotePath', 'hostKeyFingerprint']);
    expect(byDefault(sftp.secretFields)).toEqual(['username', 'password', 'privateKey', 'passphrase']);
    expect(byDefault(rest.configFields)).toEqual(['baseUrl']);
    expect(byDefault(rest.secretFields)).toEqual(['authType']);
    // a webhook has nothing to connect to: its security options are advanced and its secret is generated after it is registered
    expect(byDefault(webhook.configFields)).toEqual([]);
    expect(webhook.secretFields).toEqual([]);
    expect(byDefault(mqtt.configFields)).toEqual(['brokerUrl', 'topics']);
    expect(byDefault(mqtt.secretFields)).toEqual(['username', 'password']);
  });

  it('a REST source is asked only for the credentials of the authentication it uses', () => {
    const rest = new RestPullAdapter().describe();
    const asked = (authType: string) =>
      rest.secretFields.filter((f) => !f.showWhen || f.showWhen.equals === authType || (Array.isArray(f.showWhen.equals) && f.showWhen.equals.includes(authType))).map((f) => f.name);
    expect(asked('none')).toEqual(['authType']);
    expect(asked('api_key')).toEqual(['authType', 'apiKey', 'apiKeyHeader', 'apiKeyQueryParam']);
    expect(asked('bearer')).toEqual(['authType', 'bearerToken']);
    expect(asked('basic')).toEqual(['authType', 'basicUsername', 'basicPassword']);
    expect(asked('oauth2_client_credentials')).toEqual(['authType', 'oauthTokenUrl', 'clientId', 'clientSecret', 'scope']);
  });

  it('the options that only matter beside another are shown beside it only', () => {
    const rest = new RestPullAdapter().describe().configFields;
    expect(rest.find((f) => f.name === 'requestBody')?.showWhen).toEqual({ field: 'method', equals: 'POST' });
    expect(rest.find((f) => f.name === 'sinceFormat')?.showWhen).toEqual({ field: 'sinceParam', filled: true });
    expect(rest.find((f) => f.name === 'overlapMinutes')?.showWhen).toEqual({ field: 'sinceParam', filled: true });
    expect(new WebhookReadingAdapter().describe().configFields.find((f) => f.name === 'toleranceSeconds')?.showWhen).toEqual({ field: 'requireTimestamp', equals: true });
    expect(new SftpReadingAdapter(() => ({}) as never).describe().configFields.find((f) => f.name === 'archiveBase')?.showWhen).toEqual({ field: 'archive', notEquals: false });
  });

  it('what is a connection setting is exactly what it was: the split between the platform and the business administrator did not move', () => {
    const connection = (adapter: ReadingSourceAdapter) => adapter.describe().configFields.filter((f) => f.connection).map((f) => f.name);
    const [sftp, rest, webhook, mqtt] = adapters();
    expect(connection(sftp)).toEqual(['host', 'port', 'remotePath', 'archiveBase', 'hostKeyFingerprint']);
    expect(connection(rest)).toEqual(['baseUrl', 'method', 'queryParams', 'requestBody', 'headers']);
    expect(connection(webhook)).toEqual([]);
    expect(connection(mqtt)).toEqual(['brokerUrl', 'topics', 'clientId', 'rejectUnauthorized', 'caPem']);
  });
});

describe('a REST source with no authentication', () => {
  const rest = new RestPullAdapter();
  it('is valid with the method left at its default, named "none", or not named at all — the server never needs the form to have sent it', () => {
    expect(rest.validateConfig({ baseUrl: 'https://api.example.com/readings' }, {})).toEqual([]);
    expect(rest.validateConfig({ baseUrl: 'https://api.example.com/readings' }, { authType: 'none' })).toEqual([]);
  });
  it('still asks for the credentials of the method it does use', () => {
    expect(rest.validateConfig({ baseUrl: 'https://api.example.com/readings' }, { authType: 'api_key' }).map((i) => i.path)).toEqual(['auth.apiKey']);
    expect(rest.validateConfig({ baseUrl: 'https://api.example.com/readings' }, { authType: 'bearer' }).map((i) => i.path)).toEqual(['auth.bearerToken']);
  });
});

describe('an SFTP host key that is refused', () => {
  /** A server whose key does not match the pinned one: the connection is refused, after the key was seen. */
  class RefusingServer implements SftpTransport {
    constructor(private readonly presented: string | null, private readonly failure: Error) {}
    async connect() {
      throw this.failure;
    }
    async list() {
      return [];
    }
    async get(): Promise<Buffer> {
      return Buffer.alloc(0);
    }
    async mkdir() {}
    async rename() {}
    async end() {}
    observedHostKey() {
      return this.presented;
    }
  }
  const config = { host: '203.0.113.9', port: 22, remotePath: '/in' };
  const auth = { username: 'u', password: 'p' };
  const context = (over: Record<string, unknown>) => ({ source: { id: 1, code: 's', name: 's', timezone: 'Asia/Dubai', isLegacy: false }, config: { ...config, ...over }, auth, allowlist: [], mapping: null, checkpoint: null, now: () => new Date() });

  // the wording of the refusal differs between the library layers; the real ssh2 client says "Host denied (verification failed)"
  it.each(['Host key verification failed', 'getConnection: Host denied (verification failed)'])('names the key the server DID present, so a key that was rotated on purpose can be checked and pinned again ("%s")', async (wording) => {
    const presented = 'ef'.repeat(32);
    const adapter = new SftpReadingAdapter(() => new RefusingServer(presented, new Error(wording)));
    await expect(adapter.testConnection(context({ hostKeyFingerprint: 'ab'.repeat(32) }))).rejects.toMatchObject({
      kind: 'config',
      message: expect.stringContaining(`The server presented ${formatHostKeyFingerprint(presented)}.`),
    });
  });

  it('says nothing extra when no key was pinned or the server presented none (the refusal is then about something else)', async () => {
    const unpinned = new SftpReadingAdapter(() => new RefusingServer('ef'.repeat(32), new Error('Host key verification failed')));
    await expect(unpinned.testConnection(context({}))).rejects.not.toMatchObject({ message: expect.stringContaining('The server presented') });
    const silent = new SftpReadingAdapter(() => new RefusingServer(null, new Error('Host key verification failed')));
    await expect(silent.testConnection(context({ hostKeyFingerprint: 'ab'.repeat(32) }))).rejects.not.toMatchObject({ message: expect.stringContaining('The server presented') });
  });

  it('a refused password is still a refused password: no key is named and the kind stays "auth" (never retried)', async () => {
    const adapter = new SftpReadingAdapter(() => new RefusingServer('ef'.repeat(32), Object.assign(new Error('All configured authentication methods failed'), { level: 'client-authentication' })));
    const attempt = adapter.testConnection(context({ hostKeyFingerprint: 'ef'.repeat(32) }));
    await expect(attempt).rejects.toMatchObject({ kind: 'auth' });
    await expect(attempt).rejects.not.toMatchObject({ message: expect.stringContaining('The server presented') });
  });
});
