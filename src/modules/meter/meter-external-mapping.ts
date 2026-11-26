import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { todayInBusinessZone } from '../../common/utils/business-date.util';

/**
 * What a business user sees of a meter's EXTERNAL mapping (the identifier a meter-reading provider uses for it) — and ONLY this: the provider's name, the identifier the provider
 * uses for the meter, and the mapping's status. It is read-only and composed here, inside the meter module's own authorised read (METER_VIEW / METER_INVENTORY_VIEW), so a business role
 * never needs the SUPER_ADMIN-only Integration Management permissions (READING_SOURCE_*), which stay exactly as they are.
 *
 * Nothing else leaves this module: no import or import history, no raw provider payload, no provider record waiting for a decision (the exception queue), no source configuration or
 * credentials, no dates, no way the mapping came about, no ids. A mapping is made, closed and revoked — and an exception resolved — only by the external-meter-import and
 * reading-source services, under their own permissions and audit; nothing here writes.
 */
export type ExternalMappingState = 'verified' | 'closed' | 'revoked';
/** `mapped` = at least one verified mapping applies today; otherwise `not_mapped` (closed or revoked mappings alone do not apply). */
export type ExternalMappingStatus = 'mapped' | 'not_mapped';

/** One row as the database returns it. The dates and the id only decide a mapping's state and the order of the list — they never reach the response. */
export interface ExternalMappingRow {
  id: number | string;
  externalId: string;
  status: string;
  validFrom: string | null;
  validTo: string | null;
  sourceName: string;
}

/** The three facts a business screen shows about one mapping. */
export interface ExternalMappingItem {
  sourceName: string;
  externalId: string;
  state: ExternalMappingState;
}

export interface ExternalMappingSummary {
  status: ExternalMappingStatus;
  mappings: ExternalMappingItem[];
}

const STATE_RANK: Record<ExternalMappingState, number> = { verified: 0, closed: 1, revoked: 2 };

/** A mapping applies while it is verified and its last valid day (inclusive) has not passed; it is closed once that day is behind us; revoked when an administrator withdrew it. */
export function externalMappingState(row: Pick<ExternalMappingRow, 'status' | 'validTo'>, today: string): ExternalMappingState {
  if (row.status === 'revoked') return 'revoked';
  if (row.validTo && row.validTo < today) return 'closed';
  return 'verified';
}

export function buildExternalMappingSummary(rows: readonly ExternalMappingRow[], today: string): ExternalMappingSummary {
  const ranked = rows
    .map((row) => ({ row, state: externalMappingState(row, today) }))
    .sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state] || (b.row.validFrom ?? '').localeCompare(a.row.validFrom ?? '') || Number(b.row.id) - Number(a.row.id));
  // Only the three approved facts are copied out: the row's other columns stay behind.
  const mappings = ranked.map(({ row, state }): ExternalMappingItem => ({ sourceName: row.sourceName, externalId: row.externalId, state }));
  return { status: mappings.some((m) => m.state === 'verified') ? 'mapped' : 'not_mapped', mappings };
}

const MAPPINGS_SQL = `
  SELECT e.id AS id, e.external_id AS externalId, e.status AS status,
         DATE_FORMAT(e.valid_from, '%Y-%m-%d') AS validFrom, DATE_FORMAT(e.valid_to, '%Y-%m-%d') AS validTo,
         rs.name AS sourceName
    FROM meter_external_ids e
    INNER JOIN reading_sources rs ON rs.id = e.source_id
   WHERE e.sub_meter_id = ?
   ORDER BY e.id DESC`;

const logger = new Logger('MeterExternalMapping');

/**
 * The external-mapping summary of one sub meter, or `null` when it cannot be read — most likely a database whose external-meter-import migration has not run yet. The meter's
 * own details must still load in that case (and the screen says the mapping is unavailable), so a failure here is logged and never thrown.
 */
export async function loadExternalMappingSummary(dataSource: DataSource, subMeterId: number): Promise<ExternalMappingSummary | null> {
  try {
    const rows = (await dataSource.query(MAPPINGS_SQL, [subMeterId])) as ExternalMappingRow[];
    return buildExternalMappingSummary(rows, todayInBusinessZone());
  } catch (error) {
    logger.warn(`The external mapping of sub meter ${subMeterId} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
