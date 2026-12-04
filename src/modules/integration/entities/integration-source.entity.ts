import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Who/what creates and maintains Community/Property/Unit records. INTERNAL_MANUAL is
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

/**
 * How a source's records reach CCB. `api`: CCB reads them from the system's REST API, on demand or on a schedule (a connection, a sync). `file`: a person uploads a CSV / Excel export of the
 * records and CCB imports it (no connection, no schedule). Both end in the same engine — the same identity, validation, idempotency, history and retry rules — and neither looks at another source.
 */
export const INGESTION_METHOD = {
  API: 'api',
  FILE: 'file',
} as const;
export type IngestionMethod = (typeof INGESTION_METHOD)[keyof typeof INGESTION_METHOD];
export const INGESTION_METHODS: readonly IngestionMethod[] = [INGESTION_METHOD.API, INGESTION_METHOD.FILE];

/** The keys of the provider profiles CCB ships with (provider-profile/built-in-profiles.ts) — NOT the list of keys a source may hold. `integration_sources.provider_key` is a VARCHAR(50)
 *  validated against the Provider Profile Registry (docs/PROVIDER_PROFILES.md): the registry, not this enum, decides which providers exist, which are implemented, which are templates and which
 *  are only planned. Kept so the built-in profiles and the code that names them cannot drift apart by a typo. */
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

  /** The provider profile this source is bound to (provider-profile/): which "Add Integration" catalog entry created it — null for the seeded INTERNAL_MANUAL row and for anything registered through the
   *  plain manual form, which run on the default profile (`generic_rest_api`). The server DOES branch on it: the registry decides whether the source may be enabled and synchronized, and what request the
   *  engine sends for each entity. A VARCHAR validated against the registry (it was an ENUM of eight keys until migration 1799800000000). */
  @Column({ name: 'provider_key', type: 'varchar', length: 50, nullable: true })
  providerKey!: string | null;

  /** The version of the provider profile this source was registered (or last re-bound) against. NULL = the source predates provider profiles: it runs on version 1 of its provider — the original CCB
   *  Generic REST contract — whatever versions exist later. */
  @Column({ name: 'profile_version', type: 'int', nullable: true })
  profileVersion!: number | null;

  /** How this source's records reach CCB: read from its REST API (`api`, the default — every source that existed before this column) or uploaded as a CSV / Excel file (`file`). Fixed when the source is registered. */
  @Column({ name: 'ingestion_method', type: 'varchar', length: 10, default: INGESTION_METHOD.API })
  ingestionMethod!: IngestionMethod;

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

  /** What this source says about the shape of the system it reads on top of its provider profile: the table and the id / updated-at / parent / status / deleted-at columns behind each entity type, page size,
   *  request timeout, incremental overlap and what to do with records that vanish (see provider-profile/connector-settings.ts). Names only — never a host, a header or a credential. NULL: the profile's own. */
  @Column({ name: 'connector_settings', type: 'json', nullable: true })
  connectorSettings!: Record<string, unknown> | null;

  /** How many runs in a row have failed for this source (a scheduled run that cannot even start counts); 0 after any run that got through. Drives the scheduler's back-off so a broken source is not retried every minute. */
  @Column({ name: 'consecutive_failures', type: 'int', unsigned: true, default: 0 })
  consecutiveFailures!: number;

  @Column({ name: 'last_failure_at', type: 'datetime', precision: 6, nullable: true })
  lastFailureAt!: Date | null;

  /** The last failure in a sentence (sanitized: never a URL, a header or a credential). Cleared by the next run that succeeds. */
  @Column({ name: 'last_error', type: 'varchar', length: 500, nullable: true })
  lastError!: string | null;

  /** The result of the last finished run — 'succeeded', 'partially_failed' or 'failed' (a run that could not start counts as failed). */
  @Column({ name: 'last_sync_status', type: 'varchar', length: 20, nullable: true })
  lastSyncStatus!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
