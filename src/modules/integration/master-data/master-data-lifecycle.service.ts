import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_ACTION, MASTER_DATA_AUDIT_ACTION } from '../../../audit/audit.constants';
import { StatusSource } from '../../../common/entities/status-source.enum';
import { Actor } from '../../../common/security/actor';
import { Community, CommunityStatus } from '../../community/entities/community.entity';
import { Property, PropertyStatus } from '../../property/entities/property.entity';
import { Unit, UnitStatus } from '../../unit/entities/unit.entity';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSource } from '../entities/integration-source.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { ConnectorSettings, effectiveMaxArchivePercent } from '../provider-profile/connector-settings';
import { auditModuleOf } from './master-data-adoption.service';

export type GoneKind = 'missing' | 'inactive' | 'deleted';

/** What the lifecycle step did with one record, for the sync history. `quiet`: nothing new to report (a held record that was already flagged with the same reason). */
export interface LifecycleOutcome {
  action: SyncRecordAction;
  entityId: number | null;
  message?: string;
  quiet?: boolean;
}

export interface ReconcileReport {
  mapped: number;
  missing: number;
  outcomes: Array<LifecycleOutcome & { externalId: string }>;
  /** Why nothing was archived although records are missing (an empty answer, or more missing than the safety limit); null when the step ran. */
  suppressed: string | null;
}

type LifecycleEntity = { id: number; status: string; statusSource?: StatusSource | null };

const LABEL: Partial<Record<MappedEntityType, string>> = {
  [MappedEntityType.COMMUNITY]: 'Community',
  [MappedEntityType.PROPERTY]: 'Property',
  [MappedEntityType.UNIT]: 'Unit',
};

/**
 * What happens in CCB when a record changes standing at its source: it disappears from a COMPLETE listing, says it is inactive, or carries a deleted marker — and what happens when it comes back.
 *
 * The rules, all of them about never destroying anything and never overruling a person:
 *  - CCB NEVER deletes a record because of a sync. A record that left the source is ARCHIVED (deleted/missing) or made INACTIVE (inactive at the source), with `status_source = external` so everyone can see
 *    the sync did it. History — readings, bills, customers, assignments — is untouched either way.
 *  - A record that is IN USE is not changed at all: a unit with a customer, an additional-unit link, an open meter assignment or a confirmed occupancy; a property or community that still has an active child.
 *    It is flagged for a person (`review_reason` on its mapping, a `review` result in the history) and left exactly as it is.
 *  - A record is reactivated when it comes back ONLY if the sync is what deactivated it (`status_source = external`); one a person deactivated or archived stays that way and is flagged instead.
 *  - Missing records are judged only against a COMPLETE listing, never when the listing was partial or failed, never when the source returned nothing at all, and never when more than the safety limit of an entity
 *    type's linked records vanish in one run (an RLS policy, a wrong filter or an outage must not archive a whole estate).
 */
@Injectable()
export class MasterDataLifecycleService {
  constructor(
    @InjectRepository(Community) private readonly communities: Repository<Community>,
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  /** Why a record cannot be archived or deactivated by a sync (it is in use), or null when it can. */
  async inUseReason(entityType: MappedEntityType, entityId: number): Promise<string | null> {
    if (entityType === MappedEntityType.UNIT) {
      const [row] = await this.dataSource.query(
        `SELECT
           (SELECT COUNT(*) FROM customers WHERE unit_id = ? AND deleted_at IS NULL) AS customers,
           (SELECT COUNT(*) FROM customer_additional_units cau JOIN customers c ON c.id = cau.customer_id WHERE cau.unit_id = ? AND c.deleted_at IS NULL) AS extra,
           (SELECT COUNT(*) FROM meter_assignments WHERE unit_id = ? AND effective_to IS NULL AND deleted_at IS NULL) AS assignments,
           (SELECT occupancy_status FROM units WHERE id = ?) AS occupancy`,
        [entityId, entityId, entityId, entityId],
      );
      const customers = Number(row?.customers ?? 0) + Number(row?.extra ?? 0);
      if (customers > 0) return `it has ${customers} customer link${customers === 1 ? '' : 's'}`;
      if (Number(row?.assignments ?? 0) > 0) return 'it has an open meter assignment';
      if (row?.occupancy === 'occupied') return 'it is occupied (a move-in was confirmed)';
      return null;
    }
    if (entityType === MappedEntityType.PROPERTY) {
      const [row] = await this.dataSource.query("SELECT COUNT(*) AS n FROM units WHERE property_id = ? AND deleted_at IS NULL AND unit_status = 'active'", [entityId]);
      const n = Number(row?.n ?? 0);
      return n > 0 ? `it still has ${n} active unit${n === 1 ? '' : 's'}` : null;
    }
    if (entityType === MappedEntityType.COMMUNITY) {
      const [row] = await this.dataSource.query("SELECT COUNT(*) AS n FROM properties WHERE community_id = ? AND deleted_at IS NULL AND property_status = 'active'", [entityId]);
      const n = Number(row?.n ?? 0);
      return n > 0 ? `it still has ${n} active propert${n === 1 ? 'y' : 'ies'}` : null;
    }
    return null;
  }

  private async load(entityType: MappedEntityType, entityId: number): Promise<LifecycleEntity | null> {
    if (entityType === MappedEntityType.COMMUNITY) return this.communities.findOne({ where: { id: entityId } });
    if (entityType === MappedEntityType.PROPERTY) return this.properties.findOne({ where: { id: entityId } });
    if (entityType === MappedEntityType.UNIT) return this.units.findOne({ where: { id: entityId } });
    return null;
  }

  private async saveStatus(entityType: MappedEntityType, entity: LifecycleEntity, status: string, statusSource: StatusSource): Promise<void> {
    const target = entity as LifecycleEntity & { status: string; statusSource: StatusSource };
    target.status = status;
    target.statusSource = statusSource;
    if (entityType === MappedEntityType.COMMUNITY) await this.communities.save(target as unknown as Community);
    else if (entityType === MappedEntityType.PROPERTY) await this.properties.save(target as unknown as Property);
    else await this.units.save(target as unknown as Unit);
  }

  private archivedStatus(entityType: MappedEntityType, kind: GoneKind): string {
    const inactive = kind === 'inactive';
    if (entityType === MappedEntityType.COMMUNITY) return inactive ? CommunityStatus.INACTIVE : CommunityStatus.ARCHIVED;
    if (entityType === MappedEntityType.PROPERTY) return inactive ? PropertyStatus.INACTIVE : PropertyStatus.ARCHIVED;
    return inactive ? UnitStatus.INACTIVE : UnitStatus.ARCHIVED;
  }

  /** `active` is the only status that is "in use"; for a target of `inactive`, an archived record is already beyond it. */
  private alreadyThere(entityType: MappedEntityType, current: string, target: string): boolean {
    if (current === target) return true;
    const archived = this.archivedStatus(entityType, 'deleted');
    return target !== archived && current === archived;
  }

  /** The record left its source (kind: missing | deleted) or says it is inactive: archive / deactivate it unless it is in use. Always updates what the mapping says about the record's standing at the source. */
  async markGone(source: Pick<IntegrationSource, 'id' | 'code'>, entityType: MappedEntityType, mapping: EntitySourceMapping, kind: GoneKind, reason: string, actor: Actor): Promise<LifecycleOutcome> {
    const now = new Date();
    mapping.sourceStatus = kind;
    mapping.missingSince = mapping.missingSince ?? now;
    const label = LABEL[entityType] ?? 'Record';

    const entity = await this.load(entityType, mapping.entityId);
    if (!entity) {
      mapping.reviewReason = null;
      await this.mappings.save(mapping);
      return { action: SyncRecordAction.SKIPPED, entityId: null, message: `${label} ${mapping.entityId} no longer exists in CCB.` };
    }

    const target = this.archivedStatus(entityType, kind);
    if (this.alreadyThere(entityType, entity.status, target)) {
      mapping.reviewReason = null;
      await this.mappings.save(mapping);
      return { action: SyncRecordAction.SKIPPED, entityId: entity.id, message: `${label} is already ${entity.status} in CCB.`, quiet: true };
    }

    const inUse = await this.inUseReason(entityType, entity.id);
    if (inUse) {
      const message = `${label} ${reason}, but ${inUse}: it was not changed. A person has to decide.`.slice(0, 255);
      const unchanged = mapping.reviewReason === message;
      mapping.reviewReason = message;
      await this.mappings.save(mapping);
      if (!unchanged) {
        await this.audit.record(
          { moduleName: auditModuleOf(entityType), entityId: entity.id, action: MASTER_DATA_AUDIT_ACTION.REVIEW_FLAG, newValue: { sourceId: source.id, sourceCode: source.code, externalId: mapping.externalId, reason, blockedBy: inUse } },
          undefined,
          actor,
        );
      }
      return { action: SyncRecordAction.REVIEW, entityId: entity.id, message, quiet: unchanged };
    }

    const before = entity.status;
    await this.saveStatus(entityType, entity, target, StatusSource.EXTERNAL);
    mapping.reviewReason = null;
    await this.mappings.save(mapping);
    await this.audit.record(
      {
        moduleName: auditModuleOf(entityType),
        entityId: entity.id,
        action: kind === 'inactive' ? AUDIT_ACTION.DEACTIVATE : MASTER_DATA_AUDIT_ACTION.ARCHIVE,
        oldValue: { status: before },
        newValue: { status: target, statusSource: StatusSource.EXTERNAL, sourceId: source.id, sourceCode: source.code, externalId: mapping.externalId, reason },
      },
      undefined,
      actor,
    );
    return { action: SyncRecordAction.ARCHIVED, entityId: entity.id, message: `${label} ${target === UnitStatus.INACTIVE ? 'made inactive' : 'archived'}: ${reason}.` };
  }

  /** The record is present and active at the source. Clears what the mapping says about a vanished record and reactivates the CCB record when — and only when — the sync is what deactivated it. */
  async reactivate(source: Pick<IntegrationSource, 'id' | 'code'>, entityType: MappedEntityType, mapping: EntitySourceMapping, actor: Actor): Promise<LifecycleOutcome | null> {
    if (mapping.sourceStatus === 'present' && !mapping.reviewReason) return null;
    const wasGone = mapping.sourceStatus !== 'present';
    mapping.sourceStatus = 'present';
    mapping.missingSince = null;
    const label = LABEL[entityType] ?? 'Record';

    const entity = await this.load(entityType, mapping.entityId);
    if (!entity) {
      mapping.reviewReason = null;
      await this.mappings.save(mapping);
      return null;
    }
    if (entity.status !== 'active') {
      if (entity.statusSource === StatusSource.EXTERNAL) {
        const before = entity.status;
        await this.saveStatus(entityType, entity, 'active', StatusSource.EXTERNAL);
        mapping.reviewReason = null;
        await this.mappings.save(mapping);
        await this.audit.record(
          { moduleName: auditModuleOf(entityType), entityId: entity.id, action: MASTER_DATA_AUDIT_ACTION.REACTIVATE, oldValue: { status: before }, newValue: { status: 'active', sourceId: source.id, sourceCode: source.code, externalId: mapping.externalId } },
          undefined,
          actor,
        );
        return { action: SyncRecordAction.REACTIVATED, entityId: entity.id, message: `${label} reactivated: it is back at the source.` };
      }
      const message = `${label} is back at the source, but a person made it ${entity.status} in CCB: it was not reactivated automatically.`;
      const unchanged = mapping.reviewReason === message;
      mapping.reviewReason = message;
      await this.mappings.save(mapping);
      return { action: SyncRecordAction.REVIEW, entityId: entity.id, message, quiet: unchanged };
    }
    mapping.reviewReason = null;
    await this.mappings.save(mapping);
    return wasGone ? { action: SyncRecordAction.REACTIVATED, entityId: entity.id, message: `${label} is back at the source.` } : null;
  }

  /**
   * After a COMPLETE listing of `entityType`: every linked record that is still marked present but was not offered is gone. Applies the safety rules of the class comment and returns what was done.
   * `seen` holds every external id the listing offered (readable or not).
   */
  async reconcileMissing(source: Pick<IntegrationSource, 'id' | 'code'>, entityType: MappedEntityType, seen: ReadonlySet<string>, settings: ConnectorSettings | null, actor: Actor): Promise<ReconcileReport> {
    const mapped = await this.mappings.find({ where: { source: { id: source.id }, entityType, sourceStatus: 'present' } });
    const unseen = mapped.filter((mapping) => !seen.has(mapping.externalId));
    const report: ReconcileReport = { mapped: mapped.length, missing: unseen.length, outcomes: [], suppressed: null };
    if (unseen.length === 0) return report;

    if (seen.size === 0) {
      report.suppressed = `The source returned no ${entityType} at all while CCB holds ${mapped.length} linked record(s): nothing was archived. An empty answer usually means the key cannot read the table (a row-level security policy), not that everything was deleted.`;
      return report;
    }

    // A link whose CCB record is already gone, to a record the source no longer offers, has nothing left to archive: it is only a STALE link. It is marked missing (the mapping row is kept) and left out of the safety limit's
    // arithmetic, so phantom links can neither suppress the archiving of records that really are in CCB nor be counted again by every later run.
    const missing: EntitySourceMapping[] = [];
    const stale: EntitySourceMapping[] = [];
    for (const mapping of unseen) ((await this.load(entityType, mapping.entityId)) ? missing : stale).push(mapping);
    for (const mapping of stale) {
      const outcome = await this.markGone(source, entityType, mapping, 'missing', 'is no longer offered by the source', actor);
      report.outcomes.push({ ...outcome, quiet: true, externalId: mapping.externalId });
    }
    const linked = mapped.length - stale.length;
    report.mapped = linked;
    report.missing = missing.length;
    if (missing.length === 0) return report;

    const percent = effectiveMaxArchivePercent(settings);
    const allowed = Math.max(1, Math.floor((linked * percent) / 100));
    if (missing.length > allowed) {
      report.suppressed = `${missing.length} of ${linked} linked ${entityType} are missing from the source, more than the ${percent}% safety limit: nothing was archived. If they really were removed, raise the limit in the connector settings and run a full sync again.`;
      return report;
    }
    for (const mapping of missing) {
      const outcome = await this.markGone(source, entityType, mapping, 'missing', 'is no longer offered by the source', actor);
      report.outcomes.push({ ...outcome, externalId: mapping.externalId });
    }
    return report;
  }

  /**
   * May a unit follow its source to another property? Not when it is in use (customers, an open meter assignment, a confirmed occupancy — a person must move it), and not when the target property already holds
   * a live unit with the same number (the database guard would refuse it anyway; this says so in words). Properties and communities are always allowed to follow.
   */
  async checkReparent(entityType: MappedEntityType, entityId: number, newParentEntityId: number): Promise<{ allowed: true } | { allowed: false; reason: string; hold: boolean }> {
    if (entityType !== MappedEntityType.UNIT) return { allowed: true };
    const inUse = await this.inUseReason(entityType, entityId);
    if (inUse) return { allowed: false, hold: true, reason: `Its property changed at the source, but ${inUse}: the unit was not moved. A person has to move it.` };
    const [row] = await this.dataSource.query(
      'SELECT COUNT(*) AS n FROM units t JOIN units u ON u.id = ? WHERE t.property_id = ? AND t.deleted_at IS NULL AND t.id <> u.id AND t.unit_number = u.unit_number',
      [entityId, newParentEntityId],
    );
    if (Number(row?.n ?? 0) > 0) return { allowed: false, hold: false, reason: 'Its property changed at the source, but the new property already has a unit with this number, so it was not moved.' };
    return { allowed: true };
  }

  /** Flags a mapping for a person (reason on the mapping, audit row). Returns whether the flag is new. */
  async flagForReview(source: Pick<IntegrationSource, 'id' | 'code'>, entityType: MappedEntityType, mapping: EntitySourceMapping, reason: string, actor: Actor): Promise<boolean> {
    const message = reason.slice(0, 255);
    if (mapping.reviewReason === message) return false;
    mapping.reviewReason = message;
    await this.mappings.save(mapping);
    await this.audit.record(
      { moduleName: auditModuleOf(entityType), entityId: mapping.entityId, action: MASTER_DATA_AUDIT_ACTION.REVIEW_FLAG, newValue: { sourceId: source.id, sourceCode: source.code, externalId: mapping.externalId, reason: message } },
      undefined,
      actor,
    );
    return true;
  }

  async recordReparent(source: Pick<IntegrationSource, 'id' | 'code'>, entityType: MappedEntityType, entityId: number, from: number | null, to: number, externalParentId: string, actor: Actor): Promise<void> {
    await this.audit.record(
      { moduleName: auditModuleOf(entityType), entityId, action: MASTER_DATA_AUDIT_ACTION.REPARENT, oldValue: { parentId: from }, newValue: { parentId: to, sourceId: source.id, sourceCode: source.code, externalParentId } },
      undefined,
      actor,
    );
  }
}
