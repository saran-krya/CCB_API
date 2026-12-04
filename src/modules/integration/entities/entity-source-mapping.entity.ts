import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { IntegrationSource } from './integration-source.entity';

/** The Community/Property/Unit hierarchy entity this mapping row refers to — one string enum shared by every
 *  mapping, not a separate FK per entity, so another entity type needs no migration here later (just a new value).
 *  Matches the spelling AUDIT_MODULE already uses for these modules (`communities`/`properties`/`units`) so the
 *  two vocabularies don't drift apart. The hierarchy is Community -> Property -> Unit; Development and Phase no longer exist. */
export enum MappedEntityType {
  COMMUNITY = 'communities',
  PROPERTY = 'properties',
  UNIT = 'units',
  /** Meter master data (the `master_meters` / `sub_meters` inventory tables). Synced after Unit; a meter is created in stock, never installed by the sync. */
  MASTER_METER = 'master_meters',
  SUB_METER = 'sub_meters',
}

/** The values the `entity_type` database ENUM columns (here and on `sync_record_results`) are declared with: exactly the types of
 *  MappedEntityType, in the same order, so TypeORM's metadata equals the database. (Development and Phase were once part of the
 *  ENUM; migration 1799910000000-DropRetiredLegacyTables removed the two values.) */
export const PERSISTED_ENTITY_TYPES = ['communities', 'properties', 'units', 'master_meters', 'sub_meters'];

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
// the record's second identifier at the source (`externalAlias`) identifies at most one record per source and entity type; any number of records have none (NULLs never collide)
@Index('UQ_esm_source_alias', ['source', 'entityType', 'externalAlias'], { unique: true })
@Index('IDX_esm_source_entity_status', ['source', 'entityType', 'sourceStatus'])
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

  /**
   * The record's SECOND identifier at the source, when the connection reads one (`ResponseSelectors.aliasIdPath` — the system's own primary key, say, where `external_id` is a business code). It sits BESIDE
   * `external_id` and never replaces it: a reference that names the record by this value resolves to it (ParentResolutionService), among THIS source's own records only — no other source
   * is ever consulted. It is the SOURCE's identifier — never a CCB primary key, which stays `entity_id`. NULL: the record carries none (or it is the external id itself, which is never stored twice).
   */
  @Column({ name: 'external_alias', type: 'varchar', length: 150, nullable: true })
  externalAlias!: string | null;

  /** The external system's own last-modified timestamp for this record, when it reports one — compared with what the source offers next to tell a late or replayed delivery from a newer one. Not the same as
   *  `lastSyncedAt` (CCB's own clock). Kept to the MICROSECOND (`datetime(6)`, migration 1799950000000): a column without fractional seconds rounds, so a source version of 11:11:23.532 became 11:11:24 and
   *  the record that had just been applied looked "older than the version CCB already holds" for ever. */
  @Column({ name: 'external_updated_at', type: 'datetime', precision: 6, nullable: true })
  externalUpdatedAt!: Date | null;

  @Column({ name: 'last_synced_at', type: 'datetime', nullable: true })
  lastSyncedAt!: Date | null;

  /** A hash of the last-applied external payload, for Phase 2's idempotency check (skip a sync write whose
   *  payload hasn't changed since last time). Unused in Phase 1. */
  @Column({ name: 'sync_hash', type: 'varchar', length: 64, nullable: true })
  syncHash!: string | null;

  /**
   * The record EXACTLY as the source last sent it: every attribute under the source's own names, whether or not CCB has a column for it. It is what makes the CCB record's values checkable against the source — an
   * attribute CCB has no column for, a number it had to round to its column's places, a category word it stores as its own code, a field the source did not send at all (CCB's default may stand in a NOT NULL column)
   * are all here as sent. When the source nests a record's attributes under a `fields` object, this is the WHOLE record: its own id (the third-party primary key `externalId` is made of), its change time to the precision the
   * source sent (`externalUpdatedAt` holds milliseconds), its parent's id and the `fields` object as sent — a mapping made while only the `fields` were kept has them at the top level until its next synchronization.
   * NULL: none has been kept yet (a mapping made before this column existed fills it at its next synchronization). Never applied to a CCB record, never edited by CCB.
   */
  @Column({ name: 'source_record', type: 'json', nullable: true })
  sourceRecord!: Record<string, unknown> | null;

  /** What the source REPORTED beside the fields it owns (a meter's unit / property reference, floor ...), kept for review and never applied. NULL when it reported nothing. */
  @Column({ name: 'external_context', type: 'json', nullable: true })
  externalContext!: Record<string, unknown> | null;

  /** A meter's list values (meterType, meterSize, communicationType, unitOfMeasure) EXACTLY as the source last sent them, kept beside the CCB codes the meter stores — a value mapping turned them into those codes, this is what the source said. NULL when the source sent none (and for every other entity type). */
  @Column({ name: 'external_values', type: 'json', nullable: true })
  externalValues!: Record<string, string> | null;

  /** The external id of this record's PARENT as the source last reported it (a Property's community, a Unit's property) — compared with the next report to notice that the parent changed at the source. */
  @Column({ name: 'external_parent_id', type: 'varchar', length: 150, nullable: true })
  externalParentId!: string | null;

  /** When a listing last offered this record (even one whose content had not changed). Together with `sourceStatus` this is how a record that has vanished from the source is noticed. */
  @Column({ name: 'last_seen_at', type: 'datetime', nullable: true })
  lastSeenAt!: Date | null;

  /** Where the record stands AT THE SOURCE: `present`, `missing` (a complete listing no longer offers it), `inactive` (it says it is no longer in use) or `deleted` (it carries a deleted-at marker). Never the CCB record's own status. */
  @Column({ name: 'source_status', type: 'enum', enum: ['present', 'missing', 'inactive', 'deleted'], default: 'present' })
  sourceStatus!: 'present' | 'missing' | 'inactive' | 'deleted';

  /** When the record was first noticed to be missing / inactive / deleted at the source; NULL while it is present. */
  @Column({ name: 'missing_since', type: 'datetime', nullable: true })
  missingSince!: Date | null;

  /** Why a person must look at this record, when one must (a unit that vanished from the source but has a customer or an open meter assignment, a parent change that was held back). NULL: nothing waits. */
  @Column({ name: 'review_reason', type: 'varchar', length: 255, nullable: true })
  reviewReason!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
