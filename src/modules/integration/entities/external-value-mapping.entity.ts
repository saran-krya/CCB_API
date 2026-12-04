import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { IntegrationSource } from './integration-source.entity';

/** The entity types a value mapping can be configured for: the two meter kinds (the only synced entities with list-backed fields). Same spelling as `MappedEntityType`. */
export const VALUE_MAPPING_ENTITY_TYPES = ['master_meters', 'sub_meters'] as const;
export type ValueMappingEntityType = (typeof VALUE_MAPPING_ENTITY_TYPES)[number];

/**
 * What ONE integration source's word for a list value means in CCB: for this source, on this kind of meter, in this field, the external value `BTU` is the CCB Meter type `thermal-energy`.
 *
 * Why it exists. A meter's type, size, communication type and unit of measure are values of CCB's managed lists (Settings > Lists) and a meter stores the list value's CODE. A provider has its own
 * vocabulary for them, and CCB must never guess what a provider's word means or add it to a list on its own. An administrator states the meaning here, once, and every later synchronization of that
 * source resolves the word through it (SyncOrchestratorService -> ExternalValueMappingService.resolve): the meter keeps the CCB code, the original word is kept beside the source mapping
 * (`entity_source_mappings.external_values`).
 *
 * A mapping applies to one source only (another source may use the same word for something else). `lovCategory` names the list the code belongs to (it is fixed by the field) and `lovCode` the list value
 * it resolves to — which must be an ACTIVE value of that list at the time of the sync (a mapping to a value that was later deactivated is reported, never applied). `isActive = false` keeps a
 * mapping on file without using it.
 *
 * `(source, entityType, fieldName, externalValue)` is unique, compared the way every other CCB lookup is (case-insensitive), so `BTU` and `btu` are one word.
 */
@Entity('external_value_mappings')
@Index('UQ_evm_source_value', ['source', 'entityType', 'fieldName', 'externalValue'], { unique: true })
export class ExternalValueMapping {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_evm_source' })
  source!: IntegrationSource;

  @Column({ name: 'entity_type', type: 'enum', enum: [...VALUE_MAPPING_ENTITY_TYPES] })
  entityType!: ValueMappingEntityType;

  /** The meter field the word belongs to, by the name a source's field mapping targets: meterType, meterSize, communicationType, unitOfMeasure. */
  @Column({ name: 'field_name', type: 'varchar', length: 50 })
  fieldName!: string;

  /** The word exactly as the source sends it (trimmed). */
  @Column({ name: 'external_value', type: 'varchar', length: 255 })
  externalValue!: string;

  /** The CCB list (LOV category) the code belongs to: fixed by the field, kept so a mapping reads on its own. */
  @Column({ name: 'lov_category', type: 'varchar', length: 100 })
  lovCategory!: string;

  /** The CCB list value's code the word resolves to. */
  @Column({ name: 'lov_code', type: 'varchar', length: 100 })
  lovCode!: string;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive!: boolean;

  @Column({ name: 'created_by', type: 'int', nullable: true })
  createdBy!: number | null;

  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
