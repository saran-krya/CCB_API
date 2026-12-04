import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MeterKind, ownedMeterFields } from './meter-origin.constants';

/**
 * What a business user sees of the integration sources a meter is linked to by the meter MASTER-DATA sync (`entity_source_mappings`) — and only this: the source's name, the identifier the
 * source uses for the meter, when it last synced, and what the source REPORTED about where the meter is. Read-only, composed here inside the meter module's own authorised read
 * (METER_VIEW / METER_INVENTORY_VIEW), so reading a meter never needs the integration permissions. No connection detail, no source configuration and no payload leaves this module.
 *
 * `reported` is reference information for an administrator (a unit or property reference, a floor): it is never applied and never assigns, installs or commissions a meter — that is the Meter Assignment
 * workflow. `ownedFields` names the fields this source owns on the meter: when the source sends a change for the meter, those fields are overwritten with the source's values, so a screen that edits the
 * meter shows them as managed by the source.
 * (The identifier a READING provider uses for a sub meter is a different thing and has its own summary: meter-external-mapping.ts.)
 */
export interface MeterSourceMapping {
  sourceId: number;
  sourceName: string;
  externalId: string;
  lastSyncedAt: string | null;
  reported: Record<string, unknown> | null;
  /** The fields this source owns on this kind of meter (its ownership rules applied): what a later sync may overwrite. */
  ownedFields: string[];
}

interface Row {
  sourceId: number | string;
  sourceName: string;
  externalId: string;
  lastSyncedAt: string | null;
  externalContext: unknown;
  ownershipRules?: unknown;
}

const ENTITY_TYPE: Record<MeterKind, string> = { [MeterKind.MASTER]: 'master_meters', [MeterKind.SUB]: 'sub_meters' };

const SQL = `
  SELECT m.source_id AS sourceId, s.name AS sourceName, m.external_id AS externalId,
         DATE_FORMAT(m.last_synced_at, '%Y-%m-%dT%H:%i:%s') AS lastSyncedAt, m.external_context AS externalContext, s.ownership_rules AS ownershipRules
    FROM entity_source_mappings m
    INNER JOIN integration_sources s ON s.id = m.source_id
   WHERE m.entity_type = ? AND m.entity_id = ?
   ORDER BY m.id DESC`;

const logger = new Logger('MeterSourceMapping');

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }
  return typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** Pure: the rows as the response lists them. */
export function buildSourceMappings(rows: readonly Row[], kind: MeterKind = MeterKind.SUB): MeterSourceMapping[] {
  return rows.map((row) => {
    const reported = parseJsonObject(row.externalContext);
    return {
      sourceId: Number(row.sourceId),
      sourceName: row.sourceName,
      externalId: row.externalId,
      lastSyncedAt: row.lastSyncedAt ?? null,
      reported: reported && Object.keys(reported).length > 0 ? reported : null,
      ownedFields: ownedMeterFields(kind, parseJsonObject(row.ownershipRules)),
    };
  });
}

/** The sources linked to one meter, or `null` when they cannot be read (a database whose hybrid-inventory migration has not run yet): the meter's own details still load. */
export async function loadSourceMappings(dataSource: DataSource, kind: MeterKind, meterId: number): Promise<MeterSourceMapping[] | null> {
  try {
    return buildSourceMappings((await dataSource.query(SQL, [ENTITY_TYPE[kind], meterId])) as Row[], kind);
  } catch (error) {
    logger.warn(`The source mappings of ${kind} meter ${meterId} could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
