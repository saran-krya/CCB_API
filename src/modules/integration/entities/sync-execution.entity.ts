import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { IntegrationSource } from './integration-source.entity';

/** How a sync execution was started. */
export enum SyncTriggerType {
  MANUAL = 'manual',
  SCHEDULED = 'scheduled',
  WEBHOOK = 'webhook',
  /** A person uploaded a CSV / Excel file to a source that is fed by files (one run per file). */
  FILE_IMPORT = 'file_import',
}

export enum SyncType {
  FULL = 'full',
  INCREMENTAL = 'incremental',
}

export enum SyncExecutionStatus {
  RUNNING = 'running',
  SUCCEEDED = 'succeeded',
  FAILED = 'failed',
  PARTIALLY_FAILED = 'partially_failed',
}

/**
 * Phase 2 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md) — one row per run of
 * `SyncOrchestratorService.runSync()`, whether triggered manually, by `SyncSchedulerService`'s cron tick, or
 * by an inbound webhook. This is domain-specific sync history (record counts, per-entity-type checkpoints
 * for safe resume) — distinct from `TaskRunLog` (Phase 5's generic "did the scheduler tick itself run OK"
 * observability, which `SyncSchedulerService` also writes to via `TaskRunLogService.record()`, same as every
 * other `@Cron` job in this codebase). Two different questions, two different tables, same reasoning as
 * `TaskRunLog`'s own doc comment for why it does NOT try to hold this level of per-record detail.
 *
 * `checkpoint` is written only after a page's records are ALL durably persisted (their own
 * `EntitySourceMapping.lastSyncedAt`/`syncHash` committed) — "persist synchronization checkpoints only after
 * successful processing" — so a killed process resumes from the last fully-processed page, never silently
 * skipping or reprocessing records it already finished with unclear side effects.
 */
@Entity('sync_executions')
@Index('IDX_sync_executions_source_started_at', ['source', 'startedAt'])
@Index('IDX_sync_executions_status', ['status'])
export class SyncExecution extends BaseEntity {
  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'source_id' })
  source!: IntegrationSource;

  @Column({ name: 'trigger_type', type: 'enum', enum: SyncTriggerType })
  triggerType!: SyncTriggerType;

  @Column({ name: 'sync_type', type: 'enum', enum: SyncType })
  syncType!: SyncType;

  /** Which of the five hierarchy entity types this run covers (a subset of the source's own
   *  `supportedEntities`) — e.g. "Sync Selected Entities" sets this to just the ones the admin picked. */
  @Column({ name: 'entity_types', type: 'json' })
  entityTypes!: string[];

  @Column({ type: 'enum', enum: SyncExecutionStatus, default: SyncExecutionStatus.RUNNING })
  status!: SyncExecutionStatus;

  @Column({ name: 'started_at', type: 'datetime', precision: 6 })
  startedAt!: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 6, nullable: true })
  finishedAt?: Date | null;

  @Column({ name: 'records_fetched', type: 'int', unsigned: true, default: 0 })
  recordsFetched!: number;

  @Column({ name: 'records_created', type: 'int', unsigned: true, default: 0 })
  recordsCreated!: number;

  @Column({ name: 'records_updated', type: 'int', unsigned: true, default: 0 })
  recordsUpdated!: number;

  @Column({ name: 'records_skipped', type: 'int', unsigned: true, default: 0 })
  recordsSkipped!: number;

  @Column({ name: 'records_failed', type: 'int', unsigned: true, default: 0 })
  recordsFailed!: number;

  /** A short, human-readable outcome note (same discipline as `TaskRunLog.resultSummary`) — never a full
   *  stack trace. Per-record detail lives in `SyncRecordResult`, not here. */
  @Column({ name: 'error_summary', type: 'varchar', length: 500, nullable: true })
  errorSummary?: string | null;

  /** Per-entity-type progress: `{ [entityType]: { cursor?: string, updatedSince?: string } }` — what the run asked the source for and where it stands (the screens and an investigation read it; the NEXT
   *  incremental run does not resume from it: its starting point is the newest applied change, held back by the retry queue — see SyncOrchestratorService.resolveUpdatedSince). `lifecycleWarnings` carries the
   *  lifecycle step's safety notices (nothing archived because the source returned nothing, or too much vanished at once). */
  @Column({ type: 'json', nullable: true })
  checkpoint?: Record<string, unknown> | null;

  @Column({ name: 'triggered_by', type: 'int', nullable: true })
  triggeredBy?: number | null;
}
