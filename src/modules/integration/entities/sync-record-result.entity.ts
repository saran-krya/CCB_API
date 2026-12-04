import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { SyncExecution } from './sync-execution.entity';
import { MappedEntityType, PERSISTED_ENTITY_TYPES } from './entity-source-mapping.entity';

export enum SyncRecordAction {
  CREATED = 'created',
  UPDATED = 'updated',
  SKIPPED = 'skipped',
  FAILED = 'failed',
  CONFLICT = 'conflict',
  /** An external meter that looks like one CCB already holds: nothing was created or changed, the record waits in the meter review queue (`review_id`). For master data: the record needs a person (a parent change or an archive that was held back — the reason is in `error_message`). */
  REVIEW = 'review',
  /** An existing CCB record that no source had mapped was matched to this external record by its natural key and linked to it. Its owned fields were then brought up to date like any update. */
  ADOPTED = 'adopted',
  /** The record vanished from (or was marked inactive / deleted at) the source and was archived in CCB — never deleted. */
  ARCHIVED = 'archived',
  /** A record that had been archived because it left the source came back and was reactivated. */
  REACTIVATED = 'reactivated',
}

export enum ConflictResolution {
  PENDING = 'pending',
  KEPT_CCB = 'kept_ccb',
  APPLIED_EXTERNAL = 'applied_external',
}

/**
 * Phase 2 — one row per external record processed within a `SyncExecution` ("Record successful and failed
 * records separately" / "Failed record details" / per-record "Retry" from the spec). This is the ONLY place
 * sync-time failures and conflicts are visible at that granularity — `SyncExecution` itself only carries
 * aggregate counts.
 *
 * `action = 'conflict'`: the external payload disagreed with CCB's current value on a field this source is
 * allowed to own, but a DIFFERENT enabled source already owns a live mapping for the same CCB record and
 * supplied a different value more recently — see `SyncOrchestratorService`'s own doc comment for the exact
 * rule. The conflicting field is never applied silently; `conflictDetails` records exactly what disagreed,
 * and `conflictResolution` starts `pending` until an administrator reconciles it (or it is deliberately left
 * `pending` forever, which simply means "CCB's existing value was kept").
 */
@Entity('sync_record_results')
@Index('IDX_sync_record_results_execution', ['execution'])
@Index('IDX_sync_record_results_action', ['action'])
export class SyncRecordResult extends BaseEntity {
  @ManyToOne(() => SyncExecution, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'execution_id' })
  execution!: SyncExecution;

  @Column({ name: 'entity_type', type: 'enum', enum: PERSISTED_ENTITY_TYPES })
  entityType!: MappedEntityType;

  @Column({ name: 'external_id', type: 'varchar', length: 150 })
  externalId!: string;

  /** The CCB record this external id resolved to — set once matched or created, `null` for a record that
   *  failed before a CCB entity could be identified/created (e.g. an unresolved parent reference). */
  @Column({ name: 'ccb_entity_id', type: 'int', nullable: true })
  ccbEntityId?: number | null;

  @Column({ type: 'enum', enum: SyncRecordAction })
  action!: SyncRecordAction;

  @Column({ name: 'error_message', type: 'varchar', length: 500, nullable: true })
  errorMessage?: string | null;

  /** Only meaningful when `action = 'failed'` — whether a retry might succeed (a transient network/5xx
   *  condition) versus a validation problem that will fail identically every time until the source data or
   *  the field mapping itself changes. Drives whether "Retry" is offered for this specific row. */
  @Column({ type: 'boolean', default: false })
  retryable!: boolean;

  @Column({ name: 'conflict_details', type: 'json', nullable: true })
  conflictDetails?: { field: string; ccbValue: unknown; externalValue: unknown; conflictingSourceId: number }[] | null;

  @Column({ name: 'conflict_resolution', type: 'enum', enum: ConflictResolution, nullable: true })
  conflictResolution?: ConflictResolution | null;

  /** The meter review item this record was held as (`action = 'review'`). */
  @Column({ name: 'review_id', type: 'int', nullable: true })
  reviewId?: number | null;
}
