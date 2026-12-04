import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { decryptSecret, encryptSecret } from '../../common/utils/encryption.util';
import { generateSecureToken } from '../../common/utils/secure-token.util';
import { buildApiDefinitionMetadata } from './api-definition/api-definition.metadata';
import { parseApiDefinitionSet } from './api-definition/api-definition.parser';
import { ApiDefinitionService } from './api-definition/api-definition.service';
import type { ApiDefinitionMetadata, ApiDefinitionsView, ParsedApiDefinitions } from './api-definition/api-definition.types';
import { validateSavedConnectionTest } from './connection-test/connection-test.config';
import { CONNECTION_TEST_AUTHENTICATION, CONNECTION_TEST_BUSY_MESSAGE, CONNECTION_TEST_CODE, CONNECTION_TEST_LIMITS } from './connection-test/connection-test.constants';
import { runConnectionTest } from './connection-test/connection-test.runner';
import { SaveApiDefinitionsDto } from './dto/api-definition.dto';
import {
  CreateIntegrationSourceDto,
  IntegrationSourceResponseDto,
  PreviewSyncRequestsDto,
  RegenerateWebhookSecretResponseDto,
  TestConnectionDto,
  TestConnectionResultDto,
  UpdateIntegrationSourceDto,
  ValidateStoredSyncContractDto,
  ValidateSyncContractDto,
} from './dto/integration-source.dto';
import type { EntityDiscoveryResult } from './discovery/entity-discovery';
import { EntityDiscoveryService } from './discovery/entity-discovery.service';
import type { DiscoverEntitiesDto } from './discovery/discover-entities.dto';
import { INGESTION_METHOD, IntegrationSource, IntegrationSourceType } from './entities/integration-source.entity';
import { EntitySourceMapping, MappedEntityType } from './entities/entity-source-mapping.entity';
import { SyncExecution } from './entities/sync-execution.entity';
import { ConnectionDetails, connectionDetailsOf, fillBlankSecrets, mergeStoredConnection, unmaskHeaders } from './integration-connection';
import { changedBusinessFields, FULL_ACCESS, hasBaseUrl, IntegrationAccess, requiresConnection, visibleError } from './integration-source-access';
import { INTEGRATION_ACCESS_MESSAGE, OWNABLE_FIELDS_BY_ENTITY, SyncDirection } from './integration.constants';
import { apiStyleSpec, connectionTestDefaults, readOf, suppliesText } from './provider-profile/api-styles';
import { ConnectorSettings, effectiveApiStyle, publicConnectorSettings, validateConnectorSettings, withStoredApiStyle, withStyleAuthDefaults } from './provider-profile/connector-settings';
import { validateStoredFieldMapping } from './provider-profile/field-mapping';
import { CATEGORY_LABEL } from './provider-profile/provider-profile.constants';
import { ProviderProfileRegistry } from './provider-profile/provider-profile.registry';
import { PROFILE_CONNECTOR, ProfileAuthMethod, ProviderProfile, ResolvedProfile } from './provider-profile/provider-profile.types';
import { validateFileImportSettings } from './file-import/file-import.layout';
import { SyncContractService } from './sync-contract/sync-contract.service';
import { SyncContractRequest, SyncContractResult, SyncRequestPreviewResult } from './sync-contract/sync-contract.types';
import { currentOwnershipRules, currentStoredFieldMapping } from './sync/legacy-field-names';
import { computeNextScheduledSync } from './sync/sync-orchestrator.service';

/** The one seeded, non-deletable, always-enabled source every existing Community/Property/Unit
 *  row implicitly belongs to (it has no row in entity_source_mappings — see that entity's own doc comment). */
export const INTERNAL_MANUAL_SOURCE_CODE = 'INTERNAL_MANUAL';

/** What the stored (encrypted) columns say about a source's connection, without any value leaving this service. */
interface SecretState {
  hasAuth: boolean;
  hasWebhook: boolean;
  hasBaseUrl: boolean;
  /** The stored connection without its secrets — only worked out where it is asked for (one source read by the connection access). `undefined`: not asked for. */
  details?: ConnectionDetails | null;
}

/**
 * The registry of integration sources, split by responsibility (docs/INTEGRATION_RESPONSIBILITIES.md). Every method that reads or writes a source takes the caller's `access`
 * (integration-source-access.ts), worked out once per request by the controller from the live permission set; it defaults to FULL_ACCESS only for internal callers that did their own
 * check. The rules, enforced here and not only on the route:
 *   - the CONNECTION (`authConfig`: base URL and credentials, one encrypted blob; the webhook secret; connection tests) is the platform administrator's and, with it, that of whoever has
 *     full access to the integration part (INTEGRATION_SOURCE_MANAGE) — any other caller is refused (403, naming the setting, never a value) and is never shown it;
 *   - everything else is the business administrator's — a platform-only caller changes none of it (403), except switching a source OFF, and is shown the registered list only;
 *   - a source is switched ON only once its connection is complete, and only by the business.
 */
@Injectable()
export class IntegrationSourceService implements OnModuleInit {
  /** The connection tests and sync-contract validations running right now, by request: a second identical request from the same caller joins the running one instead of sending the provider another
   *  (see singleFlight). */
  private readonly testsInFlight = new Map<string, Promise<unknown>>();

  constructor(
    @InjectRepository(IntegrationSource)
    private readonly sources: Repository<IntegrationSource>,
    private readonly audit: AuditService,
    private readonly profiles: ProviderProfileRegistry,
    private readonly contracts: SyncContractService,
    // The API definitions a source saves for itself (api-definition/). Optional: without the service nothing about definitions can be saved, and every source runs on its provider profile and API style.
    @Optional() private readonly apiDefinitions?: ApiDefinitionService,
    // Entity discovery (discovery/): asks an API which data it offers. Optional: without the service no data type is discovered and they are all added by hand.
    @Optional() private readonly entityDiscovery?: EntityDiscoveryService,
  ) {}

  /** Idempotent, same convention as EmailTemplateService.onModuleInit / PModule-SubModule's
   *  ensureCriticalDefaults(): only ever CREATES the row if its code is missing, never touches an existing
   *  one's other fields. */
  async onModuleInit(): Promise<void> {
    const existing = await this.sources.findOne({ where: { code: INTERNAL_MANUAL_SOURCE_CODE } });
    if (existing) return;

    await this.sources.save(
      this.sources.create({
        name: 'Manual (CCB Admin)',
        code: INTERNAL_MANUAL_SOURCE_CODE,
        sourceType: IntegrationSourceType.INTERNAL_MANUAL,
        enabled: true,
        isSystem: true,
      }),
    );
  }

  /** The real, enforced safeguard behind "CCB-owned operational fields, cooling service information, meter
   *  configuration and billing data must not be overwritten by external master-data synchronization" — see
   *  OWNABLE_FIELDS_BY_ENTITY's own doc comment. Rejects the whole request if ANY entry names a field outside
   *  the allow-list, rather than silently dropping just that field (a silently-narrowed save would look like
   *  it worked).
   *
   *  Three states are kept apart, and a save never turns one into another: an entity LEFT OUT has no choice (the source may own every field it may), an entity with an EMPTY LIST was given none (it owns nothing of
   *  it — the deliberate lock-out), an entity with a list owns those. An entry that is not a list is none of these: it is refused, because reading it as "empty" would lock a source out of an entity by accident. */
  private assertValidOwnershipRules(ownershipRules?: Record<string, string[]>): void {
    if (!ownershipRules) return;
    for (const [entityType, fields] of Object.entries(ownershipRules)) {
      const allowed = OWNABLE_FIELDS_BY_ENTITY[entityType as MappedEntityType];
      if (!allowed) throw new BadRequestException(`Unknown entity type "${entityType}" in ownershipRules.`);
      if (!Array.isArray(fields) || fields.some((field) => typeof field !== 'string')) {
        throw new BadRequestException(`${ERROR_MESSAGES.INTEGRATION_SOURCE_OWNERSHIP_NOT_A_LIST}: ${entityType}`);
      }
      const disallowed = fields.filter((field) => !allowed.includes(field));
      if (disallowed.length > 0) {
        throw new BadRequestException(
          `${ERROR_MESSAGES.INTEGRATION_SOURCE_INVALID_OWNERSHIP_FIELD}: ${entityType}.${disallowed.join(', ')}`,
        );
      }
    }
  }

  /**
   * The provider profile a source is being bound to, checked (docs/PROVIDER_PROFILES.md). Naming a provider means naming one that exists and can run — an unknown or planned provider is refused — and the
   * source's type must be the provider's category. Naming none binds the default profile (and the built-in Manual source, bound by its type, to none that can run). The version pinned is the newest.
   */
  private bindProfile(providerKey: string | null | undefined, sourceType: IntegrationSourceType): { providerKey: string | null; profileVersion: number | null; resolved: ResolvedProfile } {
    const key = providerKey?.trim() || null;
    if (key !== null) {
      const named = this.profiles.forRegistration(key);
      if (!named.profile || !named.executable) throw new BadRequestException(named.message ?? `Unknown provider profile "${key}".`);
      if (named.profile.sourceType !== sourceType) {
        throw new BadRequestException(
          `The provider "${named.profile.name}" is for the ${CATEGORY_LABEL[named.profile.sourceType].label} category (source type "${named.profile.sourceType}"), not "${sourceType}".`,
        );
      }
      return { providerKey: key, profileVersion: named.profile.version, resolved: named };
    }
    return { providerKey: null, profileVersion: null, resolved: this.profiles.resolve({ providerKey: null, profileVersion: null, sourceType }, { pinToLatest: true }) };
  }

  /** What a source may be given under its provider profile: only entity types the profile supplies, a sync direction it implements, an authentication method it accepts, and a field mapping that is well formed. */
  private assertWithinProfile(
    profile: ProviderProfile,
    input: { supportedEntities?: readonly string[] | null; syncDirection?: string | null; authConfig?: Record<string, unknown>; fieldMapping?: unknown },
  ): void {
    const supplied = Object.keys(profile.entities);
    const unsupported = (input.supportedEntities ?? []).filter((entity) => !supplied.includes(entity));
    if (unsupported.length > 0) {
      throw new BadRequestException(`The provider "${profile.name}" does not supply ${unsupported.join(', ')}. It supplies: ${supplied.join(', ') || 'nothing'}.`);
    }
    if (input.syncDirection && !profile.syncDirections.includes(input.syncDirection as SyncDirection)) {
      throw new BadRequestException(`The provider "${profile.name}" supports ${profile.syncDirections.join(', ') || 'no'} synchronization; "${input.syncDirection}" is not implemented.`);
    }
    const authType = typeof input.authConfig?.authType === 'string' && input.authConfig.authType ? input.authConfig.authType : null;
    if (authType && !profile.auth.methods.includes(authType as ProfileAuthMethod)) {
      throw new BadRequestException(`The provider "${profile.name}" does not accept "${authType}" authentication. It accepts: ${profile.auth.methods.join(', ') || 'none'}.`);
    }
    this.assertValidFieldMapping(input.fieldMapping);
  }

  private assertValidFieldMapping(fieldMapping: unknown): void {
    const problem = validateStoredFieldMapping(fieldMapping);
    if (problem) throw new BadRequestException(problem);
  }

  /**
   * What a source's connector settings may say: well-formed (names only — never a host, a header or a credential), and, when the source says its system speaks an API style that supplies entity types of its own
   * (a table-based API), only those entity types, and only on a source that runs on the REST connector. The style is METADATA (provider-profile/api-styles.ts): nothing here knows one by name. Rejected whole,
   * like an ownership rule outside the allow-list.
   */
  private assertValidConnectorSettings(settings: Record<string, unknown> | null | undefined, entities: readonly string[] | null | undefined, profile: ProviderProfile | null): void {
    const problem = validateConnectorSettings(settings);
    if (problem) throw new BadRequestException(problem);
    const style = apiStyleSpec((settings as ConnectorSettings | null | undefined)?.apiStyle);
    // A style that reads whatever the provider profile supplies has no list of its own: the profile's capability list decides, as it always has.
    if (style.entities === 'profile') return;
    if (profile && profile.connector !== PROFILE_CONNECTOR.GENERIC_REST) {
      throw new BadRequestException(`The ${style.name} style is a way for a Generic REST source to talk to its system; "${profile.name}" does not run on the REST connector.`);
    }
    const unsupported = (entities ?? []).filter((entity) => readOf(style, entity as MappedEntityType) === undefined);
    if (unsupported.length > 0) {
      throw new BadRequestException(`A source whose system is ${style.systemIs} supplies ${suppliesText(style)} only, not ${unsupported.join(', ')}.`);
    }
  }

  /** The connection-test settings saved with a connection (`authConfig.connectionTest`: testEndpoint, method, expectedStatusCodes, body, headers) are checked by the SAME rules the test itself runs
   *  under (connection-test.config.ts, with the saved authentication method in play and placeholder credentials), so a definition that could never be tested is not stored — rejected whole,
   *  like an ownership rule outside the allow-list. Nothing else in `authConfig` is looked at here. */
  private assertValidConnectionTestSettings(authConfig?: Record<string, unknown>): void {
    const problem = validateSavedConnectionTest(authConfig);
    if (problem) throw new BadRequestException(problem);
  }

  /**
   * The API definitions a request asks to save, shaped and checked — or nothing when it names none (an empty list is a request to remove them). They are the CONNECTION's (how the client's API is called):
   * the connection access only, below the route too. The source must run on the REST connector, and every entity type it supplies must be one it defines. Refused whole, with every problem in words.
   */
  private parseDefinitionsInput(input: unknown, access: IntegrationAccess, profile: ProviderProfile | null, supportedEntities: readonly string[] | null | undefined): Extract<ParsedApiDefinitions, { ok: true }> | null {
    if (input === undefined || input === null) return null;
    if (!access.connection) throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL} (apiDefinitions)`);
    if (!this.apiDefinitions) throw new BadRequestException('API definitions are not available on this server.');
    if (profile && profile.connector !== PROFILE_CONNECTOR.GENERIC_REST) {
      throw new BadRequestException(`API definitions describe how a Generic REST source calls its API; "${profile.name}" does not run on the REST connector.`);
    }
    const parsed = parseApiDefinitionSet(input);
    if (!parsed.ok) throw new BadRequestException(parsed.problems.join(' '));
    const defined = Object.keys(parsed.definitions);
    if (defined.length > 0) {
      const uncovered = (supportedEntities ?? []).filter((entity) => !defined.includes(entity));
      if (uncovered.length > 0) throw new BadRequestException(`The API definitions do not cover ${uncovered.join(', ')}: define each entity type the source supplies.`);
    }
    return parsed;
  }

  /**
   * What a source that is fed by uploaded files may and may not carry. It has no connection (nothing is called), no provider (nothing is pulled), no API definitions and no schedule: any of them in the request is
   * refused in words rather than stored and ignored. Its connector settings are the column names of its files (file-import/file-import.layout.ts), nothing else.
   */
  private assertFileSourceRequest(dto: { sourceType?: IntegrationSourceType; authConfig?: unknown; apiDefinitions?: unknown; providerKey?: string | null; syncFrequency?: string | null; connectorSettings?: Record<string, unknown> | null; syncDirection?: string | null }): void {
    if (dto.sourceType === IntegrationSourceType.TEST_MOCK) throw new BadRequestException('A source that imports files cannot be the test source.');
    if (dto.authConfig !== undefined && dto.authConfig !== null) throw new BadRequestException('A source that imports files has no connection: there is no base URL or credential to enter.');
    if (dto.apiDefinitions !== undefined && dto.apiDefinitions !== null) throw new BadRequestException('A source that imports files has no API definitions: its files are described by their column names.');
    if (dto.providerKey) throw new BadRequestException('A source that imports files has no provider.');
    if (dto.syncFrequency && dto.syncFrequency !== 'manual') throw new BadRequestException('A source that imports files has no schedule: a person uploads each file.');
    if (dto.syncDirection && dto.syncDirection !== 'inbound') throw new BadRequestException('A source that imports files only brings data into CCB (inbound).');
    const problem = validateFileImportSettings(dto.connectorSettings);
    if (problem) throw new BadRequestException(problem);
  }

  async create(dto: CreateIntegrationSourceDto, actorId?: number, access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto> {
    // Registering a source is the business's; the platform administrator completes the connection of a source the business registered.
    if (!access.business) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.BUSINESS_REFUSAL);
    const fromFile = dto.ingestionMethod === INGESTION_METHOD.FILE;
    if (dto.authConfig !== undefined && !access.connection) {
      throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL} (authConfig)`);
    }
    // The test source feeds invented records into Community / Property / Unit: it is not something the business registers, however much of the connection it may enter — it takes the
    // platform's own permission (`platform`), not the connection access the business holds.
    if (dto.sourceType === IntegrationSourceType.TEST_MOCK && !access.platform) {
      throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.TEST_SOURCE_PLATFORM_ONLY);
    }
    if (fromFile) this.assertFileSourceRequest(dto);

    const existing = await this.sources.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(`A source with code "${dto.code}" already exists.`);
    this.assertValidOwnershipRules(dto.ownershipRules);
    this.assertValidConnectionTestSettings(dto.authConfig);

    // A source that is read from an API runs on a provider profile: which one, and what it may be given under it. A planned or unknown provider is refused here — it could never run — and so is anything the
    // profile does not supply. A source that imports files has no provider and no connection, so none of that applies: only its field mapping is checked.
    const binding = fromFile ? null : this.bindProfile(dto.providerKey, dto.sourceType);
    if (binding === null) {
      this.assertValidFieldMapping(dto.fieldMapping);
    } else if (binding.resolved.profile && requiresConnection(dto.sourceType)) {
      this.assertWithinProfile(binding.resolved.profile, { supportedEntities: dto.supportedEntities, syncDirection: dto.syncDirection, authConfig: dto.authConfig, fieldMapping: dto.fieldMapping });
    } else {
      this.assertValidFieldMapping(dto.fieldMapping);
    }
    if (binding !== null) this.assertValidConnectorSettings(dto.connectorSettings, dto.supportedEntities, binding.resolved.profile ?? null);
    // the API definitions this registration saves with the source (checked before anything is stored)
    const parsedDefinitions = binding === null ? null : this.parseDefinitionsInput(dto.apiDefinitions, access, binding.resolved.profile ?? null, dto.supportedEntities);
    // stored with the style's public identifier (an identifier an older client still sends is understood, and written as the public one: there is nothing stored yet to keep)
    if (dto.connectorSettings && binding !== null) dto.connectorSettings = withStoredApiStyle(dto.connectorSettings, null);
    if (binding !== null && dto.enabled === true && requiresConnection(dto.sourceType) && !binding.resolved.executable) {
      throw new BadRequestException(binding.resolved.message ?? INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE);
    }

    const connectionReady = fromFile || !requiresConnection(dto.sourceType) || hasBaseUrl(dto.authConfig);
    if (dto.enabled === true && !connectionReady) {
      throw new BadRequestException(access.connection ? INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE : INTEGRATION_ACCESS_MESSAGE.REGISTER_THEN_ENABLE);
    }

    const { authConfig, apiDefinitions: _apiDefinitions, ...rest } = dto;
    void _apiDefinitions;
    const now = new Date();
    const source = this.sources.create({
      ...rest,
      ingestionMethod: fromFile ? INGESTION_METHOD.FILE : INGESTION_METHOD.API,
      // Bound to the provider profile it was registered against, at the version it was registered against (a later version never changes how this source runs). A file source has none.
      providerKey: binding?.providerKey ?? null,
      profileVersion: binding?.profileVersion ?? null,
      // Registered by the business before its connection exists: it starts switched OFF (a source that is on without a connection would fail on every scheduled run).
      ...(dto.enabled === undefined && !connectionReady ? { enabled: false } : {}),
      supportedEntities: dto.supportedEntities ?? null,
      authConfigEncrypted: authConfig ? encryptSecret(JSON.stringify(authConfig)) : null,
      // Computed immediately so a freshly-scheduled source gets a real due time right away — otherwise
      // SyncSchedulerService's tick (which filters on nextScheduledSyncAt <= now, naturally excluding NULL)
      // would never pick it up until some OTHER code path happened to recompute this column. A file source is never scheduled.
      nextScheduledSyncAt: !fromFile && dto.syncFrequency ? computeNextScheduledSync(dto.syncFrequency, now) : null,
      updatedBy: actorId ?? null,
    });
    const saved = await this.sources.save(source);
    if (parsedDefinitions) await this.apiDefinitions?.replaceSaved(saved.id, parsedDefinitions, actorId);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: saved.id,
      action: AUDIT_ACTION.CREATE,
      newValue: {
        name: saved.name,
        code: saved.code,
        sourceType: saved.sourceType,
        ingestionMethod: saved.ingestionMethod,
        providerKey: saved.providerKey,
        profileVersion: saved.profileVersion,
        enabled: saved.enabled,
        ...(authConfig ? { connectionUpdated: true } : {}),
        // Names only: that settings were saved and in which API style — never the table or column names' values beyond that, never a credential.
        ...(dto.connectorSettings ? { connectorSettingsUpdated: true, ...(fromFile ? {} : { apiStyle: effectiveApiStyle(dto.connectorSettings as ConnectorSettings) }) } : {}),
      },
      performedBy: actorId,
    });

    return this.toResponse(saved, { hasAuth: Boolean(authConfig), hasWebhook: false, hasBaseUrl: hasBaseUrl(authConfig) }, access);
  }

  async findAll(access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto[]> {
    const rows = await this.sources.find({ order: { createdAt: 'ASC' } });
    const names = access.businessRead ? await this.apiDefinitions?.displayNames(rows.map((row) => row.id)) : undefined;
    return Promise.all(rows.map(async (row) => this.withEntityNames(this.toResponse(row, await this.secretState(row.id), access), names?.get(row.id))));
  }

  /** The names the source gives its entity types (the display names of its saved definitions), for the screens that list them; nothing is added for a source that named none. */
  private withEntityNames(response: IntegrationSourceResponseDto, names: Record<string, string> | undefined): IntegrationSourceResponseDto {
    if (names && Object.keys(names).length > 0) response.entityNames = names;
    return response;
  }

  async findOne(id: number, access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto> {
    const row = await this.findOneEntity(id);
    // ONE source read by the connection access also carries the non-secret part of its connection: the edit screen fills its fields from it
    const names = access.businessRead ? await this.apiDefinitions?.displayNames([id]) : undefined;
    return this.withEntityNames(this.toResponse(row, await this.secretState(id, access.connection), access), names?.get(id));
  }

  async update(id: number, dto: UpdateIntegrationSourceDto, actorId?: number, access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto> {
    const source = await this.findOneEntity(id);
    const { authConfig: submittedConnection, apiDefinitions: definitionsInput, ...rest } = dto;
    let authConfig = submittedConnection;
    // How a source receives its data is decided when it is registered: a source cannot be turned from an API source into a file source (or back) — its identity records, history and settings mean different things.
    if (rest.ingestionMethod !== undefined && rest.ingestionMethod !== source.ingestionMethod) {
      throw new BadRequestException('How a source receives its data (REST API or file import) is fixed when it is registered. Register a new source for the other method.');
    }
    const isFile = source.ingestionMethod === INGESTION_METHOD.FILE;
    if (isFile) this.assertFileSourceRequest({ ...rest, authConfig, apiDefinitions: definitionsInput, sourceType: rest.sourceType ?? source.sourceType, connectorSettings: rest.connectorSettings === undefined ? null : rest.connectorSettings });

    // Who may change what — the connection is the platform's, every business setting is the business's (the platform administrator may only switch a source OFF).
    if (authConfig !== undefined && !access.connection) {
      throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL} (authConfig)`);
    }
    // A save that comes back from the edit screen leaves a secret blank when the person did not retype it: the stored one stays (while the authentication method is unchanged), and a masked header value is
    // the stored header. Only blanks are filled — what the person changed is saved as they changed it. Done before anything below looks at the connection.
    if (authConfig) {
      const merged = mergeStoredConnection(await this.storedConnection(id), authConfig);
      if (merged.problem) throw new BadRequestException(merged.problem);
      authConfig = merged.config;
    }
    if (!access.business) {
      if (rest.enabled === true && !source.enabled) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.PLATFORM_CANNOT_ENABLE);
      const refused = changedBusinessFields(source, rest as Record<string, unknown>).filter((field) => !(field === 'enabled' && rest.enabled === false));
      if (refused.length > 0) throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.BUSINESS_REFUSAL} (${refused.join(', ')})`);
    }
    if (rest.sourceType === IntegrationSourceType.TEST_MOCK && source.sourceType !== IntegrationSourceType.TEST_MOCK && !access.platform) {
      throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.TEST_SOURCE_PLATFORM_ONLY);
    }

    if (dto.code && dto.code !== source.code) {
      const exists = await this.sources.findOne({ where: { code: dto.code } });
      if (exists) throw new ConflictException(`A source with code "${dto.code}" already exists.`);
    }
    if (source.isSystem && dto.enabled === false) {
      throw new ConflictException('The built-in Manual source can never be disabled.');
    }
    this.assertValidOwnershipRules(dto.ownershipRules);
    this.assertValidConnectionTestSettings(authConfig);

    // The provider profile the source ends up bound to. Naming a different provider re-binds it (to the newest version, and only to one that exists and can run); an existing source of a planned or
    // unknown provider can still be renamed, switched off and deleted — it just can never be switched on or synchronized.
    const effectiveType = rest.sourceType ?? source.sourceType;
    // A source that imports files has no connection to complete, whatever its category.
    const needsConnection = requiresConnection(effectiveType) && !isFile;
    const providerChange = rest.providerKey !== undefined && (rest.providerKey?.trim() || null) !== (source.providerKey ?? null);
    const binding = providerChange ? this.bindProfile(rest.providerKey, effectiveType) : null;
    if (!binding && rest.sourceType !== undefined && rest.sourceType !== source.sourceType && source.providerKey) {
      const own = this.profiles.resolve({ providerKey: source.providerKey, profileVersion: source.profileVersion, sourceType: null }).profile;
      if (own && own.sourceType !== rest.sourceType) {
        throw new BadRequestException(`The provider "${own.name}" is for the ${CATEGORY_LABEL[own.sourceType].label} category (source type "${own.sourceType}"), not "${rest.sourceType}".`);
      }
    }
    const resolved = binding
      ? binding.resolved
      : this.profiles.resolve({ providerKey: source.providerKey ?? null, profileVersion: source.profileVersion ?? null, sourceType: effectiveType });
    // The connection of a source whose provider cannot run (a planned one: no connector exists for it) is not entered, whatever the request names — "cannot be configured" is the registry's own word for it.
    // The profile check below only looks at the method a request names, so a request that leaves `authType` out would otherwise replace the connection. Renaming such a source, switching it off and
    // deleting it stay allowed.
    if (authConfig !== undefined && needsConnection && !resolved.executable) {
      throw new BadRequestException(resolved.message ?? 'The provider of this source cannot be configured.');
    }
    if (resolved.profile && needsConnection) {
      // Only what CHANGES is held to the profile (an older source stays editable); naming a new provider holds everything the source then has.
      const storedEntities = source.supportedEntities ?? [];
      const entitiesToCheck = binding ? (rest.supportedEntities ?? storedEntities) : (rest.supportedEntities ?? []).filter((entity) => !storedEntities.includes(entity));
      const directionToCheck = binding ? (rest.syncDirection ?? source.syncDirection) : rest.syncDirection !== undefined && rest.syncDirection !== source.syncDirection ? rest.syncDirection : undefined;
      this.assertWithinProfile(resolved.profile, { supportedEntities: entitiesToCheck, syncDirection: directionToCheck, authConfig, fieldMapping: rest.fieldMapping });
    } else {
      this.assertValidFieldMapping(rest.fieldMapping);
    }
    // The connector settings the source ends up with, held to the entity types it ends up supplying — whichever of the two this request changes. (A file source's settings were checked above.)
    if (!isFile && (rest.connectorSettings !== undefined || rest.supportedEntities !== undefined)) {
      this.assertValidConnectorSettings(
        rest.connectorSettings !== undefined ? rest.connectorSettings : source.connectorSettings,
        rest.supportedEntities ?? source.supportedEntities,
        resolved.profile ?? null,
      );
    }
    // A source that stays on the style it was stored with keeps the spelling it was stored under: an existing configuration is never rewritten unless the person changes its style.
    if (rest.connectorSettings && !isFile) rest.connectorSettings = withStoredApiStyle(rest.connectorSettings, source.connectorSettings);
    // The API definitions this request saves (the connection's) — and, when it changes the entity types the source supplies without naming definitions, a check against the ones it has saved.
    const parsedDefinitions = isFile ? null : this.parseDefinitionsInput(definitionsInput, access, resolved.profile ?? null, rest.supportedEntities ?? source.supportedEntities);
    if (!isFile && (definitionsInput === undefined || definitionsInput === null) && rest.supportedEntities !== undefined && this.apiDefinitions) {
      const savedDefinitions = await this.apiDefinitions.loadSaved(id);
      const uncovered = savedDefinitions ? rest.supportedEntities.filter((entity) => savedDefinitions[entity as MappedEntityType] === undefined) : [];
      if (uncovered.length > 0) throw new BadRequestException(`The source's API definitions do not cover ${uncovered.join(', ')}: define each entity type the source supplies.`);
    }

    // Switching a source ON: its connection must be complete (the base URL and credentials, whether stored already or supplied in this very request) and its provider must be able to run.
    if (rest.enabled === true && !source.enabled && needsConnection) {
      if (!resolved.executable) throw new BadRequestException(resolved.message ?? INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE);
      const state = await this.secretState(id);
      if (!state.hasBaseUrl && !hasBaseUrl(authConfig)) throw new BadRequestException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE);
    }

    const oldValue = { name: source.name, code: source.code, enabled: source.enabled, providerKey: source.providerKey ?? null, profileVersion: source.profileVersion ?? null };
    Object.assign(source, rest);
    if (binding) {
      source.providerKey = binding.providerKey;
      source.profileVersion = binding.profileVersion;
    }
    if (authConfig) {
      source.authConfigEncrypted = encryptSecret(JSON.stringify(authConfig));
      // A new connection ends the pause a refused credential caused (the orchestrator stops the schedule, it never retries a refusal): the schedule resumes and the failure count starts again.
      const resume = computeNextScheduledSync(source.syncFrequency, new Date());
      if (resume && source.nextScheduledSyncAt === null && (source.consecutiveFailures ?? 0) > 0) {
        source.nextScheduledSyncAt = resume;
        source.consecutiveFailures = 0;
      }
    }
    // 'syncFrequency' in dto: a schedule change (including clearing it back to unset/'manual') always
    // recomputes the next due time immediately, the same reasoning as create() above.
    if ('syncFrequency' in dto) source.nextScheduledSyncAt = computeNextScheduledSync(dto.syncFrequency, new Date());
    source.updatedBy = actorId ?? null;
    const saved = await this.sources.save(source);
    if (parsedDefinitions) await this.apiDefinitions?.replaceSaved(id, parsedDefinitions, actorId);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      // Never a credential or an address: only THAT the connection was replaced.
      newValue: {
        name: saved.name,
        code: saved.code,
        enabled: saved.enabled,
        providerKey: saved.providerKey ?? null,
        profileVersion: saved.profileVersion ?? null,
        ...(authConfig ? { connectionUpdated: true } : {}),
        ...(rest.connectorSettings !== undefined ? { connectorSettingsUpdated: true, apiStyle: effectiveApiStyle(rest.connectorSettings as ConnectorSettings | null) } : {}),
      },
      performedBy: actorId,
    });

    return this.toResponse(saved, await this.secretState(id, access.connection), access);
  }

  async remove(id: number, actorId?: number): Promise<{ deleted: true }> {
    const source = await this.findOneEntity(id);
    if (source.isSystem) throw new ConflictException('The built-in Manual source can never be deleted.');
    // A source that has synchronized anything holds mappings (the link of every record it supplied) and a run history, and the database refuses to delete a source they point at. Say so, in words, and
    // name the way out — DISABLING stops every sync and removes nothing — instead of letting the database's refusal surface as an unexplained error. Deleting is only for a source nothing was ever read through.
    const [mappings, runs] = await Promise.all([
      this.sources.manager.count(EntitySourceMapping, { where: { source: { id } } }),
      this.sources.manager.count(SyncExecution, { where: { source: { id } } }),
    ]);
    if (mappings > 0 || runs > 0) {
      throw new ConflictException(
        'This source has synchronized records or a sync history, so it cannot be deleted. Disable it instead: nothing is removed, and no sync runs until it is enabled again.',
      );
    }

    await this.sources.delete(id);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: id,
      action: AUDIT_ACTION.DELETE,
      oldValue: { name: source.name, code: source.code },
      performedBy: actorId,
    });

    return { deleted: true };
  }

  /** Stateless — tests the connection described in the request (never a saved source's own secret), so the catalog's
   *  configure form can offer "Test connection" before Save. A real outbound HTTP request to the provider's configured
   *  test endpoint (SSRF-guarded), judged by connection-test/connection-test.runner.ts: a success only when the provider
   *  answered as expected, and "authentication verified" only when it demonstrably enforced the credentials. For the
   *  connection access (the platform administrator, or full access to the integration part): refused below the route too.
   *
   *  One test per identical request from the same caller at a time: a second click, or a retried request, while the first
   *  is still running joins it — the provider is sent ONE request, not two. (The key is a hash held in memory only for the
   *  duration of the test; the request itself, which carries the credentials, is never stored or logged.) */
  async testConnection(dto: TestConnectionDto, access: IntegrationAccess = FULL_ACCESS, actorId?: number): Promise<TestConnectionResultDto> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    // The provider profile: a planned or unknown provider has nothing to test (refused), the default profile applies to a request that names none, its connection-test settings fill what the request
    // leaves out, and an authentication method it does not accept is a configuration error — reported as a result, like every other thing wrong with a test.
    const { providerKey, apiStyle, sourceId, ...entered } = dto;
    // A test of a saved source whose edit left a secret blank is made with the stored secret (same method only); the request carries no source id from here on.
    const request: Omit<TestConnectionDto, 'providerKey' | 'apiStyle' | 'sourceId'> = sourceId === undefined ? entered : await this.completeWithStored(sourceId, entered);
    const named = this.profiles.forRegistration(providerKey ?? null);
    if (providerKey && (!named.profile || !named.executable)) throw new BadRequestException(named.message ?? `Unknown provider profile "${providerKey}".`);
    const profile = named.profile;
    const authType = request.authType ?? 'none';
    if (profile && !profile.auth.methods.includes(authType)) {
      return {
        reachable: false,
        code: CONNECTION_TEST_CODE.CONFIGURATION_ERROR,
        message: `The provider "${profile.name}" does not accept "${authType}" authentication. It accepts: ${profile.auth.methods.join(', ') || 'none'}.`,
        latencyMs: 0,
        authentication: authType === 'none' ? CONNECTION_TEST_AUTHENTICATION.NOT_APPLICABLE : CONNECTION_TEST_AUTHENTICATION.NOT_VERIFIED,
      };
    }
    // What the test asks when the person names nothing, and the header the key travels in, come from the SAME place the sync's requests do: the API style's metadata (a table API is tested with a read of one row of
    // its communities table), else what the provider profile suggests. A style the engine does not know is the CCB contract — as everywhere else.
    const style = apiStyleSpec(apiStyle);
    const defaults = connectionTestDefaults(style, profile);
    const merged: TestConnectionDto = {
      // the key goes where the sync will send it (the test must too)
      ...withStyleAuthDefaults(request, { apiStyle: style.key }),
      ...(request.testEndpoint === undefined && defaults.endpoint !== undefined ? { testEndpoint: defaults.endpoint } : {}),
      ...(request.method === undefined && defaults.method !== undefined ? { method: defaults.method } : {}),
      ...(request.expectedStatusCodes === undefined && defaults.expectedStatusCodes !== undefined ? { expectedStatusCodes: [...defaults.expectedStatusCodes] } : {}),
    };
    return this.singleFlight('test', actorId, merged, () => runConnectionTest(merged));
  }

  /**
   * The requests a synchronization would send for the provider and the connector settings described, listed BEFORE anything is validated — the wizard's "what will be checked". Generated by the sync contract
   * service from the very definitions the engine executes, so what is listed is what is asked; pure (no connection, nothing sent, nothing stored) and therefore open to everyone who may set a source up: it reveals
   * no credential and no address, only the shape of the requests.
   */
  previewSyncRequests(dto: PreviewSyncRequestsDto): SyncRequestPreviewResult {
    const key = dto.providerKey?.trim() || null;
    const named = this.profiles.forRegistration(key);
    if (key !== null && (!named.profile || !named.executable)) throw new BadRequestException(named.message ?? `Unknown provider profile "${key}".`);
    return this.contracts.preview({ providerKey: key, entityTypes: dto.entityTypes, connectorSettings: dto.connectorSettings, definitions: dto.definitions });
  }

  /**
   * SYNC CONTRACT VALIDATION of the connection described in the request — a separate question from the connection test (reachable and authenticated?): does the endpoint a synchronization would
   * actually call answer in the structure the sync reads? Stateless like the test, so the wizard can ask it before Save; for the connection access only; shares the test's concurrency cap and joins an
   * identical running request. Structure only comes back (docs/PROVIDER_PROFILES.md): never a value of the provider's answer.
   */
  async validateSyncContract(dto: ValidateSyncContractDto, access: IntegrationAccess = FULL_ACCESS, actorId?: number): Promise<SyncContractResult> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    const key = dto.providerKey?.trim() || null;
    const named = this.profiles.forRegistration(key);
    if (key !== null && (!named.profile || !named.executable)) throw new BadRequestException(named.message ?? `Unknown provider profile "${key}".`);
    // A validation of a saved source whose edit left a secret blank is made with the stored secret (same method only).
    const filled = dto.sourceId === undefined ? dto : { ...dto, ...fillBlankSecrets(await this.storedConnectionOrThrow(dto.sourceId), { ...dto }) };
    const connection = {
      baseUrl: filled.baseUrl,
      authType: filled.authType,
      apiKey: filled.apiKey,
      apiKeyHeader: filled.apiKeyHeader,
      bearerToken: filled.bearerToken,
      basicUsername: filled.basicUsername,
      basicPassword: filled.basicPassword,
    };
    const request: SyncContractRequest = { providerKey: key, connection, entityTypes: dto.entityTypes, fieldMapping: dto.fieldMapping, connectorSettings: dto.connectorSettings, definitions: dto.definitions };
    return this.singleFlight('contract', actorId, { ...dto, ...(dto.sourceId === undefined ? {} : { stored: true }) }, () => this.contracts.validate(request));
  }

  /**
   * ENTITY DISCOVERY of the connection described in the request: which data does the API offer? ONE GET to the Base URL, read as the list the API style says it publishes (discovery/entity-discovery.service.ts) —
   * read-only, nothing stored or applied; the person still chooses what to import. Stateless like the test, so the wizard can ask it before Save; a saved source whose edit left a secret blank is asked with
   * the stored secret (same method only). For the connection access only; shares the test's concurrency cap and joins an identical running request. Never a credential, and nothing of the API's answer but the
   * names of the data it lists, comes back.
   */
  async discoverEntities(dto: DiscoverEntitiesDto, access: IntegrationAccess = FULL_ACCESS, actorId?: number): Promise<EntityDiscoveryResult> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    const discovery = this.entityDiscovery;
    if (!discovery) return { found: false, reason: 'unsupported', message: 'Discovering the data an API offers is not available here, so the data types are added by hand.' };
    const filled: DiscoverEntitiesDto = dto.sourceId === undefined ? dto : ({ ...dto, ...fillBlankSecrets(await this.storedConnectionOrThrow(dto.sourceId), { ...dto }) } as DiscoverEntitiesDto);
    return this.singleFlight('discover-entities', actorId, { ...dto, ...(dto.sourceId === undefined ? {} : { stored: true }) }, () =>
      discovery.discover({
        baseUrl: filled.baseUrl,
        authType: filled.authType,
        apiKey: filled.apiKey,
        apiKeyHeader: filled.apiKeyHeader,
        bearerToken: filled.bearerToken,
        basicUsername: filled.basicUsername,
        basicPassword: filled.basicPassword,
        apiStyle: filled.apiStyle,
      }),
    );
  }

  /** The request of a test with the secrets it left blank (and the header values it masked) taken from the stored connection of `sourceId` — only while it names the stored authentication method. */
  private async completeWithStored<T extends { authType?: string; headers?: Record<string, string> }>(sourceId: number, request: T): Promise<T> {
    const stored = await this.storedConnectionOrThrow(sourceId);
    const { headers, problem } = unmaskHeaders(stored, request.headers);
    if (problem) throw new BadRequestException(problem);
    return { ...request, ...fillBlankSecrets(stored, request as Record<string, unknown>), ...(headers ? { headers } : {}) };
  }

  /** The decrypted connection of a source (the blob), for the callers above and the update only — it never leaves this service. `null`: nothing stored, or a blob that cannot be read. */
  private async storedConnection(id: number): Promise<Record<string, unknown> | null> {
    const row = await this.sources.findOne({ where: { id }, select: { id: true, authConfigEncrypted: true } });
    const parsed = this.readStoredConnection(row?.authConfigEncrypted);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  }

  private async storedConnectionOrThrow(id: number): Promise<Record<string, unknown> | null> {
    await this.findOneEntity(id);
    return this.storedConnection(id);
  }

  /** The same validation for a saved source: its stored connection, its provider profile (at the version it is pinned to) and its field mapping. */
  async validateStoredSyncContract(id: number, dto: ValidateStoredSyncContractDto, access: IntegrationAccess = FULL_ACCESS, actorId?: number): Promise<SyncContractResult> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    const source = await this.sources.findOne({
      where: { id },
      select: { id: true, sourceType: true, providerKey: true, profileVersion: true, supportedEntities: true, fieldMapping: true, connectorSettings: true, authConfigEncrypted: true },
    });
    if (!source) throw new NotFoundException(ERROR_MESSAGES.INTEGRATION_SOURCE_NOT_FOUND);
    const resolved = this.profiles.resolve(source);
    if (!resolved.executable) throw new BadRequestException(resolved.message ?? INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE);
    let connection: Record<string, unknown>;
    try {
      connection = source.authConfigEncrypted ? (JSON.parse(decryptSecret(source.authConfigEncrypted)) as Record<string, unknown>) : {};
    } catch {
      connection = {};
    }
    if (!hasBaseUrl(connection)) throw new BadRequestException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE);
    const entityTypes = dto.entityTypes ?? ((source.supportedEntities as MappedEntityType[] | null) ?? undefined);
    // The version the source RUNS on, not the newest: a source that predates provider profiles (nothing pinned) is checked against version 1, the contract it was built against.
    // The settings an edit is about to save win over the stored ones (the sync contract then says whether a sync UNDER THEM can read the source); without them the stored settings are checked.
    const connectorSettings = dto.connectorSettings ?? source.connectorSettings;
    // The API definitions an edit is about to save win over the saved ones; without them the source's SAVED definitions are checked (none saved: its provider profile and API style, as it runs today).
    const definitions = dto.definitions ?? (this.apiDefinitions ? await this.apiDefinitions.savedForRequest(id) : undefined);
    return this.singleFlight('contract-stored', actorId, { id, entityTypes, connectorSettings: dto.connectorSettings ?? null, definitions: dto.definitions ?? null }, () =>
      this.contracts.validate({ providerKey: source.providerKey ?? null, profileVersion: resolved.version, connection, entityTypes, fieldMapping: source.fieldMapping, connectorSettings, definitions }),
    );
  }

  /**
   * One outbound check per identical request from the same caller at a time: a second click, or a retried request, while the first is still running joins it — the provider is sent ONE request, not two.
   * Every distinct check is a real outbound request (a test sends up to three) for as long as it lasts, so past the cap on this server a new one is refused (HTTP 429), not queued; joining a running one is
   * free. (The key is a hash held in memory only for the duration of the check; the request itself, which carries the credentials, is never stored or logged.)
   */
  private singleFlight<T>(kind: string, actorId: number | undefined, request: unknown, run: () => Promise<T>): Promise<T> {
    const key = createHash('sha256')
      .update(JSON.stringify([kind, actorId ?? null, request]))
      .digest('hex');
    const running = this.testsInFlight.get(key);
    if (running) return running as Promise<T>;
    if (this.testsInFlight.size >= CONNECTION_TEST_LIMITS.maxConcurrentTests) throw new HttpException(CONNECTION_TEST_BUSY_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    const flight = run().finally(() => this.testsInFlight.delete(key));
    this.testsInFlight.set(key, flight);
    return flight;
  }

  /** Issues a brand-new webhook secret (replacing any previous one), encrypted at rest the same way
   *  `authConfigEncrypted` is. Returned in PLAIN TEXT exactly once, in this response only — never logged,
   *  never retrievable again afterward (same one-time-reveal discipline every secret in this codebase
   *  follows). The caller must copy it into the external system's own webhook configuration immediately.
   *  For the connection access only: refused without it even if a route let it through. */
  async regenerateWebhookSecret(id: number, actorId?: number, access: IntegrationAccess = FULL_ACCESS): Promise<RegenerateWebhookSecretResponseDto> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    const source = await this.findOneEntity(id);
    const secret = generateSecureToken();
    source.webhookSecretEncrypted = encryptSecret(secret);
    source.updatedBy = actorId ?? null;
    await this.sources.save(source);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      newValue: { webhookSecretRegenerated: true },
      performedBy: actorId,
    });

    return { webhookSecret: secret };
  }

  /** The vocabulary the API definition editor draws itself from, and the templates CCB ships to start from, for the provider asked about (the default provider when none is named). No source, no secret. */
  apiDefinitionMetadata(providerKey?: string | null): ApiDefinitionMetadata {
    const key = providerKey?.trim() || null;
    const named = this.profiles.forRegistration(key);
    if (key !== null && (!named.profile || !named.executable)) throw new BadRequestException(named.message ?? `Unknown provider profile "${key}".`);
    return buildApiDefinitionMetadata(named.profile ?? undefined);
  }

  /** What the editor shows for a source: the API definitions it saved or — when it saved none — what its provider profile and API style come to, as definitions that are not saved yet. */
  async getApiDefinitions(id: number, access: IntegrationAccess = FULL_ACCESS): Promise<ApiDefinitionsView> {
    if (!access.businessRead && !access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.BUSINESS_REFUSAL);
    const source = await this.findOneEntity(id);
    return this.apiDefinitions ? this.apiDefinitions.view(source) : { mode: 'none', definitions: [] };
  }

  /** Replaces the API definitions a source saves for itself (the connection access only). An empty list removes them: the source runs on its provider profile and API style again. */
  async saveApiDefinitions(id: number, dto: SaveApiDefinitionsDto, actorId?: number, access: IntegrationAccess = FULL_ACCESS): Promise<ApiDefinitionsView> {
    if (!access.connection) throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL} (apiDefinitions)`);
    const definitions = this.apiDefinitions;
    if (!definitions) throw new BadRequestException('API definitions are not available on this server.');
    const source = await this.findOneEntity(id);
    const resolved = this.profiles.resolve(source);
    if (!resolved.executable || !resolved.profile) throw new BadRequestException(resolved.message ?? 'The provider of this source cannot be configured.');
    const parsed = this.parseDefinitionsInput(dto.apiDefinitions, access, resolved.profile, source.supportedEntities);
    if (!parsed) throw new BadRequestException('Send the API definitions to save.');
    await definitions.replaceSaved(id, parsed, actorId);
    return definitions.view(source);
  }

  async findOneEntity(id: number): Promise<IntegrationSource> {
    const source = await this.sources.findOne({ where: { id } });
    if (!source) throw new NotFoundException(ERROR_MESSAGES.INTEGRATION_SOURCE_NOT_FOUND);
    return source;
  }

  /** What the encrypted columns hold — read with a narrow select (they are `select: false` everywhere else) and reduced to booleans before anything leaves this service. */
  private async secretState(id: number, withDetails = false): Promise<SecretState> {
    const row = await this.sources.findOne({
      where: { id },
      select: { id: true, authConfigEncrypted: true, webhookSecretEncrypted: true },
    });
    const stored = this.readStoredConnection(row?.authConfigEncrypted);
    return {
      hasAuth: Boolean(row?.authConfigEncrypted),
      hasWebhook: Boolean(row?.webhookSecretEncrypted),
      hasBaseUrl: hasBaseUrl(stored),
      // the non-secret part of the connection, for the edit screen: asked for by ONE source read of the connection access, never by a list
      ...(withDetails ? { details: connectionDetailsOf(stored) } : {}),
    };
  }

  /** The decrypted connection, only to be reduced (to booleans, or to the view without secrets) before anything leaves this service; a blob that cannot be read counts as "not entered". */
  private readStoredConnection(encrypted?: string | null): unknown {
    if (!encrypted) return null;
    try {
      return JSON.parse(decryptSecret(encrypted));
    } catch {
      return null;
    }
  }

  /**
   * The view of a source for `access`. A caller that may not see the business settings (the platform administrator holds no INTEGRATION_SOURCE_* code) receives the registered
   * list's columns only — name, type, state and the connection — with the business settings null; a caller without the connection permission never receives the credential or
   * webhook flags (`connection.configured` says only whether a connection has been entered). `connection.health` is filled in by the controller for the platform administrator.
   */
  private toResponse(source: IntegrationSource, state: SecretState, access: IntegrationAccess): IntegrationSourceResponseDto {
    const business = access.businessRead;
    const response: IntegrationSourceResponseDto = {
      id: source.id,
      name: source.name,
      code: source.code,
      sourceType: source.sourceType,
      providerKey: source.providerKey ?? null,
      profile: this.profiles.summarize(source),
      ingestionMethod: source.ingestionMethod ?? INGESTION_METHOD.API,
      enabled: source.enabled,
      supportedEntities: business ? (source.supportedEntities ?? null) : null,
      // what was saved before each entity had only its own code is shown under today's CCB field names (`code` → `communityCode` / `propertyCode`; a mapping onto the retired `businessCode` is left out), so the
      // editor opens on fields it actually offers and a save writes them back that way — no row is rewritten by a read
      fieldMapping: business ? ((currentStoredFieldMapping(source.fieldMapping) as Record<string, unknown> | null | undefined) ?? null) : null,
      // the API style by its PUBLIC identifier, whatever spelling it is stored under
      connectorSettings: business ? publicConnectorSettings(source.connectorSettings) : null,
      ownershipRules: business ? currentOwnershipRules(source.ownershipRules) : null,
      syncDirection: business ? ((source.syncDirection as IntegrationSourceResponseDto['syncDirection']) ?? null) : null,
      syncFrequency: business ? (source.syncFrequency ?? null) : null,
      lastSyncedAt: business && source.lastSyncedAt ? source.lastSyncedAt.toISOString() : null,
      nextScheduledSyncAt: business && source.nextScheduledSyncAt ? source.nextScheduledSyncAt.toISOString() : null,
      lastSyncStatus: business ? (source.lastSyncStatus ?? null) : null,
      consecutiveFailures: business ? (source.consecutiveFailures ?? 0) : 0,
      lastFailureAt: business && source.lastFailureAt ? source.lastFailureAt.toISOString() : null,
      // a failure's text can name a host or an account: the connection administrator reads it, everyone else a neutral sentence
      lastError: business ? visibleError(source.lastError, access) : null,
      connection: {
        // a source that imports files has no connection to enter: it is always "configured"
        configured: source.ingestionMethod === INGESTION_METHOD.FILE || !requiresConnection(source.sourceType) || state.hasBaseUrl,
        canManage: access.connection,
        health: null,
        // the connection WITHOUT its secrets, for the connection access reading one source (the edit screen fills its fields from it)
        ...(access.connection && state.details !== undefined ? { details: state.details } : {}),
      },
      isSystem: source.isSystem,
      updatedBy: source.updatedBy ?? null,
      createdAt: source.createdAt.toISOString(),
      updatedAt: source.updatedAt.toISOString(),
    };
    if (access.connection) {
      response.webhookSecretConfigured = state.hasWebhook;
      response.authConfigured = state.hasAuth;
    }
    return response;
  }
}
