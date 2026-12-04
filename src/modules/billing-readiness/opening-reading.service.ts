import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import {
  AssignmentFact,
  BASELINE_EVIDENCE_ACTIONS,
  BaselineEvidence,
  OpeningVerdict,
  PreviousFact,
  coveringAssignment,
  resolveOpening,
} from './opening-reading.rules';
import { acceptedReadingSql } from './unresolved-reading.util';

/** How many of a meter's newest audit entries are looked through for the one that vouches for a baseline (it is the newest MAP / REPLACE / COMMISSION / RECORD_READING). */
const EVIDENCE_LOOKBACK = 25;

const toNumber = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * Loads the facts behind "what does this unit's single reading open from?" and asks the pure rules (opening-reading.rules.ts). Read-only: nothing here writes a reading,
 * an assignment or an audit entry. Bill generation (one unit at a time) and the readiness views (every unit with exactly one reading) both call `resolveForUnits`, so they
 * can never disagree.
 *
 * A unit gets a verdict only when its window holds EXACTLY ONE reading and that reading is accepted (approved, with a value) — every other unit is not this service's
 * business (two or more readings open themselves; none or an unusable one is refused by the existing rules). The result map simply has no entry for those units.
 */
@Injectable()
export class OpeningReadingService {
  constructor(
    @InjectRepository(MeterReading) private readonly readings: Repository<MeterReading>,
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
    private readonly audit: AuditService,
  ) {}

  async resolveForUnits(unitIds: readonly number[], window: { start: string; end: string }): Promise<Map<number, OpeningVerdict>> {
    const verdicts = new Map<number, OpeningVerdict>();
    if (unitIds.length === 0) return verdicts;

    // 1. the unit's readings in the window: only a unit with exactly ONE, and that one accepted, is judged here
    const inWindow = await this.readings
      .createQueryBuilder('r')
      .select('r.unit_id', 'unitId')
      .addSelect('r.sub_meter_id', 'subMeterId')
      .addSelect("DATE_FORMAT(r.reading_date, '%Y-%m-%d')", 'readingDate')
      .addSelect('r.reading_value', 'readingValue')
      .addSelect('r.approval_status', 'approvalStatus')
      .where('r.unit_id IN (:...unitIds)', { unitIds })
      .andWhere('r.reading_date BETWEEN :start AND :end', { start: window.start, end: window.end })
      .andWhere('r.deleted_at IS NULL')
      .getRawMany<{ unitId: number | string; subMeterId: number | string | null; readingDate: string; readingValue: string | null; approvalStatus: string }>();
    const byUnit = new Map<number, typeof inWindow>();
    for (const row of inWindow) byUnit.set(Number(row.unitId), [...(byUnit.get(Number(row.unitId)) ?? []), row]);

    const closings = new Map<number, { date: string; subMeterId: number | null; value: number }>();
    for (const [unitId, rows] of byUnit) {
      if (rows.length !== 1) continue;
      const value = toNumber(rows[0].readingValue);
      if (rows[0].approvalStatus !== 'approved' || value === null) continue;
      closings.set(unitId, { date: rows[0].readingDate, subMeterId: rows[0].subMeterId === null ? null : Number(rows[0].subMeterId), value });
    }
    if (closings.size === 0) return verdicts;
    const ids = [...closings.keys()];

    // 2. the previous valid reading of each (unit, meter): the latest ACCEPTED reading before the window, same definition as readiness (acceptedReadingSql)
    const previousRows = await this.readings
      .createQueryBuilder('p')
      .select('p.unit_id', 'unitId')
      .addSelect('p.sub_meter_id', 'subMeterId')
      .addSelect("DATE_FORMAT(p.reading_date, '%Y-%m-%d')", 'previousDate')
      .addSelect('p.reading_value', 'previousValue')
      .where('p.unit_id IN (:...ids)', { ids })
      .andWhere('p.reading_date < :start', { start: window.start })
      .andWhere('p.deleted_at IS NULL')
      .andWhere(acceptedReadingSql('p'))
      .andWhere(
        `p.reading_date = (SELECT MAX(q.reading_date) FROM meter_readings q WHERE q.unit_id = p.unit_id AND q.sub_meter_id = p.sub_meter_id AND q.reading_date < :start AND q.deleted_at IS NULL AND ${acceptedReadingSql('q')})`,
      )
      .getRawMany<{ unitId: number | string; subMeterId: number | string; previousDate: string; previousValue: string | null }>();
    const previous = new Map<string, PreviousFact>();
    for (const r of previousRows) previous.set(`${Number(r.unitId)}:${Number(r.subMeterId)}`, { date: r.previousDate, value: toNumber(r.previousValue) });

    // 3. every assignment of these units (history included): which meter measured the unit when, and its commissioning baseline
    const assignmentRows = await this.assignments
      .createQueryBuilder('a')
      .leftJoin('a.subMeter', 'sm')
      .select('a.id', 'id')
      .addSelect('a.unit_id', 'unitId')
      .addSelect('a.sub_meter_id', 'subMeterId')
      .addSelect('sm.sub_meter_code', 'subMeterCode')
      .addSelect("DATE_FORMAT(a.effective_from, '%Y-%m-%d')", 'effectiveFrom')
      .addSelect("DATE_FORMAT(a.effective_to, '%Y-%m-%d')", 'effectiveTo')
      .addSelect("DATE_FORMAT(a.commissioned_on, '%Y-%m-%d')", 'commissionedOn')
      .addSelect('a.initial_reading', 'initialReading')
      .where('a.unit_id IN (:...ids)', { ids })
      .andWhere('a.deleted_at IS NULL')
      .getRawMany<{
        id: number | string;
        unitId: number | string;
        subMeterId: number | string;
        subMeterCode: string | null;
        effectiveFrom: string;
        effectiveTo: string | null;
        commissionedOn: string | null;
        initialReading: string | null;
      }>();
    const assignmentsByUnit = new Map<number, AssignmentFact[]>();
    for (const r of assignmentRows) {
      const fact: AssignmentFact = {
        id: Number(r.id),
        unitId: Number(r.unitId),
        subMeterId: Number(r.subMeterId),
        subMeterCode: r.subMeterCode ?? null,
        effectiveFrom: r.effectiveFrom,
        effectiveTo: r.effectiveTo ?? null,
        commissionedOn: r.commissionedOn ?? null,
        initialReading: toNumber(r.initialReading),
      };
      assignmentsByUnit.set(fact.unitId, [...(assignmentsByUnit.get(fact.unitId) ?? []), fact]);
    }

    // 4. the verdicts; the audit trail is only read for a unit whose covering assignment actually carries a baseline figure
    for (const unitId of ids) {
      const closing = closings.get(unitId)!;
      const assignments = assignmentsByUnit.get(unitId) ?? [];
      const covering = closing.subMeterId === null ? null : coveringAssignment(assignments, unitId, closing.subMeterId, closing.date);
      const evidence = covering && covering.initialReading !== null ? await this.loadEvidence(covering) : null;
      verdicts.set(
        unitId,
        resolveOpening({
          unitId,
          window,
          closing,
          previous: closing.subMeterId === null ? null : (previous.get(`${unitId}:${closing.subMeterId}`) ?? null),
          assignments,
          evidence,
        }),
      );
    }
    return verdicts;
  }

  /**
   * The audit record that vouches for the baseline of one assignment: among the meter's newest MAP / REPLACE / COMMISSION / RECORD_READING entries, the newest one that
   * carries THIS assignment's figure (an entry written for another assignment of the meter, or one that carries no figure, is not evidence for it).
   */
  private async loadEvidence(assignment: AssignmentFact): Promise<BaselineEvidence | null> {
    const entries = await this.audit.findByModuleAndEntity(AUDIT_MODULE.METER, assignment.subMeterId, [...BASELINE_EVIDENCE_ACTIONS], EVIDENCE_LOOKBACK);
    for (const entry of entries) {
      let value: { assignmentId?: unknown; initialReading?: unknown; commissionedOn?: unknown } | null = null;
      try {
        value = entry.newValue ? JSON.parse(entry.newValue) : null;
      } catch {
        value = null;
      }
      if (!value || Number(value.assignmentId) !== assignment.id || toNumber(value.initialReading) === null) continue;
      return {
        action: entry.action,
        performedBy: entry.performedBy ?? null,
        recordedAt: entry.createdAt ? new Date(entry.createdAt).toISOString() : null,
        assignmentId: Number(value.assignmentId),
        subMeterId: assignment.subMeterId,
        initialReading: toNumber(value.initialReading),
        commissionedOn: typeof value.commissionedOn === 'string' ? value.commissionedOn : null,
      };
    }
    return null;
  }
}
