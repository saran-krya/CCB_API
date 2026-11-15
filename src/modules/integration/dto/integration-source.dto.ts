import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsArray, IsEnum, IsIn, IsObject, IsOptional, IsBoolean, IsString, IsUrl, MaxLength, ValidateIf } from 'class-validator';
import { IntegrationSourceType, ProviderKey } from '../entities/integration-source.entity';
import { SYNC_DIRECTION, SyncDirection } from '../integration.constants';

export class CreateIntegrationSourceDto {
  @ApiProperty({ example: 'Acme PMS' })
  @IsString()
  @MaxLength(120)
  name!: string;

  @ApiProperty({ example: 'ACME_PMS' })
  @IsString()
  @MaxLength(50)
  code!: string;

  @ApiProperty({ enum: IntegrationSourceType })
  @IsEnum(IntegrationSourceType)
  sourceType!: IntegrationSourceType;

  /** Which "Add Integration" catalog card this was registered from — see ProviderKey's own doc comment.
   *  Omit for a source registered through the plain manual form. */
  @ApiPropertyOptional({ enum: ProviderKey })
  @IsEnum(ProviderKey)
  @IsOptional()
  providerKey?: ProviderKey | null;

  @ApiPropertyOptional({ default: true })
  @IsBoolean()
  @IsOptional()
  enabled?: boolean;

  @ApiPropertyOptional({ type: [String], example: ['property', 'unit'] })
  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  supportedEntities?: string[];

  /** Whatever this source's future sync needs to authenticate (an API key, a bearer token, ...) — encrypted
   *  at rest immediately, never echoed back by any read. Optional: a source can be registered before its
   *  credentials are known. */
  @ApiPropertyOptional({ description: 'Stored encrypted; never returned by any read.' })
  @IsObject()
  @IsOptional()
  authConfig?: Record<string, unknown>;

  /** External field name -> CCB field name. Captured now so the catalog's "mapping setup" step has somewhere
   *  to save to; nothing reads this yet (Phase 2's sync framework is the first consumer — see
   *  docs/SOURCE_REGISTRY_FOUNDATION.md). */
  @ApiPropertyOptional({ description: 'External field name -> CCB field name. Not yet applied by anything.' })
  @IsObject()
  @IsOptional()
  fieldMapping?: Record<string, string>;

  /** entityType -> the master-data fields this source may claim ownership of. Validated server-side against
   *  OWNABLE_FIELDS_BY_ENTITY (integration.constants.ts) — a billing/meter/cooling/operational field can never
   *  be accepted here, by construction, not just by convention. Captured now; not yet enforced anywhere
   *  (Phase 2's sync framework is the first consumer). */
  @ApiPropertyOptional({ description: 'entityType -> ownable field names. Rejected if any field is outside the allow-list.' })
  @IsObject()
  @IsOptional()
  ownershipRules?: Record<string, string[]>;

  @ApiPropertyOptional({ enum: Object.values(SYNC_DIRECTION) })
  @IsIn(Object.values(SYNC_DIRECTION))
  @IsOptional()
  syncDirection?: SyncDirection;

  /** A cron expression, or the literal 'webhook' — Phase 2 concern, unused today beyond storage. */
  @ApiPropertyOptional({ example: 'manual' })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  syncFrequency?: string;
}

export class UpdateIntegrationSourceDto extends PartialType(CreateIntegrationSourceDto) {}

export class IntegrationSourceResponseDto {
  @ApiProperty() id!: number;
  @ApiProperty() name!: string;
  @ApiProperty() code!: string;
  @ApiProperty({ enum: IntegrationSourceType }) sourceType!: IntegrationSourceType;
  @ApiPropertyOptional({ enum: ProviderKey }) providerKey!: ProviderKey | null;
  @ApiProperty() enabled!: boolean;
  @ApiPropertyOptional({ type: [String] }) supportedEntities!: string[] | null;
  @ApiPropertyOptional() fieldMapping!: Record<string, string> | null;
  @ApiPropertyOptional() ownershipRules!: Record<string, string[]> | null;
  @ApiPropertyOptional({ enum: Object.values(SYNC_DIRECTION) }) syncDirection!: SyncDirection | null;
  @ApiPropertyOptional() syncFrequency!: string | null;
  @ApiPropertyOptional({ description: 'When SyncOrchestratorService last finished a run for this source.' }) lastSyncedAt!: string | null;
  @ApiPropertyOptional({ description: 'When SyncSchedulerService will next attempt this source.' }) nextScheduledSyncAt!: string | null;
  @ApiProperty({ description: 'Whether a webhook secret is currently stored, never the secret itself.' })
  webhookSecretConfigured!: boolean;
  @ApiProperty({ description: 'Whether an authConfig secret is currently stored, never the secret itself.' })
  authConfigured!: boolean;
  @ApiProperty() isSystem!: boolean;
  @ApiPropertyOptional() updatedBy!: number | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty() updatedAt!: string;
}

/** POST /integration-sources/:id/webhook-secret — the only place the webhook secret is ever readable, and
 *  only once, at the moment it is (re)generated. */
export class RegenerateWebhookSecretResponseDto {
  @ApiProperty() webhookSecret!: string;
}

/** POST /integration-sources/test-connection — stateless: tests connection details directly, independent of
 *  any saved IntegrationSource, so the catalog's configure form can offer "Test connection" before Save.
 *  Only ever used for the generic-REST-shaped providers (Custom PMS/EPMS, Other ERP/CRM, Generic REST API):
 *  no adapter exists for Salesforce/SAP/Oracle's own APIs, so the frontend never offers this for those. */
export class TestConnectionDto {
  @ApiProperty({ example: 'https://api.example.com/health' })
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true, require_tld: false })
  @MaxLength(500)
  baseUrl!: string;

  @ApiPropertyOptional({ enum: ['none', 'api_key', 'bearer', 'basic'], default: 'none' })
  @IsIn(['none', 'api_key', 'bearer', 'basic'])
  @IsOptional()
  authType?: 'none' | 'api_key' | 'bearer' | 'basic';

  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) apiKey?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(100) apiKeyHeader?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) bearerToken?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(200) basicUsername?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(500) basicPassword?: string;

  @ValidateIf((o) => o.headers !== undefined)
  @IsObject()
  @ApiPropertyOptional()
  headers?: Record<string, string>;
}

export class TestConnectionResultDto {
  @ApiProperty() reachable!: boolean;
  @ApiPropertyOptional() statusCode?: number;
  @ApiProperty() message!: string;
  @ApiProperty() latencyMs!: number;
}
