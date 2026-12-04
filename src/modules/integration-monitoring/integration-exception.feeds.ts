import { ExceptionCategory } from './entities/integration-exception.entity';

/**
 * Where each kind of exception comes from. A feed names the UNDERLYING table, the condition under which a record "needs attention" and how that record is described in the queue — the
 * queue copies none of the record's state: it is rebuilt from these definitions on every refresh, so it can never drift from the tables that are the truth.
 *
 *  • `from` is `FROM <table> x [JOIN …] WHERE <needs attention>` — the record's primary key is always `x.id`. It is used twice: to SELECT the records that need attention and, with `AND x.id = ie.ref_id`
 *    appended, to ask "does this exception's record still need attention?" when closing exceptions (so the two can never disagree about the condition).
 *  • `columns` produces, in this order and with these aliases: severity, title, detail, sourceId, subMeterId, unitId, propertyId, eventDate (a YYYY-MM-DD string or NULL).
 *
 * `sourceKind` says what `sourceId` is: a reading source, or an integration (master-data) source — the two registries are different tables.
 */
export interface ExceptionFeed {
  category: ExceptionCategory;
  /** What the record is, as stored in `ref_type` (the underlying table's entity). */
  refType: string;
  sourceKind: 'reading' | 'integration' | null;
  from: string;
  columns: string;
}

const DAY = (column: string): string => `DATE_FORMAT(${column}, '%Y-%m-%d')`;
const TITLE = (expression: string): string => `LEFT(${expression}, 200)`;

export const EXCEPTION_FEEDS: readonly ExceptionFeed[] = [
  {
    // A provider's meter the engine could not map on verified evidence (ambiguous, unknown, conflicting). NEVER closed by anything but the record's own resolution.
    category: ExceptionCategory.MAPPING_ERROR,
    refType: 'meter_master_record',
    sourceKind: 'reading',
    from: `FROM meter_master_records x WHERE x.status = 'pending_review'`,
    columns: [
      `'medium' AS severity`,
      `${TITLE(`CONCAT('Provider meter ', COALESCE(x.external_meter_id, x.serial_number, x.record_key), ' could not be matched')`)} AS title`,
      `COALESCE(x.exception_detail, x.exception_type) AS detail`,
      `x.source_id AS sourceId`,
      `NULL AS subMeterId`,
      `NULL AS unitId`,
      `NULL AS propertyId`,
      `NULL AS eventDate`,
    ].join(', '),
  },
  {
    // A stored reading that could not be linked to a meter, or to a unit on its day (VAL-007 / VAL-012 / no assignment).
    category: ExceptionCategory.ORPHAN_READING,
    refType: 'meter_reading',
    sourceKind: 'reading',
    from: `FROM meter_readings x LEFT JOIN sub_meters sm ON sm.id = x.sub_meter_id WHERE x.deleted_at IS NULL AND x.approval_status = 'pending' AND (x.sub_meter_id IS NULL OR x.unit_id IS NULL)`,
    columns: [
      `'medium' AS severity`,
      `${TITLE(
        `CASE WHEN x.sub_meter_id IS NULL THEN CONCAT('Reading from unknown meter ', x.meter_id) WHEN x.anomaly_code = 'VAL-012' THEN CONCAT('Reading from a replaced device ', x.meter_id) ELSE CONCAT('Meter ', COALESCE(sm.sub_meter_code, x.meter_id), ' had no unit on ', ${DAY('x.reading_date')}) END`,
      )} AS title`,
      `x.anomaly_message AS detail`,
      `x.source_id AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `x.unit_id AS unitId`,
      `x.property_id AS propertyId`,
      `${DAY('x.reading_date')} AS eventDate`,
    ].join(', '),
  },
  {
    // A linked reading the automatic checks flagged and nobody has decided (its risk level sets the severity). A late reading in a billed period is its own category.
    category: ExceptionCategory.VALIDATION_FAILURE,
    refType: 'meter_reading',
    sourceKind: 'reading',
    from: `FROM meter_readings x WHERE x.deleted_at IS NULL AND x.approval_status = 'pending' AND x.anomaly_code IS NOT NULL AND x.sub_meter_id IS NOT NULL AND x.unit_id IS NOT NULL AND x.anomaly_code <> 'VAL-013'`,
    columns: [
      `CASE x.risk_level WHEN 'critical' THEN 'critical' WHEN 'high' THEN 'high' ELSE 'medium' END AS severity`,
      `${TITLE(`CONCAT(x.anomaly_code, ': meter ', x.meter_id, ' on ', ${DAY('x.reading_date')})`)} AS title`,
      `x.anomaly_message AS detail`,
      `x.source_id AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `x.unit_id AS unitId`,
      `x.property_id AS propertyId`,
      `${DAY('x.reading_date')} AS eventDate`,
    ].join(', '),
  },
  {
    category: ExceptionCategory.DUPLICATE_CONFLICT,
    refType: 'reading_conflict',
    sourceKind: 'reading',
    from: `FROM reading_conflicts x LEFT JOIN sub_meters sm ON sm.id = x.sub_meter_id WHERE x.status = 'open'`,
    columns: [
      `'medium' AS severity`,
      `${TITLE(`CONCAT('Conflicting value for ', COALESCE(sm.sub_meter_code, x.meter_code), ' on ', ${DAY('x.reading_date')})`)} AS title`,
      `CONCAT('Stored ', COALESCE(x.existing_value, '—'), ', incoming ', x.incoming_value) AS detail`,
      `x.source_id AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `sm.unit_id AS unitId`,
      `sm.property_id AS propertyId`,
      `${DAY('x.reading_date')} AS eventDate`,
    ].join(', '),
  },
  {
    category: ExceptionCategory.MISSING_READING,
    refType: 'reading_gap',
    sourceKind: 'reading',
    from: `FROM reading_gaps x LEFT JOIN sub_meters sm ON sm.id = x.sub_meter_id WHERE x.status = 'open'`,
    columns: [
      `'medium' AS severity`,
      `${TITLE(`CONCAT('No reading from ', COALESCE(sm.sub_meter_code, CONCAT('meter ', x.sub_meter_id)), ' on ', ${DAY('x.reading_date')})`)} AS title`,
      `'Expected from the source and not received. A missing reading is never estimated.' AS detail`,
      `x.source_id AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `x.unit_id AS unitId`,
      `x.property_id AS propertyId`,
      `${DAY('x.reading_date')} AS eventDate`,
    ].join(', '),
  },
  {
    category: ExceptionCategory.FAILED_BATCH,
    refType: 'reading_raw_payload',
    sourceKind: 'reading',
    from: `FROM reading_raw_payloads x WHERE x.status = 'failed' AND x.purged_at IS NULL`,
    columns: [
      `'high' AS severity`,
      `${TITLE(`CONCAT('Batch ', COALESCE(x.file_name, x.batch_key), ' failed')`)} AS title`,
      `x.error_message AS detail`,
      `x.source_id AS sourceId`,
      `NULL AS subMeterId`,
      `NULL AS unitId`,
      `NULL AS propertyId`,
      `${DAY('x.received_at')} AS eventDate`,
    ].join(', '),
  },
  {
    category: ExceptionCategory.REPLACEMENT_MAPPING,
    refType: 'meter_replacement_mapping',
    sourceKind: 'reading',
    from: `FROM meter_replacement_mappings x LEFT JOIN sub_meters nsm ON nsm.id = x.new_sub_meter_id WHERE x.status = 'pending'`,
    columns: [
      `'high' AS severity`,
      `${TITLE(`CONCAT('New device ', COALESCE(nsm.sub_meter_code, x.new_sub_meter_id), ' has no identifier at the source')`)} AS title`,
      `CONCAT('Replaced ', x.old_external_id, ' on ', ${DAY('x.replacement_date')}, '. Readings under the new device are unlinked until it is mapped.') AS detail`,
      `x.source_id AS sourceId`,
      `x.new_sub_meter_id AS subMeterId`,
      `nsm.unit_id AS unitId`,
      `nsm.property_id AS propertyId`,
      `${DAY('x.replacement_date')} AS eventDate`,
    ].join(', '),
  },
  {
    // A reading dated inside a period a bill was already issued for (VAL-013): the bill is never changed, the difference goes through a credit or debit note.
    category: ExceptionCategory.POST_BILLING_READING,
    refType: 'meter_reading',
    sourceKind: 'reading',
    from: `FROM meter_readings x WHERE x.deleted_at IS NULL AND x.approval_status = 'pending' AND x.anomaly_code = 'VAL-013'`,
    columns: [
      `'high' AS severity`,
      `${TITLE(`CONCAT('Late reading for ', x.meter_id, ' on ', ${DAY('x.reading_date')}, ' inside a billed period')`)} AS title`,
      `x.anomaly_message AS detail`,
      `x.source_id AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `x.unit_id AS unitId`,
      `x.property_id AS propertyId`,
      `${DAY('x.reading_date')} AS eventDate`,
    ].join(', '),
  },
  {
    category: ExceptionCategory.METER_EVENT,
    refType: 'meter_event',
    sourceKind: null,
    from: `FROM meter_events x JOIN sub_meters sm ON sm.id = x.sub_meter_id WHERE x.status = 'pending'`,
    columns: [
      `'medium' AS severity`,
      `${TITLE(`CONCAT('Proposed ', REPLACE(x.event_type, '_', ' '), ' on ', sm.sub_meter_code, ', ', ${DAY('x.event_date')})`)} AS title`,
      `x.reason AS detail`,
      `NULL AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `sm.unit_id AS unitId`,
      `sm.property_id AS propertyId`,
      `${DAY('x.event_date')} AS eventDate`,
    ].join(', '),
  },
  {
    // RETIRED (2026-11-30): a synchronization no longer assigns or commissions meters, so nothing raises this exception. The feed stays (the category is still a value of the database ENUM) but matches no
    // row: an exception raised while the feature existed is closed as `auto_closed` by the next refresh, with its history kept. `sourceId` was an INTEGRATION source here.
    category: ExceptionCategory.METER_ASSIGNMENT,
    refType: 'meter_assignment_review',
    sourceKind: 'integration',
    from: `FROM meter_assignment_reviews x JOIN sub_meters sm ON sm.id = x.sub_meter_id WHERE 1 = 0`,
    columns: [
      `CASE WHEN x.status = 'pending' THEN 'medium' ELSE 'low' END AS severity`,
      `${TITLE(
        `CASE WHEN x.status = 'pending' THEN CONCAT('Meter ', sm.sub_meter_code, ' needs a unit') ELSE CONCAT('Meter ', sm.sub_meter_code, ' is assigned and waits to be commissioned') END`,
      )} AS title`,
      `COALESCE(x.detail, x.commissioning_reason) AS detail`,
      `x.source_id AS sourceId`,
      `x.sub_meter_id AS subMeterId`,
      `sm.unit_id AS unitId`,
      `sm.property_id AS propertyId`,
      `NULL AS eventDate`,
    ].join(', '),
  },
];

export const feedOf = (category: ExceptionCategory): ExceptionFeed => {
  const feed = EXCEPTION_FEEDS.find((candidate) => candidate.category === category);
  if (!feed) throw new Error(`No exception feed is defined for ${category}`);
  return feed;
};
