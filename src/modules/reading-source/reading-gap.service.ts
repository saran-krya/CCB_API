import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';
import { addDaysIso, isValidIsoDate } from '../../common/utils/business-date.util';
import { instantToZonedDate } from '../reading-ingestion/mapping/date-parser';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ExpectationConfig } from '../reading-ingestion/reading-source.constants';
import { likeContainsPattern } from '../../common/utils/search-text.util';

/** The most days one scan of one source judges at once (a source that was never scanned starts this many days back). */
export const GAP_SCAN_MAX_DAYS = 14;
const FIRST_SCAN_DAYS = 7;
/** A source with no cut-off is judged for a day once local time is past this on the NEXT day (a generous grace for a source that delivers the morning after). */
const DEFAULT_GRACE_HHMM = '06:00';
/** For a source with no explicit scope, a meter is "known to deliver for it" when it reported through it within this many days before the day judged. */
const HISTORY_DAYS = 60;

export const WAIVE_REASON_MIN_LENGTH = 10;

export interface GapScanOptions {
  /** Judge these days instead of "what has ended since the last scan" (a manual re-scan). Both inclusive. */
  from?: string;
  to?: string;
  now?: Date;
}

export interface GapScanResult {
  sourceId: number;
  sourceCode: string;
  /** The days judged (empty when nothing had ended since the last scan). */
  days: string[];
  newGaps: number;
  skipped?: string;
}

export interface GapQuery {
  page: number;
  limit: number;
  status?: 'open' | 'resolved' | 'waived' | 'all';
  sourceId?: number;
  propertyId?: number;
  subMeterId?: number;
  from?: string;
  to?: string;
  search?: string;
}

/** The local clock of a zone as `HH:mm`. */
function localHHmm(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
}

/**
 * The last day a source's missing-reading scan may judge: the day whose delivery is now overdue.
 *   - a source with a CUT-OFF (`expectation.cutoffTime`, HH:mm in the source's zone): the day is judged once that time has passed ON that day — today, after the cut-off, else yesterday;
 *   - a source without one: a day is judged once the next day's 06:00 (source zone) has passed — the day before yesterday until then, yesterday after it.
 * Pure and zone-aware, so a source in another time zone is judged by ITS clock, never the server's.
 */
export function lastJudgeableDay(now: Date, timeZone: string, cutoffTime?: string | null): string {
  const today = instantToZonedDate(now, timeZone);
  const clock = localHHmm(now, timeZone);
  if (cutoffTime && /^\d{2}:\d{2}$/.test(cutoffTime)) return clock >= cutoffTime ? today : addDaysIso(today, -1);
  return clock >= DEFAULT_GRACE_HHMM ? addDaysIso(today, -1) : addDaysIso(today, -2);
}

/**
 * Missing-reading detection. For every source with an EXPECTATION it asks, for each day that has ended in the source's own time zone: which active meters were supposed to report that day,
 * and which of them have no reading? Each such (source, meter, day) is recorded in `reading_gaps` — a fact, never an estimate: nothing is interpolated, copied or invented, and a gap
 * closes only when a real reading arrives or a person waives the day with a reason.
 *
 * Who is "supposed to report": a meter that measured a unit on that day (its assignment window — so a replaced meter is expected until the replacement day and its successor from it, and a
 * meter in stock is never expected) and is active, and that the source is known to deliver for: an alias-strategy source expects the meters with an identifier valid on that day; a source
 * with a configured scope (communities / properties) expects every meter in it; the legacy DTU-file rule expects every meter under a DTU; any other source expects the meters that reported
 * through it recently. A meter that another source delivered a reading for that day is not missing.
 *
 * Paused and disabled sources are not scanned (their outage is the alert's business, not thousands of gaps). The scan is idempotent (`UNIQUE (source, meter, day)`) and resumes where
 * it stopped (`reading_sources.last_gap_scan_date`).
 */
@Injectable()
export class ReadingGapService {
  private readonly logger = new Logger(ReadingGapService.name);

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  // ───────────────────────────────────────── the scan ─────────────────────────────────────────

  /** Scans every eligible source; never throws for one source's failure. */
  async scanAll(now: Date = new Date()): Promise<GapScanResult[]> {
    const candidates = await this.sources.find({ where: { enabled: true, paused: false } });
    const results: GapScanResult[] = [];
    for (const source of candidates) {
      if (!source.expectation || source.expectation.type === 'none') continue;
      try {
        results.push(await this.scanSource(source, { now }));
      } catch (err) {
        this.logger.warn(`Missing-reading scan of ${source.code} failed: ${err instanceof Error ? err.message : String(err)}`);
        results.push({ sourceId: source.id, sourceCode: source.code, days: [], newGaps: 0, skipped: 'The scan failed; it is retried on the next run.' });
      }
    }
    await this.resolveArrived();
    return results;
  }

  async scanSource(source: ReadingSource, options: GapScanOptions = {}): Promise<GapScanResult> {
    const base = { sourceId: source.id, sourceCode: source.code };
    const expectation = source.expectation as ExpectationConfig | null;
    if (!expectation || expectation.type === 'none') return { ...base, days: [], newGaps: 0, skipped: 'The source has no expectation configured (Expected deliveries).' };
    if (options.from && !isValidIsoDate(options.from)) throw new BadRequestException('from must be a real date written YYYY-MM-DD');
    if (options.to && !isValidIsoDate(options.to)) throw new BadRequestException('to must be a real date written YYYY-MM-DD');

    const now = options.now ?? new Date();
    const through = options.to ?? lastJudgeableDay(now, source.timezone, expectation.cutoffTime);
    let from: string;
    if (options.from) from = options.from;
    else if (source.lastGapScanDate) from = addDaysIso(String(source.lastGapScanDate).slice(0, 10), 1);
    else from = addDaysIso(through, -(FIRST_SCAN_DAYS - 1));
    if (from > through) return { ...base, days: [], newGaps: 0 };
    // never more than GAP_SCAN_MAX_DAYS at once: a long outage is caught up over several scans
    const lastDay = addDaysIso(from, GAP_SCAN_MAX_DAYS - 1) < through ? addDaysIso(from, GAP_SCAN_MAX_DAYS - 1) : through;

    const days: string[] = [];
    let newGaps = 0;
    for (let day = from; day <= lastDay; day = addDaysIso(day, 1)) {
      days.push(day);
      newGaps += await this.scanDay(source, expectation, day);
    }
    if (!options.from) await this.sources.update(source.id, { lastGapScanDate: lastDay } as never);
    if (newGaps > 0) {
      await this.audit.record({
        moduleName: AUDIT_MODULE.READING_SOURCE,
        entityId: source.id,
        action: READING_SOURCE_AUDIT_ACTION.GAP_SCAN,
        newValue: { from: days[0], to: days[days.length - 1], newGaps },
      });
    }
    return { ...base, days, newGaps };
  }

  /** Records the (meter, day) pairs of ONE day that were expected from the source and have no reading; returns how many are new. */
  private async scanDay(source: ReadingSource, expectation: ExpectationConfig, day: string): Promise<number> {
    const strategy = (source.mapping as { meterKey?: { strategy?: string } } | null)?.meterKey?.strategy ?? 'sub_meter_code';
    const communityIds = (expectation.communityIds ?? []).map(Number).filter(Number.isInteger);
    const propertyIds = (expectation.propertyIds ?? []).map(Number).filter(Number.isInteger);
    const scoped = communityIds.length > 0 || propertyIds.length > 0;

    const joins: string[] = [];
    const where: string[] = ["sm.status = 'active'", 'sm.deleted_at IS NULL'];
    const params: unknown[] = [source.id, day, day, day];

    if (expectation.type === 'file_per_dtu') joins.push('JOIN master_meters mm ON mm.id = sm.master_meter_id AND mm.dtu_id IS NOT NULL AND mm.deleted_at IS NULL');
    if (communityIds.length > 0 && propertyIds.length > 0) {
      where.push(`(p.community_id IN (${communityIds.map(() => '?').join(',')}) OR p.id IN (${propertyIds.map(() => '?').join(',')}))`);
      params.push(...communityIds, ...propertyIds);
    } else if (communityIds.length > 0) {
      where.push(`p.community_id IN (${communityIds.map(() => '?').join(',')})`);
      params.push(...communityIds);
    } else if (propertyIds.length > 0) {
      where.push(`p.id IN (${propertyIds.map(() => '?').join(',')})`);
      params.push(...propertyIds);
    }

    if (strategy === 'alias') {
      where.push(
        `EXISTS (SELECT 1 FROM meter_external_ids e WHERE e.sub_meter_id = sm.id AND e.source_id = ? AND e.status = 'verified' AND (e.valid_from IS NULL OR e.valid_from <= ?) AND (e.valid_to IS NULL OR ? <= e.valid_to))`,
      );
      params.push(source.id, day, day);
    } else if (!scoped && expectation.type !== 'file_per_dtu') {
      // no scope and no DTU rule: the meters that reported through THIS source recently (the legacy source's old rows carry no source id, only their file)
      const reported = source.isLegacy ? '(h.source_id = ? OR (h.source_id IS NULL AND h.source_file_id IS NOT NULL))' : 'h.source_id = ?';
      where.push(`EXISTS (SELECT 1 FROM meter_readings h WHERE h.sub_meter_id = sm.id AND ${reported} AND h.reading_date BETWEEN ? AND ? AND h.deleted_at IS NULL)`);
      params.push(source.id, addDaysIso(day, -HISTORY_DAYS), addDaysIso(day, -1));
    }
    where.push('NOT EXISTS (SELECT 1 FROM meter_readings r WHERE r.sub_meter_id = sm.id AND r.reading_date = ? AND r.deleted_at IS NULL)');
    params.push(day);

    const result = await this.dataSource.query(
      `INSERT IGNORE INTO reading_gaps (source_id, sub_meter_id, unit_id, property_id, reading_date, status, detected_at)
       SELECT ?, sm.id, a.unit_id, u.property_id, ?, 'open', NOW(6)
         FROM sub_meters sm
         JOIN meter_assignments a ON a.sub_meter_id = sm.id AND a.deleted_at IS NULL AND a.effective_from <= ? AND (a.effective_to IS NULL OR a.effective_to > ?)
         JOIN units u ON u.id = a.unit_id AND u.deleted_at IS NULL
         JOIN properties p ON p.id = u.property_id
         ${joins.join('\n')}
        WHERE ${where.join(' AND ')}`,
      // the SELECT list has two placeholders (source, day); the rest follow the order they appear in the SQL
      [params[0], params[1], params[2], params[3], ...params.slice(4)],
    );
    return Number(result?.affectedRows ?? 0);
  }

  /** Closes the open gaps whose reading has arrived since (any source, any status: a reading that came is a reading that came). */
  async resolveArrived(): Promise<number> {
    const result = await this.dataSource.query(
      `UPDATE reading_gaps g JOIN meter_readings r ON r.sub_meter_id = g.sub_meter_id AND r.reading_date = g.reading_date AND r.deleted_at IS NULL
          SET g.status = 'resolved', g.resolved_at = NOW(6), g.resolved_reading_id = r.id WHERE g.status = 'open'`,
    );
    return Number(result?.affectedRows ?? 0);
  }

  // ───────────────────────────────────────── reading ─────────────────────────────────────────

  async list(query: GapQuery) {
    const where: string[] = [];
    const params: unknown[] = [];
    const status = query.status ?? 'open';
    if (status !== 'all') { where.push('g.status = ?'); params.push(status); }
    if (query.sourceId) { where.push('g.source_id = ?'); params.push(query.sourceId); }
    if (query.propertyId) { where.push('g.property_id = ?'); params.push(query.propertyId); }
    if (query.subMeterId) { where.push('g.sub_meter_id = ?'); params.push(query.subMeterId); }
    if (query.from) { where.push('g.reading_date >= ?'); params.push(query.from); }
    if (query.to) { where.push('g.reading_date <= ?'); params.push(query.to); }
    if (query.search) { where.push('(sm.sub_meter_code LIKE ? OR u.unit_number LIKE ? OR p.property_name LIKE ?)'); params.push(likeContainsPattern(query.search), likeContainsPattern(query.search), likeContainsPattern(query.search)); }
    const base = `FROM reading_gaps g JOIN reading_sources s ON s.id = g.source_id JOIN sub_meters sm ON sm.id = g.sub_meter_id LEFT JOIN units u ON u.id = g.unit_id LEFT JOIN properties p ON p.id = g.property_id${where.length ? ' WHERE ' + where.join(' AND ') : ''}`;
    const [{ n }] = await this.dataSource.query(`SELECT COUNT(*) AS n ${base}`, params);
    const rows: Array<Record<string, unknown>> = await this.dataSource.query(
      `SELECT g.id, g.source_id AS sourceId, s.name AS sourceName, g.sub_meter_id AS subMeterId, sm.sub_meter_code AS subMeterCode, g.unit_id AS unitId, u.unit_number AS unitNumber,
              g.property_id AS propertyId, p.property_name AS propertyName, DATE_FORMAT(g.reading_date, '%Y-%m-%d') AS readingDate, g.status, g.detected_at AS detectedAt,
              g.resolved_at AS resolvedAt, g.waived_at AS waivedAt, g.waive_reason AS waiveReason
         ${base} ORDER BY g.reading_date DESC, g.id DESC LIMIT ? OFFSET ?`,
      [...params, query.limit, (Math.max(1, query.page) - 1) * query.limit],
    );
    return { items: rows, total: Number(n), page: Math.max(1, query.page), limit: query.limit };
  }

  /** Open gaps by source and by property (the badge, the dashboard and Billing Readiness). */
  async summary(propertyId?: number) {
    const scope = propertyId ? 'AND g.property_id = ?' : '';
    const args = propertyId ? [propertyId] : [];
    const bySource: Array<{ sourceId: number; sourceName: string; n: number; meters: number; oldest: string }> = await this.dataSource.query(
      `SELECT g.source_id AS sourceId, s.name AS sourceName, COUNT(*) AS n, COUNT(DISTINCT g.sub_meter_id) AS meters, DATE_FORMAT(MIN(g.reading_date), '%Y-%m-%d') AS oldest
         FROM reading_gaps g JOIN reading_sources s ON s.id = g.source_id WHERE g.status = 'open' ${scope} GROUP BY g.source_id, s.name ORDER BY n DESC`,
      args,
    );
    const total = bySource.reduce((sum, r) => sum + Number(r.n), 0);
    return { open: total, bySource: bySource.map((r) => ({ sourceId: Number(r.sourceId), sourceName: r.sourceName, gaps: Number(r.n), meters: Number(r.meters), oldest: r.oldest })) };
  }

  // ───────────────────────────────────────── waiving ─────────────────────────────────────────

  /** A person decides no reading will come for these days (the meter was off, the building empty …): the gaps are waived with the reason, never deleted. */
  async waive(ids: number[], reason: string, actorId?: number): Promise<{ waived: number; skipped: number }> {
    const text = (reason ?? '').trim();
    if (text.length < WAIVE_REASON_MIN_LENGTH) throw new BadRequestException(`Give a reason of at least ${WAIVE_REASON_MIN_LENGTH} characters: it is kept with every day waived.`);
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) throw new BadRequestException('Name the gaps to waive.');
    if (distinct.length > 500) throw new BadRequestException('Waive at most 500 gaps at once.');
    const found: Array<{ id: number; source_id: number }> = await this.dataSource.query(`SELECT id, source_id FROM reading_gaps WHERE id IN (${distinct.map(() => '?').join(',')})`, distinct);
    if (found.length === 0) throw new NotFoundException('No such gap');
    const result = await this.dataSource.query(
      `UPDATE reading_gaps SET status = 'waived', waived_by_id = ?, waived_at = NOW(6), waive_reason = ? WHERE status = 'open' AND id IN (${distinct.map(() => '?').join(',')})`,
      [actorId ?? null, text.slice(0, 500), ...distinct],
    );
    const waived = Number(result?.affectedRows ?? 0);
    const bySource = new Map<number, number>();
    for (const f of found) bySource.set(Number(f.source_id), (bySource.get(Number(f.source_id)) ?? 0) + 1);
    for (const [sourceId, count] of bySource) {
      await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: sourceId, action: READING_SOURCE_AUDIT_ACTION.GAP_WAIVE, newValue: { gaps: count, reason: text }, performedBy: actorId });
    }
    return { waived, skipped: distinct.length - waived };
  }
}
