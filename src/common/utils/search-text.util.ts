/**
 * The one way every CCB list, picker and Global Search turns what a user typed into SQL. See docs/SEARCH_ARCHITECTURE.md.
 *
 *   raw text ──cleanSearchInput──▶ trimmed, single-spaced (the `@SearchTerm()` DTO decorator does this on the way in)
 *            ──normalizeSearchTerm─▶ the term to search, or null when there is nothing to search for
 *            ──applySearch / applyMultiWordSearch─▶ one bound, wildcard-escaped `LIKE` per word, every word required
 *
 * Nothing the user typed is ever concatenated into SQL: every word is a bound parameter, and `%`, `_` and `\` in it are escaped so they
 * are searched literally. The column list is the module's own trusted constant, never client input.
 */

/** The longest search term any caller may submit — long before this, a LIKE scan across many tables
 *  stops being a meaningful query and just wastes DB time. Also protects against a pathological client
 *  sending megabytes of text as `q`. */
export const MAX_SEARCH_TERM_LENGTH = 100;

/**
 * What a query-string search value becomes before it is validated: surrounding space cut off, every run of whitespace inside it collapsed to a
 * single space, and a value with nothing in it (`search=`, `search=%20%20`) turned into `undefined` — "no search", not an empty one. A
 * non-string (a repeated `?search=a&search=b` arrives as an array) is returned untouched so validation rejects it.
 */
export function cleanSearchInput(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const cleaned = value.trim().replace(/\s+/g, ' ');
  return cleaned.length > 0 ? cleaned : undefined;
}

/** Validated, trimmed search term ready to embed in a LIKE pattern, or null when the input has nothing
 *  searchable in it (empty, whitespace-only, or over the length cap). Centralizing this means every
 *  search provider validates identically instead of each reimplementing the same checks slightly
 *  differently. Inner runs of whitespace are collapsed to one space. */
export function normalizeSearchTerm(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed.length === 0 || trimmed.length > MAX_SEARCH_TERM_LENGTH) return null;
  return trimmed;
}

/** Escapes the three characters that are significant inside a SQL LIKE pattern (`%`, `_`, and the
 *  backslash escape character itself — MySQL's default LIKE escape character, no explicit ESCAPE
 *  clause needed) so a user's literal search text can never be (mis)read as LIKE wildcards: typing a
 *  literal "%" or "_" searches for that literal character, not "match anything" / "match any one
 *  character". TypeORM's parameter binding already prevents SQL injection on its own (the term is
 *  always a bound parameter, never concatenated into the query string) — this is purely about LIKE
 *  wildcard semantics, a separate, narrower concern from injection. */
export function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** The ready-to-bind `%term%` pattern for a `LIKE :s` clause — every provider builds its pattern this
 *  one way so the escaping above is never accidentally skipped at a call site. */
export function likeContainsPattern(term: string): string {
  return `%${escapeLikeTerm(term)}%`;
}

/** `term` split into its individual words — empty/whitespace-only input yields []. Shared so every
 *  provider's multi-word matching splits identically. */
export function splitSearchWords(term: string): string[] {
  return term.split(/\s+/).map((word) => word.trim()).filter(Boolean);
}

/** Minimal shape every TypeORM SelectQueryBuilder satisfies — avoids this file depending on 'typeorm'
 *  just for a type annotation on a function every provider (which already imports typeorm itself) calls
 *  with its own real query builder. */
interface AndWhereable {
  andWhere(where: string, parameters?: Record<string, unknown>): this;
}

export interface MultiWordSearchOptions {
  /** Name prefix of the bound parameters (`${prefix}0`, `${prefix}1`, …). Give a second search on the same query its own prefix so the two never collide. Default `w`. */
  paramPrefix?: string;
  /**
   * More SQL predicates OR-ed with the column matches of EVERY word — for a match a plain column cannot express, such as "a role of the user has this
   * name" (an `EXISTS` subquery). Called once per word with the name of that word's bound parameter (`:${param}` holds the `%word%` pattern).
   * Trusted code only; never built from client input.
   */
  extraPredicates?: (param: string) => readonly string[];
}

/**
 * Requires EVERY word of `term` to appear, independently, in at least one of `columns` — so a two-word
 * search like "Azizi Pearl" matches a record named "The Pearl by Azizi" or "Azizi Gardens Pearl Tower"
 * just as well as one literally containing that exact two-word phrase, instead of only ever matching the
 * words contiguous and in that order. A single-word term behaves exactly like the plain `LIKE :p`
 * pattern every provider used before this existed — this is a strict generalization, not a behavior
 * change for the common case.
 *
 * Each word gets its own uniquely-named bound parameter (`${paramPrefix}0`, `${paramPrefix}1`, ...) so
 * two calls building the same query never collide, and every value is still bound, never concatenated
 * into the SQL string — the same injection-safety `likeContainsPattern` callers already relied on.
 *
 * `columns` are SQL expressions (`c.name`, `CONCAT_WS(' ', u.first_name, u.last_name)`) and must be the caller's own constants.
 *
 * Mutates and returns `qb` for chaining, same calling convention as TypeORM's own `.andWhere`.
 */
export function applyMultiWordSearch<T extends AndWhereable>(qb: T, columns: readonly string[], term: string, options: string | MultiWordSearchOptions = 'w'): T {
  const { paramPrefix = 'w', extraPredicates } = typeof options === 'string' ? { paramPrefix: options } : options;
  const words = splitSearchWords(term);
  words.forEach((word, index) => {
    const paramName = `${paramPrefix}${index}`;
    const predicates = [...columns.map((column) => `${column} LIKE :${paramName}`), ...(extraPredicates?.(paramName) ?? [])];
    if (predicates.length === 0) throw new Error('applyMultiWordSearch needs at least one column or extra predicate to search in');
    qb.andWhere(`(${predicates.join(' OR ')})`, { [paramName]: likeContainsPattern(word) });
  });
  return qb;
}

/**
 * The call a list service makes with what the client sent as `search` (or a text filter such as `city`): normalizes it (see normalizeSearchTerm) and,
 * when there is something to search for, requires every word in at least one of `columns`. Nothing is added to the query for an empty, blank or
 * non-string value. Same options and guarantees as applyMultiWordSearch.
 */
export function applySearch<T extends AndWhereable>(qb: T, columns: readonly string[], rawTerm: unknown, options?: string | MultiWordSearchOptions): T {
  const term = normalizeSearchTerm(rawTerm);
  return term === null ? qb : applyMultiWordSearch(qb, columns, term, options);
}

/**
 * The same matching as applySearch for rows already in memory (the few lists that are assembled in code rather than read with a query — a user's own
 * permissions): every word of `rawTerm` must appear, in any order, in at least one of `fields`, ignoring case. No term (empty, blank, too long) matches
 * everything. No wildcard semantics here, so nothing needs escaping.
 */
export function matchesSearchTerm(rawTerm: unknown, ...fields: ReadonlyArray<string | null | undefined>): boolean {
  const term = normalizeSearchTerm(rawTerm);
  if (term === null) return true;
  const haystacks = fields.filter((field): field is string => typeof field === 'string' && field.length > 0).map((field) => field.toLowerCase());
  return splitSearchWords(term.toLowerCase()).every((word) => haystacks.some((haystack) => haystack.includes(word)));
}
