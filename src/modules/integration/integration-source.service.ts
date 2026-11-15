import { BadRequestException, ConflictException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { encryptSecret } from '../../common/utils/encryption.util';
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
import { OWNABLE_FIELDS_BY_ENTITY } from './integration.constants';
import { computeNextScheduledSync } from './sync/sync-orchestrator.service';

/** The one seeded, non-deletable, always-enabled source every existing Community/Development/Phase/Property/Unit
 *  row implicitly belongs to (it has no row in entity_source_mappings — see that entity's own doc comment). */
export const INTERNAL_MANUAL_SOURCE_CODE = 'INTERNAL_MANUAL';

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

  async create(dto: CreateIntegrationSourceDto, actorId?: number): Promise<IntegrationSourceResponseDto> {
    const existing = await this.sources.findOne({ where: { code: dto.code } });
    if (existing) throw new ConflictException(`A source with code "${dto.code}" already exists.`);
    this.assertValidOwnershipRules(dto.ownershipRules);

    const { authConfig, ...rest } = dto;
    const now = new Date();
    const source = this.sources.create({
      ...rest,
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
      newValue: { name: saved.name, code: saved.code, sourceType: saved.sourceType, enabled: saved.enabled },
      performedBy: actorId,
    });

    return this.toResponse(saved, Boolean(authConfig));
  }

  async findAll(): Promise<IntegrationSourceResponseDto[]> {
    const rows = await this.sources.find({ order: { createdAt: 'ASC' } });
    return Promise.all(rows.map((row) => this.toResponseWithAuthFlag(row)));
  }

  async findOne(id: number): Promise<IntegrationSourceResponseDto> {
    const row = await this.findOneEntity(id);
    return this.toResponseWithAuthFlag(row);
  }

  async update(id: number, dto: UpdateIntegrationSourceDto, actorId?: number): Promise<IntegrationSourceResponseDto> {
    const source = await this.findOneEntity(id);

    if (dto.code && dto.code !== source.code) {
      const exists = await this.sources.findOne({ where: { code: dto.code } });
      if (exists) throw new ConflictException(`A source with code "${dto.code}" already exists.`);
    }
    if (source.isSystem && dto.enabled === false) {
      throw new ConflictException('The built-in Manual source can never be disabled.');
    }
    this.assertValidOwnershipRules(dto.ownershipRules);

    const oldValue = { name: source.name, code: source.code, enabled: source.enabled };
    const { authConfig, ...rest } = dto;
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
      newValue: { name: saved.name, code: saved.code, enabled: saved.enabled },
      performedBy: actorId,
    });

    return this.toResponse(saved, Boolean(authConfig) || undefined);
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
   *  see connection-test.util.ts); never reports success without one. */
  async testConnection(dto: TestConnectionDto): Promise<TestConnectionResultDto> {
    return testHttpConnection(dto);
  }

  /** Issues a brand-new webhook secret (replacing any previous one), encrypted at rest the same way
   *  `authConfigEncrypted` is. Returned in PLAIN TEXT exactly once, in this response only — never logged,
   *  never retrievable again afterward (same one-time-reveal discipline every secret in this codebase
   *  follows). The caller must copy it into the external system's own webhook configuration immediately. */
  async regenerateWebhookSecret(id: number, actorId?: number): Promise<RegenerateWebhookSecretResponseDto> {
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

  private async toResponseWithAuthFlag(source: IntegrationSource): Promise<IntegrationSourceResponseDto> {
    const withSecrets = await this.sources.findOne({
      where: { id: source.id },
      select: { id: true, authConfigEncrypted: true, webhookSecretEncrypted: true },
    });
    return this.toResponse(source, Boolean(withSecrets?.authConfigEncrypted), Boolean(withSecrets?.webhookSecretEncrypted));
  }

  private toResponse(source: IntegrationSource, authConfigured?: boolean, webhookSecretConfigured?: boolean): IntegrationSourceResponseDto {
    return {
      id: source.id,
      name: source.name,
      code: source.code,
      sourceType: source.sourceType,
      providerKey: source.providerKey ?? null,
      enabled: source.enabled,
      supportedEntities: source.supportedEntities ?? null,
      fieldMapping: source.fieldMapping as Record<string, string> | null ?? null,
      ownershipRules: source.ownershipRules as Record<string, string[]> | null ?? null,
      syncDirection: (source.syncDirection as IntegrationSourceResponseDto['syncDirection']) ?? null,
      syncFrequency: source.syncFrequency ?? null,
      lastSyncedAt: source.lastSyncedAt ? source.lastSyncedAt.toISOString() : null,
      nextScheduledSyncAt: source.nextScheduledSyncAt ? source.nextScheduledSyncAt.toISOString() : null,
      webhookSecretConfigured: Boolean(webhookSecretConfigured),
      authConfigured: Boolean(authConfigured),
      isSystem: source.isSystem,
      updatedBy: source.updatedBy ?? null,
      createdAt: source.createdAt.toISOString(),
      updatedAt: source.updatedAt.toISOString(),
    };
  }
}
