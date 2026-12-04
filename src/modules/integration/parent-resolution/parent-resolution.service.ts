import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSource } from '../entities/integration-source.entity';
import { PARENT_ENTITY_TYPE, PARENT_FIELD_NAME } from '../integration.constants';

/** Why a parent could not be resolved. */
export type ParentFailureKind =
  /** The record names no parent at all — its own data is incomplete (a retry cannot help). */
  | 'missing_reference'
  /** This source maps no parent with that id (yet). Ends when the source sends the parent: retryable. */
  | 'parent_not_synced'
  /** Two DIFFERENT records of this source answer to that id (one record's id is another record's alias): CCB never chooses. */
  | 'parent_ambiguous'
  /** The parent is mapped but the CCB record it is linked to no longer exists (a stale link). */
  | 'parent_gone';

export interface ParentFailure {
  ok: false;
  kind: ParentFailureKind;
  /** The sentence a person reads. */
  message: string;
  /** The parent reference as the record sent it. */
  reference?: string;
  /** The external id looked for. */
  parentExternalId?: string;
}

/** The parent a reference meant: the CCB record, and the identity (external id of THIS source) that says so. */
export interface ParentMatch {
  entityId: number;
  externalId: string;
  /** Resolved through the record's ALIAS (its second identifier at the source), not through its external id. Absent when the external id matched. */
  viaAlias?: boolean;
}

export interface ParentFound {
  ok: true;
  /** The CCB foreign-key field of the child (`communityId`, `propertyId`, `masterMeterId`) with the parent's CCB id; empty for an entity type that has no parent. */
  fields: Record<string, unknown>;
  parent: ParentMatch | null;
}

export type ParentResolution = ParentFound | ParentFailure;

/** The tables the live-record check reads — a closed list, never built from input. Every one soft-deletes (`deleted_at`, BaseEntity). */
const TABLE: Readonly<Record<MappedEntityType, string>> = {
  [MappedEntityType.COMMUNITY]: 'communities',
  [MappedEntityType.PROPERTY]: 'properties',
  [MappedEntityType.UNIT]: 'units',
  [MappedEntityType.MASTER_METER]: 'master_meters',
  [MappedEntityType.SUB_METER]: 'sub_meters',
};

const NOUN: Readonly<Record<MappedEntityType, string>> = {
  [MappedEntityType.COMMUNITY]: 'community',
  [MappedEntityType.PROPERTY]: 'property',
  [MappedEntityType.UNIT]: 'unit',
  [MappedEntityType.MASTER_METER]: 'master meter',
  [MappedEntityType.SUB_METER]: 'sub meter',
};

const PLURAL: Readonly<Record<MappedEntityType, string>> = {
  [MappedEntityType.COMMUNITY]: 'communities',
  [MappedEntityType.PROPERTY]: 'properties',
  [MappedEntityType.UNIT]: 'units',
  [MappedEntityType.MASTER_METER]: 'master meters',
  [MappedEntityType.SUB_METER]: 'sub meters',
};

/**
 * PARENT RESOLUTION — the ONE place that turns the parent reference a synchronized record carries (a property's community, a unit's property, a sub meter's master meter) into the CCB record it means.
 * Preview, create, update, retry and the held-meter path all come through here, so they can never decide differently.
 *
 * THE RULE: a parent is looked up ONLY in the running source's own identity records (`entity_source_mappings`). Company A's units find their property among Company A's properties; Company B's
 * sub meters find their master meter among Company B's master meters. Another source is never consulted, there is no link or scope to configure, and a reference is never matched against a CCB primary
 * key, a name or a code CCB happens to hold.
 *   1. the record of this source whose EXTERNAL ID the reference is, and the record whose ALIAS (`external_alias`: its second identifier at this source — the system's own primary key, say) it is. Two
 *      different records answering one reference are an ambiguity CCB will not guess at;
 *   2. the CCB record the mapping points at must still exist (not soft-deleted): a stale link fails the record with its own sentence instead of surfacing later as a bare "not found";
 *   3. nothing answers: the parent has not been synced — it is not in what this source sends (yet).
 * Reads only — a preview and a real run decide identically. Nothing here writes a mapping, creates a record, or settles an ambiguity.
 */
@Injectable()
export class ParentResolutionService {
  constructor(
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    private readonly dataSource: DataSource,
  ) {}

  /** The CCB parent of a record that names `reference` as its parent, or why it cannot be found. An entity type with no parent (a community, a master meter) resolves to nothing, successfully. */
  async resolve(source: Pick<IntegrationSource, 'id' | 'name'>, entityType: MappedEntityType, reference: string | undefined): Promise<ParentResolution> {
    const parentType = PARENT_ENTITY_TYPE[entityType];
    if (!parentType) return { ok: true, fields: {}, parent: null };
    if (!reference || reference.trim() === '') return { ok: false, kind: 'missing_reference', message: `${entityType} record is missing its required parent reference.` };

    const hits = await this.hitsIn(source, parentType, reference);
    if (hits.length === 0) {
      return {
        ok: false,
        kind: 'parent_not_synced',
        reference,
        parentExternalId: reference,
        message: `Parent ${parentType} (external id "${reference}") was not found among the ${PLURAL[parentType]} of "${source.name}". A parent is looked up only in the same source: make that source send the ${NOUN[parentType]} (or correct the reference), then retry.`,
      };
    }
    const settled = await this.settle(source, parentType, reference, hits);
    if (!settled.ok) return settled;
    const field = PARENT_FIELD_NAME[entityType];
    return { ok: true, fields: field ? { [field]: settled.match.entityId } : {}, parent: settled.match };
  }

  /** The records of THIS source a reference can mean: the record whose external id it is and the record whose alias it is. Two different records are two meanings. */
  private async hitsIn(source: Pick<IntegrationSource, 'id' | 'name'>, targetType: MappedEntityType, reference: string): Promise<Array<{ entityId: number; viaAlias: boolean }>> {
    const hits: Array<{ entityId: number; viaAlias: boolean }> = [];
    const byId = await this.mappings.findOne({ where: { source: { id: source.id }, externalId: reference, entityType: targetType } });
    if (byId) hits.push({ entityId: byId.entityId, viaAlias: false });
    const byAlias = await this.mappings.findOne({ where: { source: { id: source.id }, externalAlias: reference, entityType: targetType } });
    if (byAlias && !hits.some((hit) => hit.entityId === byAlias.entityId)) hits.push({ entityId: byAlias.entityId, viaAlias: true });
    return hits;
  }

  /** What the records that answer a reference say: ONE live CCB record resolves it, two different live records are an ambiguity, records that are all gone are a stale mapping. */
  private async settle(source: Pick<IntegrationSource, 'id' | 'name'>, targetType: MappedEntityType, reference: string, hits: ReadonlyArray<{ entityId: number; viaAlias: boolean }>): Promise<{ ok: true; match: ParentMatch } | ParentFailure> {
    const alive = new Map<number, boolean>();
    for (const hit of hits) if (!alive.has(hit.entityId)) alive.set(hit.entityId, await this.liveRecordExists(targetType, hit.entityId));
    const live = hits.filter((hit) => alive.get(hit.entityId));

    if (live.length === 1) return { ok: true, match: { entityId: live[0].entityId, externalId: reference, ...(live[0].viaAlias ? { viaAlias: true } : {}) } };
    if (live.length > 1) {
      const where = live.map((hit) => `CCB id ${hit.entityId}${hit.viaAlias ? ' (by its alias)' : ''}`).join(', ');
      return {
        ok: false,
        kind: 'parent_ambiguous',
        reference,
        parentExternalId: reference,
        message: `The ${NOUN[targetType]} id "${reference}" means different CCB ${PLURAL[targetType]} within "${source.name}" (${where}) — one record's id is another record's alias — so CCB will not choose one. Make the ids unique in that source, then retry.`,
      };
    }
    return {
      ok: false,
      kind: 'parent_gone',
      reference,
      parentExternalId: reference,
      message: `The ${NOUN[targetType]} "${reference}" of "${source.name}" is linked to a CCB ${NOUN[targetType]} (id ${hits[0].entityId}) that no longer exists, so the link is stale. Sync it again, then retry.`,
    };
  }

  /**
   * Whether the source holds a link of this type that is still marked present at the source but whose CCB record no longer exists (deleted). One indexed lookup that stops at the first. The engine reads an entity
   * type IN FULL when this is true, because an incremental window never offers a record the source has not changed — and a stale link can only be repaired by reading its record again.
   */
  async hasStaleLinks(sourceId: number, entityType: MappedEntityType): Promise<boolean> {
    const rows: unknown = await this.dataSource.query(
      `SELECT 1 AS stale FROM \`entity_source_mappings\` m WHERE m.source_id = ? AND m.entity_type = ? AND m.source_status = 'present' AND NOT EXISTS (SELECT 1 FROM \`${TABLE[entityType]}\` t WHERE t.id = m.entity_id AND t.deleted_at IS NULL) LIMIT 1`,
      [sourceId, entityType],
    );
    return Array.isArray(rows) && rows.length > 0;
  }

  /** Whether the CCB record is still there (not deleted). */
  async liveRecordExists(entityType: MappedEntityType, id: number): Promise<boolean> {
    const rows: unknown = await this.dataSource.query(`SELECT 1 AS present FROM \`${TABLE[entityType]}\` WHERE id = ? AND deleted_at IS NULL LIMIT 1`, [id]);
    return Array.isArray(rows) && rows.length > 0;
  }
}
