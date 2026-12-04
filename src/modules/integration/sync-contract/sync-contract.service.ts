import { Injectable } from '@nestjs/common';
import { GenericRestAdapter, PageInspection } from '../adapters/generic-rest.adapter';
import { prepareConnectionTest } from '../connection-test/connection-test.config';
import { CONNECTION_TEST_CODE } from '../connection-test/connection-test.constants';
import { classifyNetworkError } from '../connection-test/connection-test.runner';
import { parseApiDefinitionSet } from '../api-definition/api-definition.parser';
import { withSourceDefinitions } from '../api-definition/api-definition.profile';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { REQUIRED_FIELDS_BY_ENTITY, SYNC_ORDER } from '../integration.constants';
import { definitionFor, previewRequest, RequestPreview } from '../adapters/profile-request';
import { API_STYLE, apiStyleSpec, readsAsTable, readsOnlyTables, suppliedEntityTypes } from '../provider-profile/api-styles';
import { ConnectorSettings, validateConnectorSettings } from '../provider-profile/connector-settings';
import { fieldMapperFor } from '../provider-profile/field-mapper';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { PROFILE_CONNECTOR, ProfileAuthMethod, ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import { EntityContractResult, SYNC_CONTRACT_CODE, SyncContractCode, SyncContractRequest, SyncContractResult, SyncRequestPreviewRequest, SyncRequestPreviewResult } from './sync-contract.types';

/** What a validation and a preview are both about: the provider, the entity types and how the system answers. */
type SubjectRequest = Pick<SyncContractRequest, 'providerKey' | 'profileVersion' | 'entityTypes' | 'connectorSettings'>;
type ProfileIdentity = SyncContractResult['profile'];

/** What a validation asks for and how long it may take. One small page per entity type is enough to read the structure; the whole validation is bounded so a slow provider cannot hold it for long. */
export const SYNC_CONTRACT_LIMITS = {
  pageSize: 5,
  totalBudgetMs: 30_000,
} as const;

const AUTH_WORDS: Record<ProfileAuthMethod, string> = {
  none: 'unauthenticated',
  api_key: 'API key',
  bearer: 'bearer token',
  basic: 'user name and password',
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** What a 404 means under a style that reads every entity type as a table (the Table-Based REST API), which asks for a separate address for each entity type (the Base URL followed by the table name). The contract's own sentence is kept as it always was. */
const TABLE_API_NOT_FOUND = "This entity's endpoint was not found (HTTP 404). The Table-Based REST API style asks for a separate address for each entity type (the Base URL followed by the table name); check the Base URL and the table name.";

/** What a 404 means for ONE entity type read as a table when the style reads other entity types another way (the contract for master data, lists for the meters): that list's own address is missing, not the whole API. */
const TABLE_ENDPOINT_NOT_FOUND = "This entity type's own address was not found (HTTP 404): it is read from the Base URL followed by its table name. Check that the system serves that address and the table name.";

/** What a 404 means for an entity type read through the source's own API definition: the path of THAT definition is wrong, or the system does not serve it. */
const DEFINITION_NOT_FOUND = "This entity's endpoint was not found (HTTP 404). Check the Base URL and the path in this entity's API definition.";

/** Said on an entity type of a table-based source when its address answers the contract pattern instead: the address is ONE endpoint that takes the entity type as a parameter, not one address per table. */
const CONTRACT_SUGGESTION = `This address answers the ${apiStyleSpec(API_STYLE.CCB_CONTRACT).label} pattern (one address that takes the entity type as a parameter), not a table-based one. Choose "${apiStyleSpec(API_STYLE.CCB_CONTRACT).label}" as the API style.`;

/**
 * SYNC CONTRACT VALIDATION (docs/PROVIDER_PROFILES.md) — does the endpoint a synchronization would actually call answer in the structure the sync reads?
 *
 * A SEPARATE question from the connection test (which only asks whether the endpoint can be reached and the authentication accepted): a health endpoint can be fine while the entity endpoint answers a
 * web page, a list without ids, or nothing at all. So this fetches ONE small page per entity type through the very code path a sync uses — the profile-driven request of `GenericRestAdapter`, behind the
 * same SSRF guard, read by the same parser — checks the structure (and whether the CCB fields a new record needs can be produced under the mapping the source uses), and WRITES NOTHING.
 *
 * It reports structure only: counts, the profile's own paths, CCB's own field names, and the NAMES of the first record's fields. Never a field value, a credential, a URL or any other part of what the
 * provider answered. It never throws for anything the provider or the configuration did: every outcome, a refusal of the SSRF guard included, is a result with a code.
 *
 * Which version of the profile is checked: a request that names one (a saved source: the version it is pinned to — version 1 for a legacy source) is checked against that version; a request that does
 * not (a source about to be registered) is checked against the newest.
 */
@Injectable()
export class SyncContractService {
  constructor(
    private readonly registry: ProviderProfileRegistry,
    private readonly adapter: GenericRestAdapter,
  ) {}

  async validate(input: SyncContractRequest): Promise<SyncContractResult> {
    const startedAt = Date.now();
    // Whatever the caller sent, this answers with a result: a request that is not even an object is one with nothing in it.
    const request: SyncContractRequest = isPlainObject(input) ? input : ({} as SyncContractRequest);
    const bound = this.bind(request, 'validate');
    if ('problem' in bound) return this.refuse(bound.identity, bound.problem);
    const { identity } = bound;
    // The API definitions the request carries (a source's own, or the ones an edit is about to save) are the requests that are checked — parsed and validated like any save.
    const laid = this.withDefinitions(bound.profile, request.definitions);
    if ('problem' in laid) return this.refuse(identity, laid.problem);
    const profile = laid.profile;

    // The connection first — the same checks the connection test makes of the Base URL and the credentials, so a person is told what is missing before anything is sent.
    const connection = isPlainObject(request.connection) ? request.connection : {};
    const prepared = prepareConnectionTest({
      baseUrl: connection.baseUrl,
      authType: connection.authType,
      apiKey: connection.apiKey,
      apiKeyHeader: connection.apiKeyHeader,
      bearerToken: connection.bearerToken,
      basicUsername: connection.basicUsername,
      basicPassword: connection.basicPassword,
    });
    if (!prepared.ok) return this.refuse(identity, prepared.message);
    if (!profile.auth.methods.includes(prepared.test.authType)) {
      return this.refuse(identity, `${profile.name} does not accept ${AUTH_WORDS[prepared.test.authType]} authentication.`);
    }

    // How the system answers (its API style): decides which entity types exist and which request each is read with. A request with unusable settings is a configuration problem, said as one.
    const subject = this.subjectOf(request, profile);
    if ('problem' in subject) return this.refuse(identity, subject.problem);
    const { settings, known, unknown } = subject;

    const entities: EntityContractResult[] = [];
    for (const type of known) entities.push(await this.checkEntity(profile, type, request, connection, startedAt, settings));
    for (const type of unknown) {
      // The name is the caller's own text, echoed so they can see which one it was: kept to something short and harmless.
      const name = String(type).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || '(unnamed)';
      entities.push(this.failure(name, '', SYNC_CONTRACT_CODE.CONFIGURATION_ERROR, 'This is not an entity type CCB synchronizes.'));
    }
    await this.suggestApiStyle(profile, request, connection, startedAt, settings, entities);

    const invalid = entities.filter((entity) => !entity.valid);
    const empty = entities.filter((entity) => entity.valid && entity.code === SYNC_CONTRACT_CODE.EMPTY_PAGE).length;
    const valid = invalid.length === 0;
    const suggested = entities.some((entity) => entity.suggestedApiStyle !== undefined);
    return {
      valid,
      code: valid ? 'VALID' : 'INVALID',
      message: valid
        ? `Every checked entity type answered in the structure the synchronization reads${empty > 0 ? ` (${empty} with an empty page, whose records could not be checked)` : ''}.`
        : `${invalid.length} of ${entities.length} entity ${plural(entities.length, 'type', 'types')} did not answer in the structure the synchronization reads: ${invalid.map((entity) => entity.entityType).join(', ')}.${suggested ? ` The same address answers the ${apiStyleSpec(API_STYLE.CCB_CONTRACT).label} pattern: choose it as the API style.` : ''}`,
      profile: identity,
      entities,
    };
  }

  /**
   * The requests a synchronization would send, listed BEFORE anything is sent — for the screen that says what a validation is going to check. Generated from the very definitions the sync executes
   * (`definitionFor`, under the same profile, the same API style and the same names the source states, resolved by the same `bind` / `subjectOf` a validation uses), so what is listed is what is asked: nothing is
   * written out anywhere else. Pure: no connection is needed, nothing is sent, nothing is stored. Like a validation it never throws for what a caller sent: every outcome is a result.
   */
  preview(input: SyncRequestPreviewRequest): SyncRequestPreviewResult {
    const request = (isPlainObject(input) ? input : {}) as SyncRequestPreviewRequest;
    const bound = this.bind(request, 'preview');
    if ('problem' in bound) return { profile: null, requests: [], unavailable: [], problem: bound.problem };
    const { identity } = bound;
    const laid = this.withDefinitions(bound.profile, request.definitions);
    if ('problem' in laid) return { profile: identity, requests: [], unavailable: [], problem: laid.problem };
    const profile = laid.profile;
    const subject = this.subjectOf(request, profile);
    if ('problem' in subject) return { profile: identity, requests: [], unavailable: [], problem: subject.problem };
    const { settings, known, unknown } = subject;

    const requests: RequestPreview[] = [];
    const unavailable: SyncRequestPreviewResult['unavailable'] = [];
    for (const type of known) {
      try {
        requests.push(previewRequest(type, definitionFor(type, profile, settings)));
      } catch (error) {
        unavailable.push({ entityType: type, message: error instanceof Error ? error.message : `${type} cannot be requested.` });
      }
    }
    for (const type of unknown) unavailable.push({ entityType: String(type).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40) || '(unnamed)', message: 'This is not an entity type CCB synchronizes.' });
    return { profile: identity, requests, unavailable, problem: null };
  }

  /**
   * The profile a request is about WITH the API definitions it carries laid over it (api-definition/): they are parsed and validated like any save — a definition that could not be saved is not checked or
   * listed — and become the entity types supplied and the requests sent. No definitions (absent, null or an empty list): the provider profile as it is.
   */
  private withDefinitions(profile: ProviderProfile, definitions: unknown): { profile: ProviderProfile } | { problem: string } {
    if (definitions === undefined || definitions === null || (Array.isArray(definitions) && definitions.length === 0)) return { profile };
    const parsed = parseApiDefinitionSet(definitions);
    if (!parsed.ok) return { problem: `The API definitions are not valid: ${parsed.problems[0]}` };
    return { profile: withSourceDefinitions(profile, parsed.definitions) };
  }

  /** Which provider profile a request is about, and whether it can be asked anything at all — decided once, for a validation and for a preview alike. */
  private bind(request: SubjectRequest, purpose: 'validate' | 'preview'): { problem: string; identity: ProfileIdentity } | { profile: ProviderProfile; identity: ProfileIdentity } {
    const nobody = { key: '', version: 0, name: '' };
    if (request.providerKey !== undefined && request.providerKey !== null && typeof request.providerKey !== 'string') return { problem: 'The provider key must be text.', identity: nobody };
    if (request.profileVersion !== undefined && request.profileVersion !== null && !Number.isInteger(request.profileVersion)) return { problem: 'The provider profile version must be a whole number.', identity: nobody };
    if (request.entityTypes !== undefined && request.entityTypes !== null && !Array.isArray(request.entityTypes)) return { problem: 'The entity types must be a list.', identity: nobody };

    const providerKey = request.providerKey ?? null;
    const resolved =
      request.profileVersion === undefined || request.profileVersion === null
        ? this.registry.forRegistration(providerKey)
        : this.registry.resolve({ providerKey, profileVersion: request.profileVersion });
    const profile = resolved.profile;
    const identity = { key: profile?.key ?? resolved.requestedKey ?? '', version: resolved.version ?? 0, name: profile?.name ?? resolved.requestedKey ?? '' };
    const verb = purpose === 'validate' ? 'validate' : 'preview';

    if (!profile || !resolved.executable) return { problem: resolved.message ?? `This provider cannot be synchronized, so there is nothing to ${verb}.`, identity };
    if (profile.connector !== PROFILE_CONNECTOR.GENERIC_REST) return { problem: `${profile.name} does not run on the REST connector, so there is no synchronization request to ${verb}.`, identity };
    return { profile, identity };
  }

  /** How the system answers (the settings, with their API style) and which entity types are asked about: those named, else everything the style supplies under the profile. */
  private subjectOf(request: SubjectRequest, profile: ProviderProfile): { problem: string } | { settings: ConnectorSettings | null; known: MappedEntityType[]; unknown: string[] } {
    const invalidSettings = validateConnectorSettings(request.connectorSettings);
    if (invalidSettings) return { problem: `The connector settings are not valid: ${invalidSettings}` };
    const settings = (isPlainObject(request.connectorSettings) ? request.connectorSettings : null) as ConnectorSettings | null;
    // under the source's own API definitions the entity types supplied are exactly those it defined; otherwise what its API style supplies under the provider profile
    const supplied = profile.sourceDefinitions ? SYNC_ORDER.filter((type) => profile.sourceDefinitions?.[type] !== undefined) : suppliedEntityTypes(apiStyleSpec(settings?.apiStyle), profile);
    const asked = request.entityTypes && request.entityTypes.length > 0 ? request.entityTypes : supplied;
    const known = SYNC_ORDER.filter((type) => asked.includes(type));
    const unknown = [...new Set(asked.filter((type) => !SYNC_ORDER.includes(type as MappedEntityType)))] as string[];
    if (known.length === 0 && unknown.length === 0) return { problem: 'Nothing to check: the provider profile supplies no entity types.' };
    return { settings, known, unknown };
  }

  /**
   * A Table API source asks for ONE ADDRESS PER TABLE ({Base URL}/communities). A system that answers everything from a single address — a serverless function, a custom API — has no such addresses (HTTP 404) or
   * answers with an envelope of its own instead of a list. When that is what happened, the profile's own request is asked ONCE for the first entity type that missed (the CCB contract: the Base URL itself, the
   * entity type as a parameter), through exactly the code path every other check uses (same request builder, same SSRF guard, same parser) and with the connection as entered. If THAT answers in the structure a sync
   * reads, the entity types that missed say so and name the API style that fits. At most one more GET; nothing is written, changed or stored, and no other API style is probed (a contract source never is).
   */
  private async suggestApiStyle(
    profile: ProviderProfile,
    request: SyncContractRequest,
    connection: Record<string, unknown>,
    startedAt: number,
    settings: ConnectorSettings | null,
    entities: EntityContractResult[],
  ): Promise<void> {
    // A source's own API definitions say what is asked: there is no API style to suggest instead.
    if (profile.sourceDefinitions) return;
    // Only a style that reads EVERY entity type as a table asks for one address per entity type throughout, so only there can a system that answers everything from ONE address be what is on the other end.
    if (!readsOnlyTables(apiStyleSpec(settings?.apiStyle))) return;
    const missed = entities.filter(
      (entity) =>
        !entity.valid &&
        (entity.code === SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND || (entity.code === SYNC_CONTRACT_CODE.INVALID_STRUCTURE && entity.checks.some((item) => item.id === 'records-list' && !item.ok))),
    );
    const probeType = missed.map((entity) => entity.entityType).find((type) => profile.entities[type] !== undefined);
    if (probeType === undefined) return;
    const probe = await this.checkEntity(profile, probeType, request, connection, startedAt, null);
    if (!probe.valid) return;
    for (const entity of missed) {
      entity.suggestedApiStyle = API_STYLE.CCB_CONTRACT;
      entity.message = `${entity.message} ${CONTRACT_SUGGESTION}`;
    }
  }

  private refuse(profile: SyncContractResult['profile'], message: string): SyncContractResult {
    return { valid: false, code: 'CONFIGURATION_ERROR', message, profile, entities: [] };
  }

  /** A result for an entity type nothing was fetched for. */
  private failure(type: string, testedRequest: string, code: SyncContractCode, message: string): EntityContractResult {
    return { entityType: type as MappedEntityType, valid: false, code, message, testedRequest, checks: [], sampleFieldNames: [], latencyMs: 0 };
  }

  private async checkEntity(
    profile: ProviderProfile,
    type: MappedEntityType,
    request: SyncContractRequest,
    connection: Record<string, unknown>,
    startedAt: number,
    settings: ConnectorSettings | null,
  ): Promise<EntityContractResult> {
    // The request a sync would send for this source — its API style and table / column names included — never the profile's alone.
    let definition: ProfileEntityDefinition;
    try {
      definition = definitionFor(type, profile, settings);
    } catch (error) {
      return this.failure(type, '', SYNC_CONTRACT_CODE.CONFIGURATION_ERROR, error instanceof Error ? error.message : `The provider profile "${profile.name}" does not supply ${type}.`);
    }
    const label = `${definition.method} ${definition.path || '/'}`;
    if (Date.now() - startedAt > SYNC_CONTRACT_LIMITS.totalBudgetMs) {
      return this.failure(type, label, SYNC_CONTRACT_CODE.TIMEOUT, 'Not checked: the time allowed for the whole validation ran out. Validate this entity on its own.');
    }

    // the whole mapping a sync would use for this entity type: the rename mapping and the field rules together
    const mapper = fieldMapperFor(type, request.fieldMapping, definition.defaultFieldMapping);
    let inspection: PageInspection;
    try {
      inspection = await this.adapter.inspectPage(
        { authConfig: connection, entityType: type, pageSize: SYNC_CONTRACT_LIMITS.pageSize, cursor: null, updatedSince: null, profile, settings },
        { mapping: mapper.rename, mapFields: (raw) => mapper.apply(raw).fields, requiredFields: REQUIRED_FIELDS_BY_ENTITY[type] },
      );
    } catch {
      // inspectPage reports instead of throwing; this is the guard against a bug, and it never says more than that something failed.
      return this.failure(type, label, SYNC_CONTRACT_CODE.CONNECTION_FAILED, 'The endpoint could not be checked.');
    }
    const style = apiStyleSpec(settings?.apiStyle);
    const notFound = profile.sourceDefinitions ? DEFINITION_NOT_FOUND : readsAsTable(style, type) ? (readsOnlyTables(style) ? TABLE_API_NOT_FOUND : TABLE_ENDPOINT_NOT_FOUND) : undefined;
    return this.toResult(type, inspection, label, notFound);
  }

  /** One page inspection as the result of its entity type: the code says what stopped it, or that it can be read. `notFound`: what a 404 means for an entity type read as a table (its own address below the Base URL). */
  private toResult(type: MappedEntityType, inspection: PageInspection, label: string, notFound?: string): EntityContractResult {
    const result = (valid: boolean, code: SyncContractCode, message: string): EntityContractResult => ({
      entityType: type,
      valid,
      code,
      message,
      ...(inspection.status !== undefined ? { statusCode: inspection.status } : {}),
      testedRequest: inspection.request || label,
      ...(inspection.recordCount !== undefined ? { recordCount: inspection.recordCount } : {}),
      checks: inspection.checks,
      sampleFieldNames: inspection.sampleFieldNames,
      ...(inspection.hasMore !== undefined ? { hasMore: inspection.hasMore } : {}),
      latencyMs: inspection.latencyMs,
    });

    if (inspection.configError) return result(false, SYNC_CONTRACT_CODE.CONFIGURATION_ERROR, inspection.configError);
    if (inspection.networkError !== undefined) {
      const failure = this.fromNetworkError(inspection.networkError);
      return result(false, failure.code, failure.message);
    }

    const status = inspection.status ?? 0;
    if (status < 200 || status >= 300) {
      if (status === 401 || status === 403) return result(false, SYNC_CONTRACT_CODE.AUTHENTICATION_FAILED, `The provider refused the configured credentials at this endpoint (HTTP ${status}).`);
      if (status === 404) return result(false, SYNC_CONTRACT_CODE.ENDPOINT_NOT_FOUND, notFound ?? "This entity's endpoint was not found (HTTP 404). Check the Base URL and the path the provider profile uses.");
      if (status >= 300 && status < 400) return result(false, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, `The endpoint redirected (HTTP ${status}). Redirects are never followed.`);
      if (status === 429) return result(false, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, 'The provider is limiting requests (HTTP 429). Wait a moment and validate again.');
      if (status >= 500) return result(false, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, `The provider reported a server error (HTTP ${status}).`);
      return result(false, SYNC_CONTRACT_CODE.UNEXPECTED_STATUS, `The endpoint answered HTTP ${status}, which is not a success status.`);
    }
    if (inspection.json === false) {
      return result(false, SYNC_CONTRACT_CODE.INVALID_JSON, 'The answer is not JSON (it may be a web page). The synchronization reads JSON.');
    }
    const failing = inspection.checks.find((check) => check.severity === 'error' && !check.ok);
    if (failing) return result(false, SYNC_CONTRACT_CODE.INVALID_STRUCTURE, failing.message);

    const warnings = inspection.checks.filter((check) => check.severity === 'warning' && !check.ok).length;
    const note = warnings > 0 ? ` ${warnings} ${plural(warnings, 'warning', 'warnings')} below.` : '';
    if (inspection.recordCount === 0) {
      // The warning of an empty page IS this sentence: no "warnings below" to add.
      return result(true, SYNC_CONTRACT_CODE.EMPTY_PAGE, 'The endpoint answered in the structure the synchronization reads, but the page holds no records, so the structure of a record could not be checked.');
    }
    return result(true, SYNC_CONTRACT_CODE.VALID, `The endpoint answered in the structure the synchronization reads (${inspection.recordCount} ${plural(inspection.recordCount ?? 0, 'record', 'records')} on the page).${note}`);
  }

  /** The SAME classifier the connection test uses, mapped onto this check's codes — plus the one failure only this fetch has: a page far bigger than the cap. */
  private fromNetworkError(error: unknown): { code: SyncContractCode; message: string } {
    if (error instanceof Error && error.message === 'The response was too large.') {
      return {
        code: SYNC_CONTRACT_CODE.INVALID_STRUCTURE,
        message: 'The answer is larger than the 5 MB a synchronization reads for one page: the provider ignores the page size, or answers with far more than a page.',
      };
    }
    const { code, message } = classifyNetworkError(error);
    switch (code) {
      case CONNECTION_TEST_CODE.BLOCKED:
        return { code: SYNC_CONTRACT_CODE.BLOCKED, message };
      case CONNECTION_TEST_CODE.HOST_UNREACHABLE:
        return { code: SYNC_CONTRACT_CODE.HOST_UNREACHABLE, message };
      case CONNECTION_TEST_CODE.TIMEOUT:
        // The connection test's sentence names its own limit; a page fetch has a shorter one.
        return { code: SYNC_CONTRACT_CODE.TIMEOUT, message: 'The provider did not respond in time.' };
      case CONNECTION_TEST_CODE.TLS_ERROR:
        return { code: SYNC_CONTRACT_CODE.TLS_ERROR, message };
      case CONNECTION_TEST_CODE.CONFIGURATION_ERROR:
      case CONNECTION_TEST_CODE.INVALID_URL:
      case CONNECTION_TEST_CODE.INVALID_ENDPOINT:
        return { code: SYNC_CONTRACT_CODE.CONFIGURATION_ERROR, message };
      default:
        return { code: SYNC_CONTRACT_CODE.CONNECTION_FAILED, message };
    }
  }
}
