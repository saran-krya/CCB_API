import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { AllowlistEntry, ExpectationConfig, PausedReason, RetryPolicy, ScheduleType, SourceHealth } from '../reading-source.constants';

/**
 * One registered METER READING source (decision D1: its own registry, separate from the master-data `integration_sources`). Each source carries its own
 * adapter, configuration, mapping, schedule, status and run history.
 *
 * `authConfigEncrypted` / `webhookSecretEncrypted` use the same AES-256-GCM recipe as every other stored secret (`common/utils/encryption.util.ts`) and are
 * `select: false`: no read path returns them — responses carry `authConfigured` / `webhookConfigured` booleans only.
 *
 * `adapterKey` is a plain string checked against the adapter registry (not a database enum), so a new adapter needs no schema change.
 * The legacy SFTP source (`isLegacy`) represents the original environment-configured SFTP ingestion: its connection stays in the `SFTP_*` variables.
 */
@Entity('reading_sources')
export class ReadingSource {
  @PrimaryGeneratedColumn()
  id!: number;

  @Index('UQ_reading_sources_code', { unique: true })
  @Column({ type: 'varchar', length: 50 })
  code!: string;

  @Column({ type: 'varchar', length: 120 })
  name!: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  description!: string | null;

  @Column({ name: 'adapter_key', type: 'varchar', length: 60 })
  adapterKey!: string;

  @Column({ name: 'is_legacy', type: 'boolean', default: false })
  isLegacy!: boolean;

  @Column({ type: 'boolean', default: true })
  enabled!: boolean;

  @Column({ type: 'boolean', default: false })
  paused!: boolean;

  @Column({ name: 'paused_reason', type: 'varchar', length: 30, nullable: true })
  pausedReason!: PausedReason | null;

  /** Non-secret adapter configuration (host, path, URL, topics, pagination …). */
  @Column({ name: 'config_json', type: 'json', nullable: true })
  config!: Record<string, unknown> | null;

  @Column({ name: 'auth_config_encrypted', type: 'text', nullable: true, select: false })
  authConfigEncrypted!: string | null;

  @Column({ name: 'mapping_json', type: 'json', nullable: true })
  mapping!: Record<string, unknown> | null;

  @Column({ name: 'schedule_type', type: 'varchar', length: 20, default: ScheduleType.MANUAL })
  scheduleType!: ScheduleType;

  @Column({ name: 'schedule_value', type: 'varchar', length: 100, nullable: true })
  scheduleValue!: string | null;

  /** IANA zone of the cron schedule and of the expected-delivery cut-off. */
  @Column({ type: 'varchar', length: 60, default: 'Asia/Dubai' })
  timezone!: string;

  @Column({ name: 'retry_policy_json', type: 'json', nullable: true })
  retryPolicy!: RetryPolicy | null;

  /** Consecutive failed runs after which the circuit opens and polling stops. */
  @Column({ name: 'breaker_threshold', type: 'int', unsigned: true, default: 5 })
  breakerThreshold!: number;

  /** Decision D9: the private / LAN hosts this source may reach (exact hosts, each approved by a SUPER_ADMIN). */
  @Column({ name: 'network_allowlist_json', type: 'json', nullable: true })
  networkAllowlist!: AllowlistEntry[] | null;

  @Column({ name: 'expectation_json', type: 'json', nullable: true })
  expectation!: ExpectationConfig | null;

  /** Decision D4: raw payloads are kept until this many days old — and NEVER deleted while this is null. */
  @Column({ name: 'retention_days', type: 'int', unsigned: true, nullable: true })
  retentionDays!: number | null;

  /** Where an incremental pull resumes (cursor / `updatedSince`), written after a successful run. */
  @Column({ name: 'checkpoint_json', type: 'json', nullable: true })
  checkpoint!: Record<string, unknown> | null;

  @Column({ name: 'webhook_secret_encrypted', type: 'text', nullable: true, select: false })
  webhookSecretEncrypted!: string | null;

  @Column({ name: 'health_status', type: 'varchar', length: 20, default: SourceHealth.IDLE })
  healthStatus!: SourceHealth;

  @Column({ name: 'last_attempt_at', type: 'datetime', precision: 6, nullable: true })
  lastAttemptAt!: Date | null;

  @Column({ name: 'last_success_at', type: 'datetime', precision: 6, nullable: true })
  lastSuccessAt!: Date | null;

  @Column({ name: 'last_failure_at', type: 'datetime', precision: 6, nullable: true })
  lastFailureAt!: Date | null;

  @Column({ name: 'last_error', type: 'varchar', length: 500, nullable: true })
  lastError!: string | null;

  @Column({ name: 'consecutive_failures', type: 'int', unsigned: true, default: 0 })
  consecutiveFailures!: number;

  /** When the scheduler next starts this source (null for manual / push / stream). */
  @Column({ name: 'next_run_at', type: 'datetime', precision: 6, nullable: true })
  nextRunAt!: Date | null;

  /** Stream sources: the last message received (the worker's heartbeat). */
  @Column({ name: 'last_message_at', type: 'datetime', precision: 6, nullable: true })
  lastMessageAt!: Date | null;

  /** The last day (in the source's time zone) the missing-reading scan has judged for this source; the scan resumes the day after it. NULL = never scanned. */
  @Column({ name: 'last_gap_scan_date', type: 'date', nullable: true })
  lastGapScanDate!: string | null;

  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
