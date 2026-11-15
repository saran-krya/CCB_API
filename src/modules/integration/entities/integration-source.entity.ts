import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Who/what creates and maintains Community/Development/Phase/Property/Unit records. INTERNAL_MANUAL is
 *  seeded once (see IntegrationSourceService.onModuleInit) and is the implicit source of every record that
 *  has no row in `entity_source_mappings` — i.e. every record in this database today. The others are placeholders
 *  for a future integration; none has a live sync wired up yet (Phase 1 is foundation only). */
export enum IntegrationSourceType {
  INTERNAL_MANUAL = 'internal_manual',
  CLIENT = 'client',
  EPMS = 'epms',
  PMS = 'pms',
  ERP = 'erp',
  CRM = 'crm',
  OTHER_EXTERNAL = 'other_external',
  /** Test/development only — selects `MockAdapter` (deterministic, in-memory, no network — see its own doc
   *  comment) instead of `GenericRestAdapter`. Never offered in the "Add Integration" catalog or the manual
   *  form's source-type dropdown (CCB_WEB's `SOURCE_TYPE_OPTIONS` deliberately omits it) — reachable only by
   *  a direct API call, e.g. from an automated test or a deliberate admin verification of the sync engine. */
  TEST_MOCK = 'test_mock',
}

/** The "Add Integration" provider catalog (CCB_WEB) — a UX preset on top of `sourceType`, not a separate
 *  capability: picking one of these pre-fills name/sourceType and shows a provider-shaped configuration
 *  form, but what actually gets stored is the same `IntegrationSource` row every other source uses. No
 *  adapter/OAuth flow exists for ANY of these yet (that is Phase 2's sync framework) — `providerKey` only
 *  lets the UI show the right form again on Edit and badge a row as "preconfigured" vs. a source created
 *  through the plain manual form (`providerKey: null`). Kept as a validated enum (not a free string) so a
 *  typo can never silently create an unrecognized provider the catalog UI would then fail to render. */
export enum ProviderKey {
  SALESFORCE_CRM = 'salesforce_crm',
  SAP_ERP = 'sap_erp',
  ORACLE_ERP = 'oracle_erp',
  CUSTOM_PMS = 'custom_pms',
  CUSTOM_EPMS = 'custom_epms',
  OTHER_ERP = 'other_erp',
  OTHER_CRM = 'other_crm',
  GENERIC_REST_API = 'generic_rest_api',
}

/**
 * One registered data source for Community/Development/Phase/Property/Unit master data — Phase 1 of the
 * source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). Modeled on `EmailTemplate`
 * (`src/modules/email-template/entities/email-template.entity.ts`): a named, admin-managed row with
 * `isSystem`/`updatedBy`, gated the same way (`@Roles(...ADMINISTRATOR_ROLES)`, not a delegable `@Permission`)
 * because it can hold a third-party credential.
 *
 * `authConfigEncrypted` uses the exact same AES-256-GCM recipe as `SmtpConfig.passwordEncrypted`
 * (`src/common/utils/encryption.util.ts`) and is `select: false` for the same reason — every read except the
 * one that actually needs to call out gets `authConfigured: boolean` instead (see
 * IntegrationSourceService.toResponse), never the secret itself.
 *
 * `fieldMapping`/`ownershipRules`/`conflictPolicy` are Phase 2 concerns, now live: see
 * `SyncOrchestratorService`. `syncDirection`/`syncFrequency` were Phase 1 placeholders, now interpreted by
 * `SyncSchedulerService` (`syncFrequency`: `'manual'` (default) | `'every_15_minutes'` | `'hourly'` | `'daily'`
 * | a raw cron expression | the literal `'webhook'`, meaning "no polling schedule — only webhook-driven").
 */
@Entity('integration_sources')
export class IntegrationSource {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 50 })
  code!: string;

  @Column({ name: 'source_type', type: 'enum', enum: IntegrationSourceType })
  sourceType!: IntegrationSourceType;

  /** Which "Add Integration" catalog card created this row, if any — null for the seeded INTERNAL_MANUAL
   *  row and for anything registered through the plain manual form. Purely a UI/presentation hint (see the
   *  enum's own doc comment); nothing server-side branches on it. */
  @Column({ name: 'provider_key', type: 'enum', enum: ProviderKey, nullable: true })
  providerKey!: ProviderKey | null;

  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  /** Entity-type strings this source may be mapped against, e.g. ['community','property'] — see
   *  EntitySourceMapping's own doc comment for the full list this must be a subset of. Null means "not yet
   *  configured" (true for every row until Phase 2 actually uses it). */
  @Column({ name: 'supported_entities', type: 'json', nullable: true })
  supportedEntities!: string[] | null;

  @Column({ name: 'sync_direction', type: 'varchar', length: 20, nullable: true })
  syncDirection!: string | null;

  /** A cron expression, or the literal 'webhook' — Phase 2 concern, unused today. */
  @Column({ name: 'sync_frequency', type: 'varchar', length: 100, nullable: true })
  syncFrequency!: string | null;

  @Column({ name: 'field_mapping', type: 'json', nullable: true })
  fieldMapping!: Record<string, unknown> | null;

  @Column({ name: 'ownership_rules', type: 'json', nullable: true })
  ownershipRules!: Record<string, unknown> | null;

  @Column({ name: 'conflict_policy', type: 'varchar', length: 50, nullable: true })
  conflictPolicy!: string | null;

  /** AES-256-GCM ciphertext (encryptSecret/decryptSecret) of whatever auth config this source's future sync
   *  needs (an API key, a bearer token, ...) — shape is intentionally opaque JSON-in-a-string, not a fixed
   *  column per credential type, since a future source's auth scheme isn't known yet. `select: false`: see
   *  the entity doc comment above. */
  @Column({ name: 'auth_config_encrypted', type: 'text', nullable: true, select: false })
  authConfigEncrypted!: string | null;

  /** True only for the one seeded INTERNAL_MANUAL row — never deletable, never disableable (see
   *  IntegrationSourceService.remove/setEnabled), the same convention as `EmailTemplate.isSystem`. */
  @Column({ name: 'is_system', type: 'boolean', default: false })
  isSystem!: boolean;

  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  /** Phase 2: when `SyncOrchestratorService.runSync()` last finished with status SUCCEEDED or
   *  PARTIALLY_FAILED for this source (a fully FAILED run does not advance this — see
   *  `sync-orchestrator.service.ts`). `null` until the first run ever completes. */
  @Column({ name: 'last_synced_at', type: 'datetime', precision: 6, nullable: true })
  lastSyncedAt!: Date | null;

  /** Phase 2: when `SyncSchedulerService`'s cron tick will next attempt this source, computed from
   *  `syncFrequency` after each run. `null` for `syncFrequency` of `'manual'`/`'webhook'`/unset. */
  @Column({ name: 'next_scheduled_sync_at', type: 'datetime', precision: 6, nullable: true })
  nextScheduledSyncAt!: Date | null;

  /** Phase 2: HMAC secret for verifying `POST /integration-sources/:id/webhook` deliveries — same
   *  AES-256-GCM-at-rest / `select: false` discipline as `authConfigEncrypted` above. `null` until an
   *  administrator generates one (see IntegrationSourceService.regenerateWebhookSecret). */
  @Column({ name: 'webhook_secret_encrypted', type: 'text', nullable: true, select: false })
  webhookSecretEncrypted!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
