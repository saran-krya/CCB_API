import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { IntegrationSource } from './integration-source.entity';

/**
 * What ONE integration source saves about how its client's REST API is called and read, for ONE entity type: the request (method, path below the Base URL, constant query parameters, headers and body, the
 * entity-type, paging and change-time parameters) and how the answer is read (where the records, ids, parents, change times, cursors and fields are) — the engine's own `ProfileEntityDefinition`, as JSON.
 * See api-definition/api-definition.types.ts and docs/INTEGRATION_ENGINE.md ("API definitions").
 *
 * A source with rows here runs on THEM: they replace what its provider profile and API style would have asked (`withSourceDefinitions`); a source with none runs on its profile and style exactly as it always
 * has. The set of entity types a source has a row for is the set it can supply. Rows are validated before they are stored (api-definition.parser.ts) and again when they are loaded — a row that no longer
 * passes is not used. Nothing secret is ever stored here: credentials live in the source's encrypted connection, and a definition that names one is refused.
 *
 * `(source, entityType)` is unique: one definition per entity type. Deleting the source deletes its definitions.
 */
@Entity('integration_source_api_definitions')
@Index('UQ_isad_source_entity', ['source', 'entityType'], { unique: true })
export class IntegrationSourceApiDefinition {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id', foreignKeyConstraintName: 'FK_isad_source' })
  source!: IntegrationSource;

  /** The entity type, in `MappedEntityType`'s spelling (a VARCHAR, validated by the service, so the set of entity types can grow without a schema change). */
  @Column({ name: 'entity_type', type: 'varchar', length: 32 })
  entityType!: string;

  /** The definition: the engine's request and response shape (`ProfileEntityDefinition`). */
  @Column({ name: 'definition', type: 'json' })
  definition!: Record<string, unknown>;

  /** The version of the JSON shape (`API_DEFINITION_FORMAT_VERSION`). */
  @Column({ name: 'format_version', type: 'int', default: 1 })
  formatVersion!: number;

  /** Where it came from: custom (typed in the editor), template (started from a pattern CCB ships) or converted (from the source's earlier provider profile and API style). Information only. */
  @Column({ name: 'origin', type: 'varchar', length: 20, default: 'custom' })
  origin!: string;

  /** How many times this definition has been saved (1 for the first); only a save that changes something counts. */
  @Column({ name: 'definition_version', type: 'int', default: 1 })
  definitionVersion!: number;

  @Column({ name: 'created_by', type: 'int', nullable: true })
  createdBy!: number | null;

  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
