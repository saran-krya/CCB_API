import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { Property } from '../property/entities/property.entity';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';

export interface PlacementResult {
  /** True when the master meter already stood at that property: nothing was written. */
  alreadyPlaced: boolean;
  /** The sub meters of the master meter that were given the property with it. */
  subMetersPlaced: number;
}

/**
 * Where a master meter STANDS — CCB's own decision, never a meter provider's. A master meter that arrives by synchronization is created unplaced (`property_id` NULL: Company B knows nothing of CCB's estate),
 * and this is the one writer that places it, used by Meter Asset Mapping inside the transaction that records the mapping. The rules:
 *   - only an UNPLACED master meter is placed; one that stands at a property is never moved (Meter Lifecycle's controlled workflow does that), and asking to place it where it already is is a no-op;
 *   - a property has ONE master meter: a second one is refused by name (the unique index is the last guard);
 *   - the master meter's sub meters that have no property yet stand where it stands from now on — a sub meter is always in its master meter's property — and are then ready to be mapped to units;
 *   - the master meter row is locked first, so two people (or two imports) placing it at once queue up and the second finds it placed;
 *   - the change is audited with the old and the new property.
 * It runs in the CALLER's transaction: whatever else must commit with the placement (the mapping record, its audit entry, the sub meter's assignment) commits or rolls back with it.
 */
@Injectable()
export class MeterPlacementService {
  constructor(private readonly audit: AuditService) {}

  async placeMasterMeterWithin(m: EntityManager, masterMeterId: number, propertyId: number, actorId?: number, reason?: string): Promise<PlacementResult> {
    await m.createQueryBuilder(MasterMeter, 'mm').setLock('pessimistic_write').where('mm.id = :id', { id: masterMeterId }).getOne();
    const master = await m.findOne(MasterMeter, { where: { id: masterMeterId }, relations: ['property'] });
    if (!master) throw new NotFoundException(ERROR_MESSAGES.MASTER_METER_NOT_FOUND);
    const label = master.masterMeterCode ?? master.serialNumber ?? `#${master.id}`;
    if (master.property) {
      if (master.property.id === propertyId) return { alreadyPlaced: true, subMetersPlaced: 0 };
      throw new ConflictException(`Master meter ${label} already stands at property "${master.property.name}". A master meter is moved only through Meter Lifecycle, never by a mapping.`);
    }
    const property = await m.findOne(Property, { where: { id: propertyId } });
    if (!property) throw new BadRequestException(`Property ${propertyId} not found`);
    const other = await m.findOne(MasterMeter, { where: { property: { id: propertyId } }, select: { id: true, masterMeterCode: true, serialNumber: true } });
    if (other && other.id !== master.id) {
      throw new ConflictException(`Property "${property.name}" already has master meter ${other.masterMeterCode ?? other.serialNumber ?? `#${other.id}`}; a property has one master meter.`);
    }

    try {
      await m.createQueryBuilder().update(MasterMeter).set({ property: { id: propertyId } as Property, ...(actorId ? { lastModifiedByUser: { id: actorId } as never } : {}) }).where('id = :id AND property_id IS NULL', { id: master.id }).execute();
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new ConflictException(`Property "${property.name}" already has a master meter.`);
      throw error;
    }
    const subs = await m.createQueryBuilder().update(SubMeter).set({ property: { id: propertyId } as Property }).where('master_meter_id = :id AND property_id IS NULL', { id: master.id }).execute();
    const subMetersPlaced = subs.affected ?? 0;

    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.METER,
        entityId: master.id,
        action: AUDIT_ACTION.UPDATE,
        oldValue: { propertyId: null },
        newValue: { propertyId, subMetersPlaced, placedBy: 'meter asset mapping', ...(reason ? { reason: reason.slice(0, 300) } : {}) },
        performedBy: actorId,
      },
      m,
    );
    return { alreadyPlaced: false, subMetersPlaced };
  }
}
