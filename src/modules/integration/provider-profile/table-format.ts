import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ProfileEntityDefinition } from './provider-profile.types';

/**
 * The TABLE FORMAT — a reusable request strategy for a REST API that exposes ONE ENDPOINT PER COLLECTION (a "table") and lets the caller choose the fields, the order and a change filter in the query:
 *
 *   GET {Base URL}/<table>?select=*&order=id.asc&limit=<n>&offset=<k>[&updated_at=gte.<time>]
 *   → 200 [ { "id": …, "updated_at": …, "<parent>_id": …, …fields }, … ]       (a bare array: no envelope, no cursor)
 *
 * It is the communication pattern of the "Table-Based REST API" style (api-styles.ts), run by the same engine, the same sync, the same history and the same screens as every other style. Nothing in the engine
 * knows this format: an API style names it per entity type, and the engine reads the `ProfileEntityDefinition` it builds like any other. The details a different system would spell differently are METADATA of
 * the definition, not rules of the engine: the name of the order parameter (`orderParam`), the operator that travels in front of a change-time value (`valuePrefix`) and the fact that the change-time parameter
 * is named after the field it filters (`filtersByField`).
 *
 * What is CONVENTION here and not a fact about any particular system: the table names (`communities`, `properties`, `units`, `master_meters`, `sub_meters`) and the field names `id`, `updated_at`,
 * `community_id`, `property_id`. A source that spells them differently says so in its connector settings (table, id, updated-at and parent fields, order); the connection test and the sync contract validation
 * report what an answer really has. A field such as `unit_number` is also offered as `unitNumber`, so a system whose fields follow CCB's own names needs no field mapping at all.
 *
 * Meters are read exactly as they are from the CCB contract: they are INVENTORY. A meter that is read goes through the same inventory-only sync (matched by serial number, held for review when it is new or
 * ambiguous, never installed, assigned, commissioned or replaced), and a source only reads them when its person ticks them — they are never pre-selected. Nothing here ever writes to the remote
 * system — every request is a GET.
 */

/** The entity types a table-based source can supply. */
export const TABLE_FORMAT_ENTITY_TYPES: readonly MappedEntityType[] = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER];

export interface TableEntityDefaults {
  table: string;
  idField: string;
  updatedAtField: string;
  /** The field that names the record's parent in the same source (a property's community, a unit's property, a sub meter's master meter). None for a community and a master meter. */
  parentIdField?: string;
  orderBy: string;
}

/** The conventional names — what a source gets when it states nothing. The wizard pre-fills them from here (the API tells the web; the web keeps no copy). */
export const TABLE_FORMAT_DEFAULTS: Partial<Record<MappedEntityType, TableEntityDefaults>> = {
  [MappedEntityType.COMMUNITY]: { table: 'communities', idField: 'id', updatedAtField: 'updated_at', orderBy: 'id.asc' },
  [MappedEntityType.PROPERTY]: { table: 'properties', idField: 'id', updatedAtField: 'updated_at', parentIdField: 'community_id', orderBy: 'id.asc' },
  [MappedEntityType.UNIT]: { table: 'units', idField: 'id', updatedAtField: 'updated_at', parentIdField: 'property_id', orderBy: 'id.asc' },
  // a master meter has no parent (it is not placed by a sync); a sub meter hangs on its master meter of the same source
  [MappedEntityType.MASTER_METER]: { table: 'master_meters', idField: 'id', updatedAtField: 'updated_at', orderBy: 'id.asc' },
  [MappedEntityType.SUB_METER]: { table: 'sub_meters', idField: 'id', updatedAtField: 'updated_at', parentIdField: 'master_meter_id', orderBy: 'id.asc' },
};

/** The header a table-based API's key travels in unless the source names another one: gateways of this kind read `apikey`, not the engine's generic `X-API-Key`. */
export const TABLE_FORMAT_KEY_HEADER = 'apikey';

/** What the connection test asks of a table-based API when the person names no endpoint of their own: one row of the communities table — an authenticated read that proves the key can read. */
export const TABLE_FORMAT_CONNECTION_TEST = { endpoint: '/communities?select=*&limit=1', method: 'GET' as const, expectedStatusCodes: [200] };

/** The request that fetches one entity type in the table format under its conventional names; `undefined` for an entity type the format has none for. */
export function tableFormatEntityDefinition(entityType: MappedEntityType): ProfileEntityDefinition | undefined {
  const defaults = TABLE_FORMAT_DEFAULTS[entityType];
  return defaults ? tableFormatDefinition(defaults) : undefined;
}

/** The request that fetches ONE table under the given names, and how its answer is read — the format itself; which entity types use it, and under which names, is an API style's metadata (api-styles.ts). A fresh object each call. */
export function tableFormatDefinition(defaults: TableEntityDefaults): ProfileEntityDefinition {
  return {
    method: 'GET',
    path: `/${defaults.table}`,
    // A stable order is what makes offset paging safe: without one, rows can repeat or be skipped between two pages.
    staticQuery: { select: '*', order: defaults.orderBy },
    orderParam: 'order',
    params: {
      pageSize: { name: 'limit', in: 'query' },
      // Filters of this format are `<field>=<operator>.<value>`: "changed at or after" is `gte.` in front of the time — never a bare `<field>=<time>`, which would mean "equal to". The parameter IS the field it
      // filters (`filtersByField`), so a source that names its own change-time field changes the parameter with it.
      updatedSince: { name: defaults.updatedAtField, in: 'query', format: 'iso', valuePrefix: 'gte.', filtersByField: true },
    },
    pagination: { type: 'offset', offsetParam: { name: 'offset', in: 'query' } },
    response: {
      recordsPath: '',
      idPath: defaults.idField,
      updatedAtPath: defaults.updatedAtField,
      updatedAtFormat: 'iso',
      ...(defaults.parentIdField ? { parentIdPath: defaults.parentIdField } : {}),
      fieldsPath: '',
      keyStyle: 'snake_to_camel',
    },
    // One unreadable row is reported as a failed record with the reason; it never blocks the rest of the page and is never dropped silently.
    recordErrors: 'collect',
  };
}
