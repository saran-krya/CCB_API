/**
 * The database-computed key behind "one live unit number per property": `property_id:unit_number` while the unit is not soft-deleted, NULL once it is. A UNIQUE index on it (`UQ_units_property_unit_live`)
 * refuses a second live unit with the same number in the same property — atomically, whatever code path (a sync, an import, a manual create) tries — while a soft-deleted unit never blocks its number.
 *
 * MUST equal the text the migration registers in `typeorm_metadata` (a spec checks): TypeORM compares the registered text with the entity's, and a difference makes the developer-machine schema sync
 * re-issue an ALTER at every start (the lesson of `1798600000000-RegisterCoolingServiceGeneratedColumn.ts`; the same pattern as `OPEN_UNIT_KEY_EXPRESSION` on meter assignments).
 */
export const LIVE_UNIT_KEY_EXPRESSION = "CASE WHEN `deleted_at` IS NULL THEN CONCAT(`property_id`, ':', `unit_number`) ELSE NULL END";

/** The name of the unique index on the generated key — mapped on the entity and created by the migration. */
export const LIVE_UNIT_KEY_INDEX = 'UQ_units_property_unit_live';
