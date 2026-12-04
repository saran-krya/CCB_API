import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { definitionFor } from '../adapters/profile-request';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import {
  ACCEPTED_API_STYLE_IDS,
  API_STYLE,
  API_STYLE_KEYS,
  API_STYLE_KEYS_TEXT,
  API_STYLES,
  apiStyleSpec,
  canonicalApiStyleId,
  connectionTestDefaults,
  isApiStyleKey,
  LEGACY_API_STYLE_IDS,
  notSuppliedMessage,
  notSuppliedSyncMessage,
} from './api-styles';
import { BUILT_IN_PROVIDER_PROFILES } from './built-in-profiles';
import { ConnectorSettings, effectiveApiStyle, publicConnectorSettings, validateConnectorSettings, withStoredApiStyle, withStyleAuthDefaults } from './connector-settings';
import { describeApiStyles, toDescriptor } from './provider-profile.descriptor';
import { ProviderProfile } from './provider-profile.types';

/**
 * PROVIDER NEUTRALITY. CCB connects to a client-provided REST API, never to a particular database technology: what the integration says about itself — to the web, in its messages, in its documentation
 * of the contract — names communication PATTERNS, and what the engine does is decided by metadata, not by whose technology sits behind an address. These specs hold that line:
 *   - the public surfaces carry no vendor or technology name;
 *   - the engine's own source carries none either (a static scan — the only place the old identifier is named is the legacy alias that keeps stored configurations working);
 *   - a configuration stored under that old identifier behaves EXACTLY as it always did and is never rewritten.
 */
const VENDOR = /supabase|postgres|postgrest|pgrst/i;
const GENERIC = BUILT_IN_PROVIDER_PROFILES.find((profile) => profile.key === 'generic_rest_api') as ProviderProfile;
const ALL_FIVE = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER];

describe('what the integration tells the outside world is provider-neutral', () => {
  it('offers three API styles, named by the communication pattern they describe', () => {
    expect(API_STYLE_KEYS).toEqual(['ccb_contract', 'table_based', 'contract_and_tables']);
    expect(describeApiStyles(GENERIC).map((style) => style.label)).toEqual(['Generic REST API', 'Table-Based REST API', 'Custom API Contract']);
    for (const style of describeApiStyles(GENERIC)) expect(style.description.length).toBeGreaterThan(40);
  });

  it('the descriptor of every provider — the public API response the wizard is drawn from — names no vendor and no database technology', () => {
    const everything = JSON.stringify(BUILT_IN_PROVIDER_PROFILES.map((profile) => toDescriptor(profile)));
    expect(everything).not.toMatch(VENDOR);
    // and the identifiers it sends for the styles are the public ones
    expect(describeApiStyles(GENERIC).map((style) => style.key)).toEqual([...API_STYLE_KEYS]);
  });

  it('the style registry — labels, descriptions, messages, the key header — names no vendor', () => {
    const registry = JSON.stringify(API_STYLES.map((style) => ({ ...style, entities: style.entities === 'profile' ? 'profile' : Object.keys(style.entities) })));
    expect(registry).not.toMatch(VENDOR);
    expect(API_STYLE_KEYS_TEXT).not.toMatch(VENDOR);
  });

  it('every message about a style, a table or an entity type that cannot be asked names none', () => {
    const messages: string[] = [];
    for (const style of API_STYLES) {
      for (const type of ALL_FIVE) messages.push(notSuppliedMessage(style, type, { name: 'Acme', entities: {} }), notSuppliedSyncMessage(style, [type], { name: 'Acme', entities: {} }));
    }
    for (const settings of [
      { apiStyle: 'graphql' },
      { entities: { units: { table: 'units' } } },
      { apiStyle: 'contract_and_tables', entities: { communities: { table: 'communities' } } },
      { apiStyle: 'table_based', entities: { units: { table: 'units; drop' } } },
      { apiStyle: 'table_based', entities: { units: { orderBy: 'id;desc' } } },
    ]) {
      messages.push(validateConnectorSettings(settings) ?? '');
    }
    expect(messages.filter(Boolean).length).toBeGreaterThan(10);
    for (const message of messages) expect(message).not.toMatch(VENDOR);
  });

  it('authentication metadata is generic: a style may name the header its key travels in and whether a token may travel beside it — nothing else — and the methods are the engine’s own', () => {
    for (const style of describeApiStyles(GENERIC)) {
      if (style.auth) {
        expect(Object.keys(style.auth).sort()).toEqual(['alsoBearer', 'apiKeyHeader']);
        expect(style.auth.apiKeyHeader).toMatch(/^[A-Za-z][A-Za-z0-9-]*$/);
      }
    }
    expect(toDescriptor(GENERIC).auth.methods).toEqual(['none', 'api_key', 'bearer', 'basic']);
    // the key header of a style reaches the request the same way for every style that names one
    const keyed = { authType: 'api_key', apiKey: 'k' };
    expect(withStyleAuthDefaults(keyed, { apiStyle: API_STYLE.TABLE_BASED })).toEqual({ ...keyed, apiKeyHeader: 'apikey' });
    expect(withStyleAuthDefaults(keyed, { apiStyle: API_STYLE.CONTRACT_AND_TABLES })).toEqual({ ...keyed, apiKeyHeader: 'apikey' });
    expect(withStyleAuthDefaults(keyed, { apiStyle: API_STYLE.CCB_CONTRACT })).toBe(keyed);
  });
});

describe('the identifier a style was stored under before it had a neutral one — internal compatibility only', () => {
  const LEGACY = 'postgrest';

  it('is understood as the style it always meant, accepted wherever a style is named, and never offered', () => {
    expect(LEGACY_API_STYLE_IDS).toEqual({ [LEGACY]: API_STYLE.TABLE_BASED });
    expect(canonicalApiStyleId(LEGACY)).toBe(API_STYLE.TABLE_BASED);
    expect(apiStyleSpec(LEGACY)).toBe(apiStyleSpec(API_STYLE.TABLE_BASED));
    expect(effectiveApiStyle({ apiStyle: LEGACY as never })).toBe(API_STYLE.TABLE_BASED);
    expect(isApiStyleKey(LEGACY)).toBe(true);
    expect(ACCEPTED_API_STYLE_IDS).toEqual([...API_STYLE_KEYS, LEGACY]);
    expect(API_STYLE_KEYS).not.toContain(LEGACY);
    // nothing inherited from Object is an alias
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) expect(canonicalApiStyleId(name)).toBeUndefined();
    expect(apiStyleSpec('constructor').key).toBe(API_STYLE.CCB_CONTRACT);
  });

  it('is a valid stored configuration, and the answer to an unknown style names the public identifiers only', () => {
    expect(validateConnectorSettings({ apiStyle: LEGACY, entities: { units: { table: 'units', idField: 'id' } } })).toBeUndefined();
    expect(validateConnectorSettings({ apiStyle: 'graphql' })).toBe('The API style must be "ccb_contract", "table_based" or "contract_and_tables".');
  });

  it('is read EXACTLY as the public identifier is: every entity type is asked the same request, the key goes in the same header, the test asks the same', () => {
    const stored = { apiStyle: LEGACY as never } as ConnectorSettings;
    const current: ConnectorSettings = { apiStyle: API_STYLE.TABLE_BASED };
    for (const type of ALL_FIVE) expect(definitionFor(type, GENERIC, stored)).toEqual(definitionFor(type, GENERIC, current));
    const own = { entities: { units: { table: 'flats', orderBy: 'number.asc', updatedAtField: 'modified_at' } } };
    expect(definitionFor(MappedEntityType.UNIT, GENERIC, { ...stored, ...own })).toEqual(definitionFor(MappedEntityType.UNIT, GENERIC, { ...current, ...own }));
    const keyed = { authType: 'api_key', apiKey: 'k' };
    expect(withStyleAuthDefaults(keyed, stored)).toEqual(withStyleAuthDefaults(keyed, current));
    expect(connectionTestDefaults(apiStyleSpec(LEGACY), GENERIC)).toEqual(connectionTestDefaults(apiStyleSpec(API_STYLE.TABLE_BASED), GENERIC));
  });

  it('is never rewritten while the source stays on its style; a new source, or a changed style, is written with the public identifier', () => {
    const stored = { apiStyle: LEGACY as never } as ConnectorSettings;
    expect(withStoredApiStyle({ apiStyle: API_STYLE.TABLE_BASED, pageSize: 50 }, stored)).toEqual({ apiStyle: LEGACY, pageSize: 50 });
    expect(withStoredApiStyle({ apiStyle: LEGACY }, stored)).toEqual({ apiStyle: LEGACY });
    expect(withStoredApiStyle({ apiStyle: LEGACY }, null)).toEqual({ apiStyle: API_STYLE.TABLE_BASED });
    expect(withStoredApiStyle({ apiStyle: API_STYLE.CONTRACT_AND_TABLES }, stored)).toEqual({ apiStyle: API_STYLE.CONTRACT_AND_TABLES });
    // nothing to say about a style: nothing is added; an unknown value is left for the validator to refuse
    expect(withStoredApiStyle({ pageSize: 50 }, stored)).toEqual({ pageSize: 50 });
    expect(withStoredApiStyle(null, stored)).toBeNull();
    expect(withStoredApiStyle({ apiStyle: 'graphql' }, stored)).toEqual({ apiStyle: 'graphql' });
  });

  it('is reported under the public identifier — a copy: the stored value is never touched', () => {
    const stored = Object.freeze({ apiStyle: LEGACY as never, pageSize: 50 }) as ConnectorSettings;
    expect(publicConnectorSettings(stored)).toEqual({ apiStyle: API_STYLE.TABLE_BASED, pageSize: 50 });
    expect(stored.apiStyle).toBe(LEGACY);
    // a public identifier, no style, an unknown style and nothing at all are returned as they are
    const current: ConnectorSettings = { apiStyle: API_STYLE.CONTRACT_AND_TABLES };
    expect(publicConnectorSettings(current)).toBe(current);
    expect(publicConnectorSettings({ pageSize: 50 })).toEqual({ pageSize: 50 });
    expect(publicConnectorSettings({ apiStyle: 'graphql' as never })).toEqual({ apiStyle: 'graphql' });
    expect(publicConnectorSettings(null)).toBeNull();
    expect(publicConnectorSettings(undefined)).toBeNull();
  });
});

describe('the engine’s own source names no vendor and no database technology — metadata decides, not conditionals', () => {
  const integration = join(__dirname, '..');
  /** The non-spec TypeScript files of a folder (not its subfolders: the test doubles under `testing/` are not the engine). */
  const filesIn = (...folder: string[]): string[] =>
    readdirSync(join(integration, ...folder), { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts'))
      .map((entry) => join(integration, ...folder, entry.name));

  const scanned = [
    ...filesIn('adapters'),
    ...filesIn('connection-test'),
    ...filesIn('sync-contract'),
    ...filesIn('discovery'),
    ...filesIn('sync'),
    ...filesIn('dto'),
    ...filesIn('.'),
    ...filesIn('provider-profile').filter((file) => !file.endsWith('api-styles.ts')),
    join(integration, '..', '..', 'common', 'utils', 'connection-test.util.ts'),
  ];

  it('scans the engine, the request builder and parser, the connection test, the contract validation, the DTOs and the format strategies', () => {
    expect(scanned.length).toBeGreaterThan(40);
    expect(scanned.some((file) => file.endsWith('profile-request.ts'))).toBe(true);
    expect(scanned.some((file) => file.endsWith('table-format.ts'))).toBe(true);
    expect(scanned.some((file) => file.endsWith('generic-rest.adapter.ts'))).toBe(true);
  });

  it.each(scanned.map((file) => [file.slice(join(integration, '..', '..').length + 1), file] as const))('%s', (_name, file) => {
    const offending = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((line, index) => ({ line, number: index + 1 }))
      .filter(({ line }) => VENDOR.test(line));
    expect(offending).toEqual([]);
  });

  it('the one place the old identifier is named is the legacy alias of the style registry', () => {
    const lines = readFileSync(join(integration, 'provider-profile', 'api-styles.ts'), 'utf8')
      .split(/\r?\n/)
      .filter((line) => VENDOR.test(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('LEGACY_API_STYLE_IDS');
  });
});
