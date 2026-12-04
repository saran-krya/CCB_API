import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { IntegrationSource } from './integration-source.entity';
import { VALUE_MAPPING_ENTITY_TYPES, type ValueMappingEntityType } from './external-value-mapping.entity';

/** Why a source's word could not be turned into a CCB list value. */
export type ExternalValueIssueReason = 'unmapped' | 'inactive_mapping' | 'invalid_code';

/**
 * The words of a source that CCB could not resolve — the administrator's to-do list for the value mappings. One row per (source, entity type, field, word): a synchronization that meets
 * the same unresolved word again only counts it (`occurrences`) and moves `lastSeenAt`, so the list stays as short as the number of DIFFERENT words, however many meters send them.
 *
 *   unmapped          no mapping exists and the word is not itself an active CCB list value;
 *   inactive_mapping  a mapping exists but is switched off;
 *   invalid_code      a mapping exists but its CCB code is no longer an active value of the list.
 *
 * This is information, not a decision: nothing here maps, guesses or creates a list value. A row leaves the list when the word becomes resolvable (a mapping is saved for it, or the list gains the value)
 * or when an administrator dismisses it. The records that failed because of it wait in the retry queue (`sync_failed_records`) and are retried after the mapping is saved.
 */
@Entity('external_value_issues')
@Index('UQ_evi_source_value', ['source', 'entityType', 'fieldName', 'externalValue'], { unique: true })
export class ExternalValueIssue {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_evi_source' })
  source!: IntegrationSource;

  @Column({ name: 'entity_type', type: 'enum', enum: [...VALUE_MAPPING_ENTITY_TYPES] })
  entityType!: ValueMappingEntityType;

  @Column({ name: 'field_name', type: 'varchar', length: 50 })
  fieldName!: string;

  /** The word as the source sent it the first time it was met. */
  @Column({ name: 'external_value', type: 'varchar', length: 255 })
  externalValue!: string;

  @Column({ type: 'varchar', length: 20 })
  reason!: ExternalValueIssueReason;

  /** The sentence the failed record carries. */
  @Column({ type: 'varchar', length: 500 })
  message!: string;

  /** How many times a synchronization met the word unresolved (every attempt counts, a retry too). */
  @Column({ type: 'int', unsigned: true, default: 1 })
  occurrences!: number;

  @Column({ name: 'first_seen_at', type: 'datetime', precision: 6 })
  firstSeenAt!: Date;

  @Column({ name: 'last_seen_at', type: 'datetime', precision: 6 })
  lastSeenAt!: Date;

  /** The provider's id of the last meter that sent the word — a place to start looking. */
  @Column({ name: 'last_external_id', type: 'varchar', length: 150, nullable: true })
  lastExternalId!: string | null;

  @Column({ name: 'last_execution_id', type: 'int', nullable: true })
  lastExecutionId!: number | null;
}
