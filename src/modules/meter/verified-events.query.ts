import type { VerifiedMeterEvent } from '../sftp/reading-checks';

/** Anything with a TypeORM-style `query(sql, params)` (a DataSource, an EntityManager, a QueryRunner). */
export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/**
 * The VERIFIED register events (reset / roll-over / baseline correction) of these meters dated on or before `upTo`, by meter, oldest first. A proposed or rejected event is never
 * returned: it explains nothing until a second, authorised person has verified it. The ONE query behind the reading checks, bill generation and billing readiness, so the three always
 * agree on what a meter's register has been through.
 */
export async function queryVerifiedEvents(db: SqlRunner, subMeterIds: readonly number[], upTo = '9999-12-31'): Promise<Map<number, VerifiedMeterEvent[]>> {
  const result = new Map<number, VerifiedMeterEvent[]>();
  const ids = [...new Set(subMeterIds)];
  if (ids.length === 0) return result;
  const rows: Array<{ id: number; subMeterId: number; eventType: VerifiedMeterEvent['eventType']; eventDate: string; readingBefore: string | null; baselineAfter: string }> = await db.query(
    `SELECT id, sub_meter_id AS subMeterId, event_type AS eventType, DATE_FORMAT(event_date, '%Y-%m-%d') AS eventDate, reading_before AS readingBefore, baseline_after AS baselineAfter
       FROM meter_events WHERE status = 'verified' AND event_date <= ? AND sub_meter_id IN (${ids.map(() => '?').join(',')}) ORDER BY event_date`,
    [upTo, ...ids],
  );
  for (const r of rows) {
    const list = result.get(Number(r.subMeterId)) ?? [];
    list.push({
      id: Number(r.id),
      eventType: r.eventType,
      eventDate: r.eventDate,
      readingBefore: r.readingBefore === null || r.readingBefore === undefined ? null : Number(r.readingBefore),
      baselineAfter: Number(r.baselineAfter),
    });
    result.set(Number(r.subMeterId), list);
  }
  return result;
}
