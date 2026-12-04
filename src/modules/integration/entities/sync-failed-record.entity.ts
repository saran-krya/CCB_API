import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { IntegrationSource } from './integration-source.entity';
import { MappedEntityType, PERSISTED_ENTITY_TYPES } from './entity-source-mapping.entity';

/**
 * The retry queue of the synchronization engine: one row per external record that is currently NOT in CCB because processing it failed, for as long as that stays true.
 *
 * Why it exists. An incremental run asks the source for what changed since the newest change it has already applied. A record that failed has no applied change — so, without this, the run after the failure
 * would start past it and the record would be skipped for ever (the source never changes it again). The engine therefore starts every incremental fetch at the OLDEST change time in this queue (or the normal
 * high-water mark, whichever is earlier): the failed record is offered again, and a record whose cause has been fixed — a parent that arrived, a mapping that was corrected, a transient error that passed —
 * is written and leaves the queue. `sync_record_results` is history and is pruned; this table is state and is not.
 *
 * `(source, entityType, externalId)` is unique, so a record that keeps failing is ONE row with a growing `attempts`, never a pile. A row is removed the moment the record is processed successfully (created,
 * updated, adopted, skipped as unchanged) — or, for a failure that no retry can cure, stays visible (`retryable = false`) until an administrator changes the data or the mapping, or dismisses it.
 */
@Entity('sync_failed_records')
@Index('UQ_sync_failed_record', ['source', 'entityType', 'externalId'], { unique: true })
@Index('IDX_sync_failed_source_entity', ['source', 'entityType'])
export class SyncFailedRecord {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_sfr_source' })
  source!: IntegrationSource;

  @Column({ name: 'entity_type', type: 'enum', enum: PERSISTED_ENTITY_TYPES })
  entityType!: MappedEntityType;

  @Column({ name: 'external_id', type: 'varchar', length: 150 })
  externalId!: string;

  /** The external system's own change time of the record that failed — the point an incremental fetch must reach back to so the record is offered again. NULL when the source gave none. */
  @Column({ name: 'external_updated_at', type: 'datetime', precision: 6, nullable: true })
  externalUpdatedAt!: Date | null;

  @Column({ name: 'error_message', type: 'varchar', length: 500 })
  errorMessage!: string;

  /** A retry might succeed (an unresolved parent, a transient error) — versus a problem in the record's own data or the source's mapping that fails identically until it is changed. */
  @Column({ type: 'boolean', default: true })
  retryable!: boolean;

  @Column({ type: 'int', unsigned: true, default: 1 })
  attempts!: number;

  @Column({ name: 'first_failed_at', type: 'datetime', precision: 6 })
  firstFailedAt!: Date;

  @Column({ name: 'last_failed_at', type: 'datetime', precision: 6 })
  lastFailedAt!: Date;

  /** The execution that last failed this record, for the link to its history. */
  @Column({ name: 'last_execution_id', type: 'int', nullable: true })
  lastExecutionId!: number | null;

  /**
   * WHY it failed, when the reason is a reference to a parent: `parent_not_synced` (this source has not sent the parent yet — ends when it does), `parent_ambiguous`, `parent_gone` or `missing_reference` (the
   * record names none). NULL for every other failure. The parent is always one of THIS source's own records: nothing is looked up in another source. Structure only — the sentence a person reads is `error_message`.
   */
  @Column({ name: 'failure_kind', type: 'varchar', length: 30, nullable: true })
  failureKind!: string | null;

  /** The entity type of the parent the record could not find (`properties` for a master meter). NULL unless `failure_kind` is a parent failure. */
  @Column({ name: 'parent_entity_type', type: 'varchar', length: 32, nullable: true })
  parentEntityType!: string | null;

  /** The parent reference exactly as the record carried it. NULL unless the record named one. */
  @Column({ name: 'parent_external_id', type: 'varchar', length: 150, nullable: true })
  parentExternalId!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
