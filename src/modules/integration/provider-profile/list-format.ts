import { ProfileEntityDefinition } from './provider-profile.types';

/**
 * The PLAIN LIST request format — a reusable strategy, like the table format (table-format.ts), for an endpoint below the Base URL that answers a BARE JSON LIST and pages by `limit` / `offset`.
 *
 *   GET {Base URL}/<path>?limit=<n>&offset=<k>
 *   → 200 [ { "id": …, "<parent>_id": …, …fields }, … ]       (a bare array: no envelope, no cursor)
 *
 * It asks for exactly that and nothing more: no `select`, no `order`, no filter operator and no change-time filter. A system that documents only `limit` and `offset` (a serverless function that lists a
 * collection, for instance) is therefore never sent a parameter it did not promise to understand, and the whole list is read every time — an incremental read needs a filter this format does not assume. A source
 * may still state an order in its connector settings; it is then sent in the parameter the definition names (`orderParam`).
 *
 * Nothing in the engine knows which system uses it: an API style (api-styles.ts) names the format and the conventional names per entity type, and the engine reads the definition like any other.
 */

export interface ListEntityDefaults {
  /** The path segment below the Base URL (`master_meters` → `{Base URL}/master_meters`). */
  table: string;
  idField: string;
  /** The field that says when a row changed. Empty: none is assumed — and none is ever SENT as a filter in this format, so an entity read this way is always read in full. */
  updatedAtField: string;
  /** The field that names the record's parent in the same source (a sub meter's master meter). None for a master meter. */
  parentIdField?: string;
}

/** The request that fetches one entity type from a plain list endpoint, and how its answer is read. A fresh object each call: definitions are never shared. */
export function listEntityDefinition(defaults: ListEntityDefaults): ProfileEntityDefinition {
  return {
    method: 'GET',
    path: `/${defaults.table}`,
    // an order a source states is sent here; the format sends none of its own
    orderParam: 'order',
    params: { pageSize: { name: 'limit', in: 'query' } },
    pagination: { type: 'offset', offsetParam: { name: 'offset', in: 'query' } },
    response: {
      recordsPath: '',
      idPath: defaults.idField,
      ...(defaults.updatedAtField ? { updatedAtPath: defaults.updatedAtField, updatedAtFormat: 'iso' as const } : {}),
      ...(defaults.parentIdField ? { parentIdPath: defaults.parentIdField } : {}),
      fieldsPath: '',
      // a field such as `serial_number` is also offered as `serialNumber`: a system whose fields follow CCB's own names needs no field mapping
      keyStyle: 'snake_to_camel',
    },
    // One unreadable row is reported as a failed record with the reason; it never blocks the rest of the page and is never dropped silently.
    recordErrors: 'collect',
  };
}
