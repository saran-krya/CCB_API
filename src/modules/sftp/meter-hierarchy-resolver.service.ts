import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { AssignmentWindow } from '../meter/meter-mapping.rules';

export interface ResolvedMeterHierarchy {
  subMeterId: number;
  /** The meter's CURRENT unit (the pointer). A reading's unit is decided by its own date: see `assignments`. */
  unitId: number | null;
  propertyId: number;
  communityId: number;
  /** Every period the meter measured a unit, oldest first. Empty for a meter that has no history (stock). */
  assignments?: AssignmentWindow[];
  /** The commissioning of the meter on its CURRENT unit (date + baseline reading), when recorded. */
  commissioning?: { date: string; value: number } | null;
  /** The unit of measure the meter is registered with (as stored), for the unit-mismatch check. */
  unitOfMeasure?: string | null;
}

@Injectable()
export class MeterHierarchyResolverService {
  private readonly logger = new Logger(MeterHierarchyResolverService.name);

  constructor(
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
  ) {}

  async resolveBatch(meterIds: string[]): Promise<Map<string, ResolvedMeterHierarchy>> {
    const distinctIds = Array.from(new Set(meterIds.filter((id) => !!id)));
    const resolved = new Map<string, ResolvedMeterHierarchy>();
    if (distinctIds.length === 0) return resolved;

    const subMeters = await this.subMeters
      .createQueryBuilder('s')
      .innerJoinAndSelect('s.property', 'property')
      .innerJoinAndSelect('property.community', 'community')
      .leftJoinAndSelect('s.unit', 'unit')
      .where('s.sub_meter_code IN (:...distinctIds)', { distinctIds })
      .getMany();

    // one query for the whole file: the assignment history of every meter in it, so a reading is attributed to the unit the meter measured ON
    // THE READING'S DATE (a late file for a day before a replacement still lands on the right unit)
    const windows = await this.loadWindows(subMeters.map((s) => s.id));

    for (const subMeter of subMeters) {
      // a sub meter whose master meter has not been placed at a property has no location to attribute a reading to: its readings stay unresolved
      if (!subMeter.subMeterCode || !subMeter.property) continue;
      const own = windows.get(subMeter.id);
      resolved.set(subMeter.subMeterCode, {
        subMeterId: subMeter.id,
        unitId: subMeter.unit?.id ?? null,
        propertyId: subMeter.property.id,
        communityId: subMeter.property.community.id,
        assignments: own?.windows ?? [],
        commissioning: own?.commissioning ?? null,
        unitOfMeasure: subMeter.unitOfMeasure ?? null,
      });
    }

    const unresolvedCount = distinctIds.length - resolved.size;
    if (unresolvedCount > 0) {
      this.logger.warn(
        `Meter hierarchy resolution — ${unresolvedCount} of ${distinctIds.length} distinct meter_id(s) had no matching SubMeter this run`,
      );
    }

    return resolved;
  }

  private async loadWindows(subMeterIds: number[]): Promise<Map<number, { windows: AssignmentWindow[]; commissioning: { date: string; value: number } | null }>> {
    const result = new Map<number, { windows: AssignmentWindow[]; commissioning: { date: string; value: number } | null }>();
    if (subMeterIds.length === 0) return result;

    const rows = await this.assignments
      .createQueryBuilder('a')
      .innerJoin('a.subMeter', 'sm')
      .select('sm.id', 'subMeterId')
      .addSelect('a.unit_id', 'unitId')
      .addSelect("DATE_FORMAT(a.effective_from, '%Y-%m-%d')", 'effectiveFrom')
      .addSelect("DATE_FORMAT(a.effective_to, '%Y-%m-%d')", 'effectiveTo')
      .addSelect("DATE_FORMAT(a.commissioned_on, '%Y-%m-%d')", 'commissionedOn')
      .addSelect('a.initial_reading', 'initialReading')
      .addSelect('a.end_reason', 'endReason')
      .where('sm.id IN (:...subMeterIds)', { subMeterIds })
      .orderBy('a.effective_from', 'ASC')
      .addOrderBy('a.id', 'ASC')
      .getRawMany<{
        subMeterId: number;
        unitId: number;
        effectiveFrom: string;
        effectiveTo: string | null;
        commissionedOn: string | null;
        initialReading: string | null;
        endReason: string | null;
      }>();

    for (const r of rows) {
      const entry = result.get(Number(r.subMeterId)) ?? { windows: [], commissioning: null };
      entry.windows.push({ unitId: Number(r.unitId), effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo ?? null, endReason: r.endReason ?? null });
      // the baseline that counts is the one of the assignment that is open now
      if (!r.effectiveTo && r.commissionedOn && r.initialReading !== null) {
        entry.commissioning = { date: r.commissionedOn, value: Number(r.initialReading) };
      }
      result.set(Number(r.subMeterId), entry);
    }
    return result;
  }
}
