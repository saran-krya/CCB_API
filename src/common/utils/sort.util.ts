import { SORT_ORDER, type SortOrder } from '../constants/sort.constants';

/**
 * How every CCB list turns the client's `sortBy` / `sortOrder` into an ORDER BY. See docs/SEARCH_ARCHITECTURE.md.
 *
 * A list owns an allowlist — a map from the NAME the client may send in `sortBy` to the trusted SQL expression it sorts by (`name` → `c.name`,
 * `communityName` → `comm.name`). The client's text is only ever used as a key to look that expression up; it is never concatenated into SQL,
 * so a sort field that is not in the map cannot reach the query however it is spelled (`name; DROP TABLE x`, `(SELECT SLEEP(5))`, `constructor`).
 * Validation rejects such a value with a 400 before any query is built (the `@SortableBy` decorator); applySort is the second layer that holds
 * even for a caller that skipped validation — an unknown field sorts by the list's default instead.
 */
export type SortColumns = Readonly<Record<string, string>>;

/** The part of TypeORM's SelectQueryBuilder these helpers call. */
interface Sortable {
  orderBy(sort: string, order?: SortOrder): this;
  addOrderBy(sort: string, order?: SortOrder): this;
}

/** What a list sorts by when the client names no sort field, or one the list does not have. */
export interface SortFallback {
  /** A key of the list's SortColumns. */
  key: string;
  /** The direction used when the client sent none. Default DESC (the API-wide default). */
  order?: SortOrder;
}

/**
 * The allowlist for the plain case, where every sortable field is a property of one entity under one alias:
 * `aliasColumns('c', ['name', 'createdAt'])` → `{ name: 'c.name', createdAt: 'c.createdAt' }`.
 */
export function aliasColumns(alias: string, properties: readonly string[]): SortColumns {
  return Object.freeze(Object.fromEntries(properties.map((property) => [property, `${alias}.${property}`])));
}

/** `ASC` or `DESC` (any letter case); anything else — missing, misspelled, an injected clause — is `fallback`. */
export function resolveSortDirection(raw: unknown, fallback: SortOrder = SORT_ORDER.DESC): SortOrder {
  if (typeof raw !== 'string') return fallback;
  const upper = raw.toUpperCase();
  return upper === SORT_ORDER.ASC || upper === SORT_ORDER.DESC ? upper : fallback;
}

/** True only for a field the list really has — its own entries, never anything inherited from Object.prototype (`constructor`, `__proto__`, `toString`). */
export function isSortField(columns: SortColumns, raw: unknown): raw is string {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(columns, raw);
}

/** The SQL expression for the field the client named, or the fallback's when it named none or one the list does not have. */
export function resolveSortColumn(columns: SortColumns, raw: unknown, fallbackKey: string): string {
  const key = isSortField(columns, raw) ? raw : fallbackKey;
  const column = columns[key];
  if (column === undefined) throw new Error(`The sort fallback "${fallbackKey}" is not one of the list's sort columns (${Object.keys(columns).join(', ')})`);
  return column;
}

/**
 * `ORDER BY` for a list: the field the client chose (when the list has it), else the fallback — in the direction chosen, else the fallback's. A
 * `tieBreaker` (a unique column such as `c.id`) is added last so pages never overlap or skip rows when many rows share the sort value.
 */
export function applySort<T extends Sortable>(
  qb: T,
  columns: SortColumns,
  sort: { sortBy?: unknown; sortOrder?: unknown },
  fallback: SortFallback,
  tieBreaker?: string,
): T {
  const column = resolveSortColumn(columns, sort.sortBy, fallback.key);
  const direction = resolveSortDirection(sort.sortOrder, fallback.order ?? SORT_ORDER.DESC);
  qb.orderBy(column, direction);
  if (tieBreaker && tieBreaker !== column) qb.addOrderBy(tieBreaker, SORT_ORDER.ASC);
  return qb;
}
