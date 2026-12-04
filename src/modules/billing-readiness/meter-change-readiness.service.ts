import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { readingNumber } from '../meter/reading-consumption.util';
import { queryVerifiedEvents } from '../meter/verified-events.query';
import { MeterReading, ReadingApprovalStatus } from '../sftp/entities/meter-reading.entity';
import {
  Blocked,
  BillingPeriod,
  MeterChainPlan,
  MeterReadingGroup,
  PeriodReadingFact,
  UnitAssignmentFact,
  computeChainConsumption,
  mixedMeterBlock,
  planMeterChain,
} from '../billing-management/meter-replacement-consumption.util';

/**
 * What billing would do with a unit whose meter data is special for the period. Units that are NOT in the map are unaffected: one meter, every reading
 * from it — the original readiness rules judge them, unchanged.
 */
export type MeterChangeVerdict = { kind: 'ok'; consumption: number } | Blocked;

/**
 * Billing Readiness's view of "can billing measure this unit's meters for the period?" — answered with the SAME pure rules billing applies
 * (`planMeterChain` / `computeChainConsumption` / `mixedMeterBlock`, billing-management/meter-replacement-consumption.util.ts), so what readiness calls ready is
 * what bill generation will bill, and what it blocks is what generation would block. Read-only.
 *
 * Cost: one query for the units' assignment history; the unit's readings are loaded in full ONLY for units that have a replacement in the period (a handful),
 * and every other unit is checked with one grouped count (which meters stand behind its readings).
 */
@Injectable()
export class MeterChangeReadinessService {
  constructor(
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
    @InjectRepository(MeterReading) private readonly meterReadings: Repository<MeterReading>,
  ) {}

  async evaluate(unitIds: number[], period: BillingPeriod): Promise<Map<number, MeterChangeVerdict>> {
    const verdicts = new Map<number, MeterChangeVerdict>();
    if (unitIds.length === 0) return verdicts;

    const historyByUnit = await this.loadAssignments(unitIds);

    const chainUnits = new Map<number, Extract<MeterChainPlan, { kind: 'chain' }>>();
    const singleUnits: number[] = [];
    for (const unitId of unitIds) {
      const plan = planMeterChain(historyByUnit.get(unitId) ?? [], period);
      if (plan.kind === 'blocked') verdicts.set(unitId, plan);
      else if (plan.kind === 'chain') chainUnits.set(unitId, plan);
      else singleUnits.push(unitId);
    }

    if (chainUnits.size > 0) {
      const factsByUnit = await this.loadChainReadings([...chainUnits.keys()], period);
      // a verified reset / roll-over inside a meter's stretch is measured around, exactly as bill generation does
      const events = await queryVerifiedEvents(this.assignments.manager, [...new Set([...chainUnits.values()].flatMap((p) => p.segments.map((s) => s.assignment.subMeterId)))], period.end);
      for (const [unitId, plan] of chainUnits) {
        const result = computeChainConsumption(plan.segments, factsByUnit.get(unitId) ?? [], period, events);
        verdicts.set(unitId, result.kind === 'ok' ? { kind: 'ok', consumption: result.consumption } : result);
      }
    }

    if (singleUnits.length > 0) {
      const groupsByUnit = await this.loadMeterGroups(singleUnits, period);
      for (const [unitId, groups] of groupsByUnit) {
        const mixed = mixedMeterBlock(groups, period);
        if (mixed) verdicts.set(unitId, mixed);
      }
    }
    return verdicts;
  }

  private async loadAssignments(unitIds: number[]): Promise<Map<number, UnitAssignmentFact[]>> {
    const rows = await this.assignments
      .createQueryBuilder('a')
      .leftJoin('a.subMeter', 'sm')
      .select('a.id', 'id')
      .addSelect('a.unit_id', 'unitId')
      .addSelect('a.sub_meter_id', 'subMeterId')
      .addSelect('sm.sub_meter_code', 'subMeterCode')
      .addSelect("DATE_FORMAT(a.effective_from, '%Y-%m-%d')", 'effectiveFrom')
      .addSelect("DATE_FORMAT(a.effective_to, '%Y-%m-%d')", 'effectiveTo')
      .addSelect('a.initial_reading', 'initialReading')
      .addSelect('a.final_reading', 'finalReading')
      .where('a.unit_id IN (:...unitIds)', { unitIds })
      .andWhere('a.deleted_at IS NULL')
      .orderBy('a.effective_from', 'ASC')
      .addOrderBy('a.id', 'ASC')
      .getRawMany<{
        id: number | string;
        unitId: number | string;
        subMeterId: number | string;
        subMeterCode: string | null;
        effectiveFrom: string;
        effectiveTo: string | null;
        initialReading: string | null;
        finalReading: string | null;
      }>();
    const byUnit = new Map<number, UnitAssignmentFact[]>();
    for (const r of rows) {
      const fact: UnitAssignmentFact = {
        id: Number(r.id),
        unitId: Number(r.unitId),
        subMeterId: Number(r.subMeterId),
        subMeterCode: r.subMeterCode ?? null,
        effectiveFrom: r.effectiveFrom,
        effectiveTo: r.effectiveTo ?? null,
        initialReading: readingNumber(r.initialReading),
        finalReading: readingNumber(r.finalReading),
      };
      byUnit.set(fact.unitId, [...(byUnit.get(fact.unitId) ?? []), fact]);
    }
    return byUnit;
  }

  /** The stored readings of the units that have a replacement in the period, with the meter that sent each (the same rows billing loads for a chain). */
  private async loadChainReadings(unitIds: number[], period: BillingPeriod): Promise<Map<number, PeriodReadingFact[]>> {
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.subMeter', 'sm')
      .select('r.id', 'id')
      .addSelect('r.unit_id', 'unitId')
      .addSelect('r.sub_meter_id', 'subMeterId')
      .addSelect('sm.sub_meter_code', 'subMeterCode')
      .addSelect("DATE_FORMAT(r.reading_date, '%Y-%m-%d')", 'readingDate')
      .addSelect('r.reading_value', 'readingValue')
      .addSelect('r.approval_status', 'approvalStatus')
      .where('r.unit_id IN (:...unitIds)', { unitIds })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart: period.start, periodEnd: period.end })
      .andWhere('r.deleted_at IS NULL')
      .orderBy('r.reading_date', 'ASC')
      .getRawMany<{
        id: number | string;
        unitId: number | string;
        subMeterId: number | string | null;
        subMeterCode: string | null;
        readingDate: string;
        readingValue: string | null;
        approvalStatus: string | null;
      }>();
    const byUnit = new Map<number, PeriodReadingFact[]>();
    for (const r of rows) {
      const unitId = Number(r.unitId);
      byUnit.set(unitId, [
        ...(byUnit.get(unitId) ?? []),
        {
          id: Number(r.id),
          subMeterId: r.subMeterId === null || r.subMeterId === undefined ? null : Number(r.subMeterId),
          subMeterCode: r.subMeterCode ?? null,
          readingDate: r.readingDate,
          readingValue: readingNumber(r.readingValue),
          // not used by a bill: rejected, or not approved yet (see PeriodReadingFact.rejected)
          rejected: r.approvalStatus !== ReadingApprovalStatus.APPROVED,
        },
      ]);
    }
    return byUnit;
  }

  /** For the other units: which meters stand behind each one's readings in the period (one grouped query; rows with no meter link are left out). */
  private async loadMeterGroups(unitIds: number[], period: BillingPeriod): Promise<Map<number, MeterReadingGroup[]>> {
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .leftJoin('r.subMeter', 'sm')
      .select('r.unit_id', 'unitId')
      .addSelect('r.sub_meter_id', 'subMeterId')
      .addSelect('sm.sub_meter_code', 'subMeterCode')
      .addSelect('COUNT(*)', 'readings')
      .addSelect("MIN(DATE_FORMAT(r.reading_date, '%Y-%m-%d'))", 'firstDate')
      .addSelect("MAX(DATE_FORMAT(r.reading_date, '%Y-%m-%d'))", 'lastDate')
      .where('r.unit_id IN (:...unitIds)', { unitIds })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart: period.start, periodEnd: period.end })
      .andWhere('r.sub_meter_id IS NOT NULL')
      .andWhere('r.approval_status = :approved', { approved: ReadingApprovalStatus.APPROVED })
      .andWhere('r.reading_value IS NOT NULL')
      .andWhere('r.deleted_at IS NULL')
      .groupBy('r.unit_id')
      .addGroupBy('r.sub_meter_id')
      .addGroupBy('sm.sub_meter_code')
      .getRawMany<{ unitId: number | string; subMeterId: number | string; subMeterCode: string | null; readings: number | string; firstDate: string; lastDate: string }>();
    const byUnit = new Map<number, MeterReadingGroup[]>();
    for (const r of rows) {
      const unitId = Number(r.unitId);
      byUnit.set(unitId, [
        ...(byUnit.get(unitId) ?? []),
        { subMeterId: Number(r.subMeterId), subMeterCode: r.subMeterCode ?? null, readings: Number(r.readings), firstDate: r.firstDate, lastDate: r.lastDate },
      ]);
    }
    // oldest meter first, as groupReadingsByMeter orders them (the message names them in that order)
    for (const groups of byUnit.values()) groups.sort((a, b) => (a.firstDate < b.firstDate ? -1 : a.firstDate > b.firstDate ? 1 : a.subMeterId - b.subMeterId));
    return byUnit;
  }
}
