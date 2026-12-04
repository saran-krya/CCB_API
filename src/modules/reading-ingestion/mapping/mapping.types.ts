/**
 * The declarative description of how ONE reading source's payload becomes CCB meter readings. It is plain JSON stored on the source
 * (`reading_sources.mapping_json`), validated by `validateMapping`, and interpreted by `mapRecords` — nothing in it is ever executed as code:
 * every transform is one of a fixed list, every path is a restricted dotted/bracket path, every regular expression is length-limited and checked.
 */

export const PAYLOAD_FORMATS = ['csv', 'xlsx', 'json', 'xml'] as const;
export type PayloadFormat = (typeof PAYLOAD_FORMATS)[number];

export const METER_KEY_STRATEGIES = ['sub_meter_code', 'serial_number', 'm_bus_address', 'alias'] as const;
/** How the source's own meter identifier is matched to a CCB sub meter: its sub meter code (as the SFTP files do), its serial number, its M-Bus address,
 *  or an explicit alias registered for the source (`meter_external_ids`). */
export type MeterKeyStrategy = (typeof METER_KEY_STRATEGIES)[number];

/** Spellings saved before the generic business code was removed from sub meters: a stored source mapping may still say `business_code`, which now means the sub meter code. */
const LEGACY_METER_KEY_STRATEGIES: Readonly<Record<string, MeterKeyStrategy>> = { business_code: 'sub_meter_code' };

/** A stored or submitted strategy name as the current one (a legacy spelling resolved, nothing else guessed); undefined when it is not a strategy at all. */
export function currentMeterKeyStrategy(value: unknown): MeterKeyStrategy | undefined {
  if (typeof value !== 'string') return undefined;
  if ((METER_KEY_STRATEGIES as readonly string[]).includes(value)) return value as MeterKeyStrategy;
  return Object.prototype.hasOwnProperty.call(LEGACY_METER_KEY_STRATEGIES, value) ? LEGACY_METER_KEY_STRATEGIES[value] : undefined;
}

/** One step applied, in order, to a field's text. A fixed list: there is no expression language. */
export type TransformStep =
  | { op: 'trim' }
  | { op: 'upper' }
  | { op: 'lower' }
  | { op: 'strip'; chars: string }
  | { op: 'replace'; find: string; with: string }
  | { op: 'prefix'; value: string }
  | { op: 'suffix'; value: string }
  | { op: 'substring'; start: number; end?: number }
  | { op: 'extract'; pattern: string; group?: number };

/** Where one canonical field comes from. Exactly one of `from` / `fromFileName` / `const` supplies it; `default` fills an empty result. */
export interface FieldRule {
  /** csv / xlsx: the column header. json / xml: a path relative to one record (`meter.id`, `readings[0].value`, `@id`). */
  from?: string;
  /** The name of a named group in `fileName.pattern` (e.g. the date or the DTU taken from the file name). */
  fromFileName?: string;
  /** A fixed text or number (e.g. every record of this source is in kWh). */
  const?: string | number;
  default?: string;
  transforms?: TransformStep[];
}

export interface CsvOptions {
  delimiter?: string;
  encoding?: 'utf-8' | 'utf-16le' | 'latin1';
  /** false: the file has no header row and `headers` names the columns in order. */
  hasHeader?: boolean;
  headers?: string[];
  skipLines?: number;
  quote?: string;
}

export interface XlsxOptions {
  /** Sheet name or 1-based sheet number. Default: the first sheet. */
  sheet?: string | number;
  /** 1-based row that holds the column names. Default 1. */
  headerRow?: number;
}

export interface MappingConfig {
  version: 1;
  format: PayloadFormat;
  csv?: CsvOptions;
  xlsx?: XlsxOptions;
  /** json / xml: the path from the document root to the array / repeated element holding one record each (`$.data[*]`, `readings.reading`). */
  recordsPath?: string;
  /** Optional: a regular expression with named groups applied to the file name (`^DTU_(?<dtu>.+)_(?<date>\d{8})\.csv$`). */
  fileName?: { pattern: string };
  fields: {
    meterKey: FieldRule;
    /** The reading's date — or its full timestamp, when the source sends one (see `date.format`). */
    readingDate: FieldRule;
    /** A separate time-of-day column, when the date and the time arrive in two fields. */
    readingTime?: FieldRule;
    value: FieldRule;
    unit?: FieldRule;
  };
  meterKey: { strategy: MeterKeyStrategy };
  date: {
    /** `YYYY-MM-DD`-style tokens (YYYY YY MM DD HH mm ss SSS), `iso`, `epoch_s` or `epoch_ms`. */
    format: string;
    /** IANA zone of the source's local timestamps and of the business day the reading belongs to (e.g. `Asia/Dubai`). */
    timezone: string;
    /** When the source sends several timestamped values per meter per day: which one is THE daily reading. `only` = no selection, every row goes on. */
    pick: 'only' | 'last_in_day' | 'first_in_day';
  };
  value: {
    /** The one supported meaning of a value: a cumulative meter register. A consumption delta is rejected, never guessed. */
    semantics: 'cumulative_register';
    decimalSeparator: '.' | ',';
    thousandsSeparator?: ',' | '.' | ' ' | "'";
  };
  units: {
    /** `strict` (every source except the legacy SFTP one): the value is converted to kWh with a configured factor, or the row is rejected.
     *  `passthrough`: the unit label is kept as received (only the legacy SFTP source, whose files have always been taken as they come). */
    mode: 'strict' | 'passthrough';
    /** The unit of a source that does not send one. Never assumed: without it a row without a unit is rejected. */
    defaultUnit?: string;
    /** Unit label (case-insensitive) -> factor to kWh, e.g. `{ "MWh": 1000, "Wh": 0.001 }`. kWh itself is always known. */
    conversions: Record<string, number>;
  };
  /** The reading frequency. `daily` (one cumulative reading per meter per day) is the only one the storage supports today. */
  frequency: 'daily';
}

/** A record as parsed from a payload, before any mapping. */
export interface RawRecord {
  /** Where it came from, for traceability: `row 12`, `record 3`. */
  ref: string;
  /** csv / xlsx: header -> text. json / xml: the record's object. */
  data: unknown;
}

/** One reading after mapping and unit normalization: the values are exactly what the ingestion core receives. */
export interface MappedReading {
  /** The source's own meter identifier (resolved to a CCB sub meter code afterwards, per the meterKey strategy). */
  meterKey: string;
  /** `YYYY-MM-DD` when valid; the raw text otherwise, so the core's own validation flags it. */
  readingDate: string;
  /** ISO instant when the source sent a time of day. */
  observedAt: string | null;
  /** Plain decimal text in kWh (4 decimals) when the value was valid; the raw text otherwise, so the core flags it. */
  value: string;
  unit: string;
  rowRef: string;
}

export interface RejectedRow {
  rowRef: string;
  reason: string;
  field?: 'unit' | 'value' | 'meterKey' | 'readingDate';
}

export interface MapStats {
  received: number;
  mapped: number;
  rejected: number;
  /** Rows dropped by the daily pick rule (a meter's other timestamped values of the same day). */
  pickedAway: number;
}

export interface MapResult {
  readings: MappedReading[];
  rejected: RejectedRow[];
  stats: MapStats;
}

export interface MappingIssue {
  path: string;
  message: string;
}
