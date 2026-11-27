import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { decryptSecret, encryptSecret } from '../../common/utils/encryption.util';
import { generateSecureToken } from '../../common/utils/secure-token.util';
import { testHttpConnection } from '../../common/utils/connection-test.util';
import {
  CreateIntegrationSourceDto,
  IntegrationSourceResponseDto,
  RegenerateWebhookSecretResponseDto,
  TestConnectionDto,
  TestConnectionResultDto,
  UpdateIntegrationSourceDto,
} from './dto/integration-source.dto';
import { IntegrationSource, IntegrationSourceType } from './entities/integration-source.entity';
import { MappedEntityType } from './entities/entity-source-mapping.entity';
import { changedBusinessFields, FULL_ACCESS, hasBaseUrl, IntegrationAccess, requiresConnection } from './integration-source-access';
import { INTEGRATION_ACCESS_MESSAGE, OWNABLE_FIELDS_BY_ENTITY } from './integration.constants';
import { computeNextScheduledSync } from './sync/sync-orchestrator.service';

/** The one seeded, non-deletable, always-enabled source every existing Community/Property/Unit
 *  row implicitly belongs to (it has no row in entity_source_mappings — see that entity's own doc comment). */
export const INTERNAL_MANUAL_SOURCE_CODE = 'INTERNAL_MANUAL';

/** What the stored (encrypted) columns say about a source's connection, without any value leaving this service. */
interface SecretState {
  hasAuth: boolean;
  hasWebhook: boolean;
  hasBaseUrl: boolean;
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
  constructor(
    @InjectRepository(IntegrationSource)
    private readonly sources: Repository<IntegrationSource>,
    private readonly audit: AuditService,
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
   *  it worked). */
  private assertValidOwnershipRules(ownershipRules?: Record<string, string[]>): void {
    if (!ownershipRules) return;
    for (const [entityType, fields] of Object.entries(ownershipRules)) {
      const allowed = OWNABLE_FIELDS_BY_ENTITY[entityType as MappedEntityType];
      if (!allowed) throw new BadRequestException(`Unknown entity type "${entityType}" in ownershipRules.`);
      const disallowed = (fields ?? []).filter((field) => !allowed.includes(field));
      if (disallowed.length > 0) {
        throw new BadRequestException(
          `${ERROR_MESSAGES.INTEGRATION_SOURCE_INVALID_OWNERSHIP_FIELD}: ${entityType}.${disallowed.join(', ')}`,
        );
      }
    }
  }

  async create(dto: CreateIntegrationSourceDto, actorId?: number, access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto> {
    // Registering a source is the business's; the platform administrator completes the connection of a source the business registered.
    if (!access.business) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.BUSINESS_REFUSAL);
    if (dto.authConfig !== undefined && !access.connection) {
      throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL} (authConfig)`);
    }
    // The test source feeds invented records into Community / Property / Unit: it is not something the business registers, however much of the connection it may enter — it takes the
    // platform's own permission (`platform`), not the connection access the business holds.
    if (dto.sourceType === IntegrationSourceType.TEST_MOCK && !access.platform) {
      throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.TEST_SOURCE_PLATFORM_ONLY);
    }

    const existing = await this.sources.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(`A source with code "${dto.code}" already exists.`);
    this.assertValidOwnershipRules(dto.ownershipRules);

    const connectionReady = !requiresConnection(dto.sourceType) || hasBaseUrl(dto.authConfig);
    if (dto.enabled === true && !connectionReady) {
      throw new BadRequestException(access.connection ? INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE : INTEGRATION_ACCESS_MESSAGE.REGISTER_THEN_ENABLE);
    }

    const { authConfig, ...rest } = dto;
    const now = new Date();
    const source = this.sources.create({
      ...rest,
      // Registered by the business before its connection exists: it starts switched OFF (a source that is on without a connection would fail on every scheduled run).
      ...(dto.enabled === undefined && !connectionReady ? { enabled: false } : {}),
      supportedEntities: dto.supportedEntities ?? null,
      authConfigEncrypted: authConfig ? encryptSecret(JSON.stringify(authConfig)) : null,
      // Computed immediately so a freshly-scheduled source gets a real due time right away — otherwise
      // SyncSchedulerService's tick (which filters on nextScheduledSyncAt <= now, naturally excluding NULL)
      // would never pick it up until some OTHER code path happened to recompute this column.
      nextScheduledSyncAt: dto.syncFrequency ? computeNextScheduledSync(dto.syncFrequency, now) : null,
      updatedBy: actorId ?? null,
    });
    const saved = await this.sources.save(source);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: saved.id,
      action: AUDIT_ACTION.CREATE,
      newValue: { name: saved.name, code: saved.code, sourceType: saved.sourceType, enabled: saved.enabled, ...(authConfig ? { connectionUpdated: true } : {}) },
      performedBy: actorId,
    });

    return this.toResponse(saved, { hasAuth: Boolean(authConfig), hasWebhook: false, hasBaseUrl: hasBaseUrl(authConfig) }, access);
  }

  async findAll(access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto[]> {
    const rows = await this.sources.find({ order: { createdAt: 'ASC' } });
    return Promise.all(rows.map(async (row) => this.toResponse(row, await this.secretState(row.id), access)));
  }

  async findOne(id: number, access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto> {
    const row = await this.findOneEntity(id);
    return this.toResponse(row, await this.secretState(id), access);
  }

  async update(id: number, dto: UpdateIntegrationSourceDto, actorId?: number, access: IntegrationAccess = FULL_ACCESS): Promise<IntegrationSourceResponseDto> {
    const source = await this.findOneEntity(id);
    const { authConfig, ...rest } = dto;

    // Who may change what — the connection is the platform's, every business setting is the business's (the platform administrator may only switch a source OFF).
    if (authConfig !== undefined && !access.connection) {
      throw new ForbiddenException(`${INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL} (authConfig)`);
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

    // Switching a source ON: its connection must be complete (the base URL and credentials, whether stored already or supplied in this very request).
    if (rest.enabled === true && !source.enabled && requiresConnection(rest.sourceType ?? source.sourceType)) {
      const state = await this.secretState(id);
      if (!state.hasBaseUrl && !hasBaseUrl(authConfig)) throw new BadRequestException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_INCOMPLETE);
    }

    const oldValue = { name: source.name, code: source.code, enabled: source.enabled };
    Object.assign(source, rest);
    if (authConfig) source.authConfigEncrypted = encryptSecret(JSON.stringify(authConfig));
    // 'syncFrequency' in dto: a schedule change (including clearing it back to unset/'manual') always
    // recomputes the next due time immediately, the same reasoning as create() above.
    if ('syncFrequency' in dto) source.nextScheduledSyncAt = computeNextScheduledSync(dto.syncFrequency, new Date());
    source.updatedBy = actorId ?? null;
    const saved = await this.sources.save(source);

    await this.audit.record({
      moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
      entityId: id,
      action: AUDIT_ACTION.UPDATE,
      oldValue,
      // Never a credential or an address: only THAT the connection was replaced.
      newValue: { name: saved.name, code: saved.code, enabled: saved.enabled, ...(authConfig ? { connectionUpdated: true } : {}) },
      performedBy: actorId,
    });

    return this.toResponse(saved, await this.secretState(id), access);
  }

  async remove(id: number, actorId?: number): Promise<{ deleted: true }> {
    const source = await this.findOneEntity(id);
    if (source.isSystem) throw new ConflictException('The built-in Manual source can never be deleted.');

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

  /** Stateless — tests connection details directly (never a saved source's own secret), so the catalog's
   *  configure form can offer "Test connection" before Save. A real outbound HTTP call (SSRF-guarded —
   *  see connection-test.util.ts); never reports success without one. For the connection access (the platform
   *  administrator, or full access to the integration part): refused below the route too. */
  async testConnection(dto: TestConnectionDto, access: IntegrationAccess = FULL_ACCESS): Promise<TestConnectionResultDto> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    return testHttpConnection(dto);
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

  async findOneEntity(id: number): Promise<IntegrationSource> {
    const source = await this.sources.findOne({ where: { id } });
    if (!source) throw new NotFoundException(ERROR_MESSAGES.INTEGRATION_SOURCE_NOT_FOUND);
    return source;
  }

  /** What the encrypted columns hold — read with a narrow select (they are `select: false` everywhere else) and reduced to booleans before anything leaves this service. */
  private async secretState(id: number): Promise<SecretState> {
    const row = await this.sources.findOne({
      where: { id },
      select: { id: true, authConfigEncrypted: true, webhookSecretEncrypted: true },
    });
    return {
      hasAuth: Boolean(row?.authConfigEncrypted),
      hasWebhook: Boolean(row?.webhookSecretEncrypted),
      hasBaseUrl: this.storedConnectionHasBaseUrl(row?.authConfigEncrypted),
    };
  }

  /** Whether the stored connection names a base URL — decrypted here and reduced to a boolean; a blob that cannot be read counts as "not entered". */
  private storedConnectionHasBaseUrl(encrypted?: string | null): boolean {
    if (!encrypted) return false;
    try {
      return hasBaseUrl(JSON.parse(decryptSecret(encrypted)));
    } catch {
      return false;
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
      enabled: source.enabled,
      supportedEntities: business ? (source.supportedEntities ?? null) : null,
      fieldMapping: business ? ((source.fieldMapping as Record<string, string> | null) ?? null) : null,
      ownershipRules: business ? ((source.ownershipRules as Record<string, string[]> | null) ?? null) : null,
      syncDirection: business ? ((source.syncDirection as IntegrationSourceResponseDto['syncDirection']) ?? null) : null,
      syncFrequency: business ? (source.syncFrequency ?? null) : null,
      lastSyncedAt: business && source.lastSyncedAt ? source.lastSyncedAt.toISOString() : null,
      nextScheduledSyncAt: business && source.nextScheduledSyncAt ? source.nextScheduledSyncAt.toISOString() : null,
      connection: {
        configured: !requiresConnection(source.sourceType) || state.hasBaseUrl,
        canManage: access.connection,
        health: null,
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
