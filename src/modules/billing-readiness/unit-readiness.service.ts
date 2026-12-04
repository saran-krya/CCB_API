import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { BillingCycleService } from '../billing-cycle/billing-cycle.service';
import { whereUnitIsBillable } from '../unit/unit-billable.util';
import { CustomerService } from '../customer/customer.service';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { TariffService } from '../tariff/tariff.service';
import { Unit } from '../unit/entities/unit.entity';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { matchesSearchTerm } from '../../common/utils/search-text.util';
import { BillingReadinessService } from './billing-readiness.service';
import { MeterChangeReadinessService, MeterChangeVerdict } from './meter-change-readiness.service';
import { UnitReadinessItemDto, UnitReadinessQueryDto, UnitReadinessResponseDto } from './dto/unit-readiness.dto';
import { ACCEPTED_READING_SQL, unresolvedReadingSql } from './unresolved-reading.util';
import { OpeningReadingService } from './opening-reading.service';
import { evaluateUnitReadiness, ProblemReading, UnitMeterFacts, UnitReadingFacts, UnitReadinessStatus } from './unit-readiness.rules';

/** How many readings are named in a reason / in the unattributed list (the totals are always exact). */
const MAX_PROBLEM_READINGS = 5;
const MAX_UNATTRIBUTED_READINGS = 20;

const STATUS_RANK: Record<UnitReadinessStatus, number> = { not_ready: 0, on_hold: 1, ready: 2, not_billable: 3 };

const naturalCompare = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/**
 * "Why is this unit not ready?" for ONE property: the unit-by-unit breakdown behind the status the properties list shows.
 *
 * Strictly additive. The property status is whatever BillingReadinessService.getReadiness says (called here, unchanged, and returned in the response so the
 * page explains the very status it displays); this service reads — through its own queries — the same facts the confirmed rules use, splits them per unit, and adds
 * advisories. It calls the shared helpers read-only (getReadingPeriodForProperty, resolveForUnits, whereUnitIsBillable) and changes none of them,
 * so nothing it does can move billing, registration or bill-run behaviour.
 */
@Injectable()
export class UnitReadinessService {
  constructor(
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
    @InjectRepository(MeterReading) private readonly meterReadings: Repository<MeterReading>,
    private readonly readiness: BillingReadinessService,
    private readonly billingCycleService: BillingCycleService,
    private readonly tariffService: TariffService,
    private readonly customerService: CustomerService,
    private readonly meterChange: MeterChangeReadinessService,
    private readonly openings: OpeningReadingService,
  ) {}

  async getUnitReadiness(propertyId: number, query: UnitReadinessQueryDto): Promise<UnitReadinessResponseDto> {
    const property = await this.properties.findOne({ where: { id: propertyId }, relations: ['community'] });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);
    if (!property.community) {
      throw new ConflictException('This property\'s community no longer exists, so its readiness cannot be judged. Restore the community or move the property first.');
    }

    const [propertyItem] = await this.readiness.getReadiness({ propertyId });

    const units = (await this.units.find({ where: { property: { id: propertyId } } })).sort((a, b) => naturalCompare(a.unitNumber, b.unitNumber));
    const unitIds = units.map((u) => u.id);
    const billableIds = new Set(
      (
        await whereUnitIsBillable(this.units.createQueryBuilder('u').where('u.property_id = :propertyId', { propertyId }), 'u').getMany()
      ).map((u) => u.id),
    );
    const cycle = await this.billingCycleService.getReadingPeriodForProperty(propertyId);

    const [meterByUnit, tariffs, customers, aggregates, problemRows, openGaps] = await Promise.all([
      this.loadMeters(unitIds),
      this.tariffService.resolveForUnits([...billableIds]),
      this.customerService.findByUnitIds(unitIds),
      cycle ? this.loadReadingAggregates(unitIds, cycle.periodStart, cycle.periodEnd) : Promise.resolve(new Map<number, { total: number; accepted: number; pending: number; rejected: number }>()),
      cycle ? this.loadUnresolvedReadings(propertyId, cycle.periodStart, cycle.periodEnd, [...billableIds]) : Promise.resolve([] as Array<ProblemReading & { unitId: number | null }>),
      cycle ? this.loadOpenGaps(unitIds, cycle.periodStart, cycle.periodEnd) : Promise.resolve(new Map<number, string[]>()),
    ]);

    // Addendum (item 13): what bill generation would do with each billable, metered unit's meter data — only once the cycle has closed (its window is still
    // open otherwise). The very same verdict the property-level status above is built from.
    const meterChange =
      cycle?.closed
        ? await this.meterChange.evaluate([...billableIds].filter((id) => meterByUnit.has(id)), { start: cycle.periodStart, end: cycle.periodEnd })
        : new Map<number, MeterChangeVerdict>();

    // D6: a billable unit with exactly one accepted reading in the period can still be billed when generation can open it — from the previous valid reading of the same
    // meter under a continuous assignment, or a verified commissioning baseline, recent enough (the very verdict bill generation reaches, opening-reading.rules.ts). A unit
    // that would need manual review says why. Units with a meter change are judged by their own verdict, not looked up.
    const singleReadingUnitIds = cycle
      ? [...billableIds].filter((id) => aggregates.get(id)?.accepted === 1 && aggregates.get(id)?.total === 1 && !meterChange.get(id))
      : [];
    const openingVerdicts = cycle ? await this.openings.resolveForUnits(singleReadingUnitIds, { start: cycle.periodStart, end: cycle.periodEnd }) : new Map();

    // unresolved readings, grouped: the ones a billable unit owns, and everything else (explains the property's totals completely)
    const problemsByUnit = new Map<number, Array<ProblemReading & { unitId: number | null }>>();
    const unattributed: Array<ProblemReading & { unitId: number | null }> = [];
    for (const p of problemRows) {
      if (p.unitId !== null && billableIds.has(p.unitId)) problemsByUnit.set(p.unitId, [...(problemsByUnit.get(p.unitId) ?? []), p]);
      else unattributed.push(p);
    }

    const all: UnitReadinessItemDto[] = units.map((unit) => {
      const aggregate = aggregates.get(unit.id) ?? { total: 0, accepted: 0, pending: 0, rejected: 0 };
      const problems = problemsByUnit.get(unit.id) ?? [];
      const readings: UnitReadingFacts = {
        ...aggregate,
        opening: (() => {
          const verdict = openingVerdicts.get(unit.id);
          return verdict ? (verdict.kind === 'opening' ? { ok: true as const } : { ok: false as const, reason: verdict.reason }) : undefined;
        })(),
        unresolved: this.bySeverity(problems),
        problems: problems.slice(0, MAX_PROBLEM_READINGS).map(({ unitId: _unitId, ...p }) => p),
      };
      const meter = meterByUnit.get(unit.id) ?? null;
      const billable = billableIds.has(unit.id);
      const hasCurrentCustomer = !!this.customerService.resolveCurrentCustomer(customers.get(unit.id) ?? []).currentCustomer;
      const tariffResolved = !!tariffs.get(unit.id);
      const evaluation = evaluateUnitReadiness({
        unit: { id: unit.id, unitNumber: unit.unitNumber, floorNumber: unit.floorNumber ?? null, status: unit.status },
        propertyId,
        billable,
        cycle: cycle ? { periodStart: cycle.periodStart, periodEnd: cycle.periodEnd, closed: cycle.closed } : null,
        meter,
        tariffResolved,
        hasCurrentCustomer,
        readings,
        missingDays: openGaps.has(unit.id) ? { count: (openGaps.get(unit.id) ?? []).length, dates: openGaps.get(unit.id) ?? [] } : undefined,
        meterChange: meterChange.get(unit.id) ?? null,
      });
      return {
        unitId: unit.id,
        unitNumber: unit.unitNumber,
        floorNumber: unit.floorNumber ?? null,
        unitStatus: unit.status,
        billable,
        status: evaluation.status,
        reasons: evaluation.reasons,
        meter,
        readings: { total: aggregate.total, accepted: aggregate.accepted, pending: aggregate.pending, rejected: aggregate.rejected },
        missingReadings: { count: (openGaps.get(unit.id) ?? []).length, dates: (openGaps.get(unit.id) ?? []).slice(0, 10) },
        tariffResolved,
        hasCurrentCustomer,
      };
    });

    const summary = {
      totalUnits: all.length,
      billableUnits: all.filter((u) => u.billable).length,
      ready: all.filter((u) => u.status === 'ready').length,
      onHold: all.filter((u) => u.status === 'on_hold').length,
      notReady: all.filter((u) => u.status === 'not_ready').length,
      notBillable: all.filter((u) => u.status === 'not_billable').length,
      withAdvisories: all.filter((u) => u.reasons.some((r) => r.severity === 'advisory')).length,
    };

    // filter, order (worst first unless asked otherwise), paginate
    // the same matching as every list search (every word, any order, ignoring case), in memory because the rows are assembled in code
    let filtered = all.filter((u) => (!query.status || u.status === query.status) && matchesSearchTerm(query.search, u.unitNumber));
    const direction = query.sortOrder === SORT_ORDER.ASC ? 1 : -1;
    if (query.sortBy === 'unitNumber') filtered = [...filtered].sort((a, b) => direction * naturalCompare(a.unitNumber, b.unitNumber));
    else if (query.sortBy === 'status') filtered = [...filtered].sort((a, b) => -direction * (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || naturalCompare(a.unitNumber, b.unitNumber));
    else filtered = [...filtered].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || naturalCompare(a.unitNumber, b.unitNumber));

    const page = query.page && query.page > 0 ? query.page : 1;
    const limit = query.limit && query.limit > 0 ? query.limit : 20;
    const items = filtered.slice((page - 1) * limit, page * limit);

    const unattributedCounts = this.bySeverity(unattributed);
    return {
      property: propertyItem,
      period: cycle ? { start: cycle.periodStart, end: cycle.periodEnd, closed: cycle.closed } : null,
      summary,
      items,
      pagination: { page, limit, total: filtered.length, totalPages: Math.max(1, Math.ceil(filtered.length / limit)) },
      unattributed: {
        count: unattributed.length,
        ...unattributedCounts,
        readings: unattributed.slice(0, MAX_UNATTRIBUTED_READINGS).map(({ unitId: _unitId, ...p }) => p),
      },
    };
  }

  /**
   * The days of the period a reading was EXPECTED from a source and has not arrived, per unit (open records of the missing-reading scan, ReadingGapService). A day a person waived or a
   * reading filled in is no longer open. Read-only: nothing here estimates or fills anything.
   */
  private async loadOpenGaps(unitIds: number[], periodStart: string, periodEnd: string): Promise<Map<number, string[]>> {
    const byUnit = new Map<number, string[]>();
    if (unitIds.length === 0) return byUnit;
    const rows: Array<{ unitId: number; d: string }> = await this.units.manager.query(
      `SELECT DISTINCT unit_id AS unitId, DATE_FORMAT(reading_date, '%Y-%m-%d') AS d FROM reading_gaps
        WHERE status = 'open' AND reading_date BETWEEN ? AND ? AND unit_id IN (${unitIds.map(() => '?').join(',')}) ORDER BY reading_date`,
      [periodStart, periodEnd, ...unitIds],
    );
    for (const r of rows) byUnit.set(Number(r.unitId), [...(byUnit.get(Number(r.unitId)) ?? []), r.d]);
    return byUnit;
  }

  /** The property's missing readings for its current reading period: open days per unit (for the Billing Readiness screens). Read-only. */
  async getMissingReadings(propertyId: number) {
    const property = await this.properties.findOne({ where: { id: propertyId } });
    if (!property) throw new NotFoundException(ERROR_MESSAGES.PROPERTY_NOT_FOUND);
    const cycle = await this.billingCycleService.getReadingPeriodForProperty(propertyId);
    if (!cycle) return { period: null, openDays: 0, units: [] as Array<{ unitId: number; unitNumber: string; days: number; dates: string[] }> };
    const units = await this.units.find({ where: { property: { id: propertyId } } });
    const gaps = await this.loadOpenGaps(units.map((u) => u.id), cycle.periodStart, cycle.periodEnd);
    const rows = units
      .filter((u) => (gaps.get(u.id) ?? []).length > 0)
      .sort((a, b) => naturalCompare(a.unitNumber, b.unitNumber))
      .map((u) => ({ unitId: u.id, unitNumber: u.unitNumber, days: (gaps.get(u.id) ?? []).length, dates: (gaps.get(u.id) ?? []).slice(0, 31) }));
    return { period: { start: cycle.periodStart, end: cycle.periodEnd, closed: cycle.closed }, openDays: rows.reduce((sum, r) => sum + r.days, 0), units: rows };
  }

  /** Counts by severity; a reading with none (a clean reading rejected later) counts as high, exactly as the property-level count does. */
  private bySeverity(readings: ReadonlyArray<{ anomalySeverity: ProblemReading['anomalySeverity'] }>): { critical: number; high: number; medium: number; low: number } {
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const r of readings) counts[r.anomalySeverity ?? 'high'] += 1;
    return counts;
  }

  /** The meter mapped to each unit now (the pointer), with when it was mapped and commissioned (its open assignment). */
  private async loadMeters(unitIds: number[]): Promise<Map<number, UnitMeterFacts>> {
    const result = new Map<number, UnitMeterFacts>();
    if (unitIds.length === 0) return result;
    const meters = await this.subMeters.find({ where: { unit: { id: In(unitIds) } }, relations: ['unit'] });
    if (meters.length === 0) return result;

    const open = await this.assignments
      .createQueryBuilder('a')
      .innerJoin('a.subMeter', 'sm')
      .select('sm.id', 'subMeterId')
      .addSelect("DATE_FORMAT(a.effective_from, '%Y-%m-%d')", 'assignedFrom')
      .addSelect("DATE_FORMAT(a.commissioned_on, '%Y-%m-%d')", 'commissionedOn')
      .addSelect('a.initial_reading', 'initialReading')
      .where('sm.id IN (:...ids)', { ids: meters.map((m) => m.id) })
      .andWhere('a.effectiveTo IS NULL')
      .getRawMany<{ subMeterId: number; assignedFrom: string; commissionedOn: string | null; initialReading: string | null }>();
    const openBySubMeter = new Map(open.map((o) => [Number(o.subMeterId), o]));

    for (const m of meters) {
      if (!m.unit) continue;
      const o = openBySubMeter.get(m.id);
      result.set(m.unit.id, {
        subMeterId: m.id,
        code: m.subMeterCode ?? null,
        serialNumber: m.serialNumber ?? null,
        status: m.status,
        assignedFrom: o?.assignedFrom ?? null,
        commissionedOn: o?.commissionedOn ?? null,
        initialReading: o?.initialReading === null || o?.initialReading === undefined ? null : Number(o.initialReading),
      });
    }
    return result;
  }

  /** Per unit, inside the period: every reading (what the confirmed "a reading arrived" rule counts), and how many are accepted / pending / rejected. */
  private async loadReadingAggregates(unitIds: number[], periodStart: string, periodEnd: string) {
    const result = new Map<number, { total: number; accepted: number; pending: number; rejected: number }>();
    if (unitIds.length === 0) return result;
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .select('r.unit_id', 'unitId')
      .addSelect('COUNT(*)', 'total')
      .addSelect(`SUM(CASE WHEN ${ACCEPTED_READING_SQL} THEN 1 ELSE 0 END)`, 'accepted')
      .addSelect("SUM(CASE WHEN r.approval_status = 'pending' THEN 1 ELSE 0 END)", 'pending')
      .addSelect("SUM(CASE WHEN r.approval_status = 'rejected' THEN 1 ELSE 0 END)", 'rejected')
      .where('r.unit_id IN (:...unitIds)', { unitIds })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart, periodEnd })
      .groupBy('r.unit_id')
      .getRawMany<{ unitId: number; total: string; accepted: string; pending: string; rejected: string }>();
    for (const r of rows) {
      result.set(Number(r.unitId), { total: Number(r.total), accepted: Number(r.accepted), pending: Number(r.pending), rejected: Number(r.rejected) });
    }
    return result;
  }

  /** Every unresolved reading of the property in the period (the exact set the property-level anomaly count is made of: anomalies and rejected readings property-wide,
   *  plus the clean readings of its billable units that are pending again), newest first. */
  private async loadUnresolvedReadings(propertyId: number, periodStart: string, periodEnd: string, billableUnitIds: number[]): Promise<Array<ProblemReading & { unitId: number | null }>> {
    const rows = await this.meterReadings
      .createQueryBuilder('r')
      .select('r.id', 'id')
      .addSelect('r.meter_id', 'meterCode')
      .addSelect("DATE_FORMAT(r.reading_date, '%Y-%m-%d')", 'readingDate')
      .addSelect('r.reading_value', 'readingValue')
      .addSelect('r.approval_status', 'approvalStatus')
      .addSelect('r.anomaly_code', 'anomalyCode')
      .addSelect('r.anomaly_severity', 'anomalySeverity')
      .addSelect('r.anomaly_message', 'message')
      .addSelect('r.review_note', 'reviewNote')
      .addSelect('r.unit_id', 'unitId')
      .where('r.property_id = :propertyId', { propertyId })
      .andWhere('r.reading_date BETWEEN :periodStart AND :periodEnd', { periodStart, periodEnd })
      .andWhere(unresolvedReadingSql(billableUnitIds), { billableUnitIds })
      .orderBy('r.reading_date', 'DESC')
      .addOrderBy('r.id', 'DESC')
      .getRawMany<{
        id: number;
        meterCode: string;
        readingDate: string;
        readingValue: string | null;
        approvalStatus: ProblemReading['approvalStatus'];
        anomalyCode: string | null;
        anomalySeverity: ProblemReading['anomalySeverity'];
        message: string | null;
        reviewNote: string | null;
        unitId: number | null;
      }>();
    return rows.map((r) => ({
      readingId: Number(r.id),
      meterCode: r.meterCode,
      readingDate: r.readingDate,
      readingValue: r.readingValue === null ? null : Number(r.readingValue),
      approvalStatus: r.approvalStatus,
      anomalyCode: r.anomalyCode,
      anomalySeverity: r.anomalySeverity,
      message: r.message,
      reviewNote: r.reviewNote,
      unitId: r.unitId === null ? null : Number(r.unitId),
    }));
  }
}
