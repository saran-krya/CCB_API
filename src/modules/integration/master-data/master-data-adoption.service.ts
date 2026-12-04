import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../../audit/audit.service';
import { AUDIT_MODULE, MASTER_DATA_AUDIT_ACTION } from '../../../audit/audit.constants';
import { Actor } from '../../../common/security/actor';
import { Community } from '../../community/entities/community.entity';
import { Property } from '../../property/entities/property.entity';
import { Unit } from '../../unit/entities/unit.entity';
import { EntitySourceMapping, MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSource } from '../entities/integration-source.entity';

/** Two or more live CCB records carry the natural key of an incoming record: CCB cannot tell which one the source means, so it links none of them. Never retried: a person decides. */
export class AdoptionAmbiguityError extends Error {}

/** The natural key of an incoming record already belongs to ANOTHER record of the same source (two source rows describe the same community code / property code / unit number): the second is refused. */
export class DuplicateSourceRecordError extends Error {}

/** A record with this natural key exists in CCB but cannot be linked to the incoming record (it sits under a different parent, or it is a deleted record that still holds the code). */
export class NaturalKeyConflictError extends Error {}

export interface AdoptionCandidate {
  entityId: number;
  /** What was matched on, in words, for the audit trail and the history ("code PRP-001", "unit number 1204 in property 12"). */
  matchedBy: string;
}

/**
 * Linking a record that CCB already holds to the external record that describes it — the first synchronization onto data that was entered by hand, or that an earlier source created without a mapping.
 * Without it such a record's first sync would try to CREATE it again and fail on the unique code / unit number.
 *
 * The rule is deliberately narrow:
 *  - the match is an EXACT natural key — community code, property code, or unit number within the same property — never a fuzzy name;
 *  - exactly one live CCB record may match (two = ambiguous = nothing is linked and a person is told);
 *  - the CCB record must not already be linked to a DIFFERENT record of the same source (that would make two source rows one CCB record);
 *  - a property found under a different community than the source says is NOT adopted (the code matches but the place does not);
 *  - adoption only LINKS. The record's owned fields are then brought up to date through the normal update path (ownership rules, conflict detection and all), and every adoption is audited.
 */
@Injectable()
export class MasterDataAdoptionService {
  constructor(
    @InjectRepository(Community) private readonly communities: Repository<Community>,
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    private readonly audit: AuditService,
  ) {}

  /**
   * The live CCB record the incoming one describes, or null when there is none (the caller creates it). Throws AdoptionAmbiguityError / DuplicateSourceRecordError / NaturalKeyConflictError when the
   * record must NOT be created and cannot be linked either.
   */
  async findCandidate(sourceId: number, entityType: MappedEntityType, fields: Record<string, unknown>, parentFields: Record<string, unknown>): Promise<AdoptionCandidate | null> {
    const found = await this.lookup(entityType, fields, parentFields);
    if (!found) return null;

    const sameSource = await this.mappings.findOne({ where: { entityType, entityId: found.entityId, source: { id: sourceId } } });
    if (sameSource) {
      throw new DuplicateSourceRecordError(
        `${found.matchedBy} is already linked to another record of this source (external id "${sameSource.externalId}"), so this record was not linked a second time.`,
      );
    }
    return found;
  }

  private async lookup(entityType: MappedEntityType, fields: Record<string, unknown>, parentFields: Record<string, unknown>): Promise<AdoptionCandidate | null> {
    if (entityType === MappedEntityType.COMMUNITY) {
      const code = typeof fields.communityCode === 'string' ? fields.communityCode : '';
      if (!code) return null;
      const matches = await this.communities.find({ where: { communityCode: code }, take: 3 });
      if (matches.length > 1) throw new AdoptionAmbiguityError(`More than one community has the code "${code}".`);
      return matches[0] ? { entityId: matches[0].id, matchedBy: `community code "${code}"` } : null;
    }
    if (entityType === MappedEntityType.PROPERTY) {
      const code = typeof fields.propertyCode === 'string' ? fields.propertyCode : '';
      if (!code) return null;
      const matches = await this.properties.find({ where: { propertyCode: code }, relations: { community: true }, take: 3 });
      if (matches.length > 1) throw new AdoptionAmbiguityError(`More than one property has the code "${code}".`);
      const match = matches[0];
      if (!match) return null;
      const communityId = Number(parentFields.communityId);
      if (Number.isInteger(communityId) && match.community?.id !== communityId) {
        throw new NaturalKeyConflictError(`A property with the code "${code}" already exists in a different community than the source says, so it was not linked. Check the code, or the community mapping.`);
      }
      return { entityId: match.id, matchedBy: `property code "${code}"` };
    }
    if (entityType === MappedEntityType.UNIT) {
      const unitNumber = typeof fields.unitNumber === 'string' ? fields.unitNumber : '';
      const propertyId = Number(parentFields.propertyId);
      if (!unitNumber || !Number.isInteger(propertyId)) return null;
      const matches = await this.units.find({ where: { unitNumber, property: { id: propertyId } }, take: 3 });
      if (matches.length > 1) throw new AdoptionAmbiguityError(`More than one unit "${unitNumber}" exists in property ${propertyId}.`);
      return matches[0] ? { entityId: matches[0].id, matchedBy: `unit number "${unitNumber}" in property ${propertyId}` } : null;
    }
    return null;
  }

  /** Audits one adoption. Called after the mapping has been written. */
  async recordAdoption(source: Pick<IntegrationSource, 'id' | 'code'>, entityType: MappedEntityType, candidate: AdoptionCandidate, externalId: string, actor: Actor): Promise<void> {
    await this.audit.record(
      {
        moduleName: auditModuleOf(entityType),
        entityId: candidate.entityId,
        action: MASTER_DATA_AUDIT_ACTION.ADOPT,
        newValue: { sourceId: source.id, sourceCode: source.code, externalId, matchedBy: candidate.matchedBy },
      },
      undefined,
      actor,
    );
  }
}

export function auditModuleOf(entityType: MappedEntityType): string {
  if (entityType === MappedEntityType.COMMUNITY) return AUDIT_MODULE.COMMUNITIES;
  if (entityType === MappedEntityType.PROPERTY) return AUDIT_MODULE.PROPERTIES;
  return AUDIT_MODULE.UNITS;
}
