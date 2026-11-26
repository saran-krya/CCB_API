import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { IntegrationSource } from './integration-source.entity';

/** The Community/Property/Unit hierarchy entity this mapping row refers to — one string enum shared by every
 *  mapping, not a separate FK per entity, so another entity type needs no migration here later (just a new value).
 *  Matches the spelling AUDIT_MODULE already uses for these modules (`communities`/`properties`/`units`) so the
 *  two vocabularies don't drift apart. Development and Phase are no longer hierarchy levels (see
 *  PERSISTED_ENTITY_TYPES below for what the database column still allows). */
export enum MappedEntityType {
  COMMUNITY = 'communities',
  PROPERTY = 'properties',
  UNIT = 'units',
}

/** The values the `entity_type` database ENUM columns (here and on `sync_record_results`) are declared with.
 *  ARCHIVE ONLY: `developments` and `phases` were hierarchy levels until they were removed (docs/DEVELOPMENT_PHASE_RETIREMENT.md),
 *  and a database that synced while they existed may hold mapping / result rows with those values. They stay in the column
 *  definition, in the original order, so TypeORM's metadata equals the database and a schema sync can never shrink the ENUM
 *  (which would fail on, or silently rewrite, those rows). Nothing in the application produces or accepts them any more:
 *  every code path is typed on `MappedEntityType`. */
export const PERSISTED_ENTITY_TYPES = ['communities', 'developments', 'phases', 'properties', 'units'];

/**
 * One (entityType, entityId) record's reference inside one registered IntegrationSource — Phase 1 of the
 * source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). A single generic table instead of
 * `external_id`/`source_id` columns duplicated across every entity: avoids five near-identical
 * migrations now and a sixth whenever another entity needs this later, and lets one record be mapped to
 * MORE THAN ONE external source at once (e.g. both an ERP and a PMS reference the same Property).
 *
 * Absence of a row for a given (entityType, entityId) means "created manually, local" — the state of every
 * Community/Property/Unit in this database today. Nothing writes a row here yet; Phase 2's
 * sync framework is the first real writer. `syncHash` is unused until then (present now so Phase 2 needs no
 * further migration).
 *
 * Two unique indexes enforce real duplicate-detection guarantees Phase 2 will depend on:
 *  - `(entityType, entityId, source_id)`: at most one mapping per record per source.
 *  - `(source_id, externalId, entityType)`: two different local rows can never claim the same external id from
 *    the same source — the DB-level guard this codebase currently has for none of its own natural keys on
 *    Unit (verified: Unit.unitNumber has no DB uniqueness at all, app-layer-only).
 */
@Entity('entity_source_mappings')
@Index('UQ_esm_entity_source', ['entityType', 'entityId', 'source'], { unique: true })
@Index('UQ_esm_source_external', ['source', 'externalId', 'entityType'], { unique: true })
export class EntitySourceMapping {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'entity_type', type: 'enum', enum: PERSISTED_ENTITY_TYPES })
  entityType!: MappedEntityType;

  @Column({ name: 'entity_id', type: 'int' })
  entityId!: number;

  @ManyToOne(() => IntegrationSource, { nullable: false })
  @JoinColumn({ name: 'source_id' })
  source!: IntegrationSource;

  @Column({ name: 'external_id', type: 'varchar', length: 150 })
  externalId!: string;

  /** The external system's own last-modified timestamp for this record, when it reports one — for a future
   *  staleness comparison. Not the same as `lastSyncedAt` (CCB's own clock). */
  @Column({ name: 'external_updated_at', type: 'datetime', nullable: true })
  externalUpdatedAt!: Date | null;

  @Column({ name: 'last_synced_at', type: 'datetime', nullable: true })
  lastSyncedAt!: Date | null;

  /** A hash of the last-applied external payload, for Phase 2's idempotency check (skip a sync write whose
   *  payload hasn't changed since last time). Unused in Phase 1. */
  @Column({ name: 'sync_hash', type: 'varchar', length: 64, nullable: true })
  syncHash!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
