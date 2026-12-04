import { canonicalSerial, serialTokenSql } from './meter-serial.util';

/** Anything that can run SQL: a DataSource, an EntityManager or a QueryRunner. */
export interface SqlRunner {
  query(sql: string, params?: unknown[]): Promise<any>;
}

const COLLATIONS = new WeakMap<object, Promise<string>>();
const CHUNK = 100;

/** The collation the serial numbers are compared under — the one `master_meters.serial_number` carries — read once per database connection (`scope`). Validated before it is put into SQL. */
export function serialCollation(runner: SqlRunner, scope: object): Promise<string> {
  let cached = COLLATIONS.get(scope);
  if (!cached) {
    cached = runner
      .query("SELECT COLLATION_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'master_meters' AND COLUMN_NAME = 'serial_number'")
      .then((rows: Array<{ name?: string | null }>) => {
        const name = String(rows[0]?.name ?? '');
        if (!/^[a-z0-9_]+$/i.test(name)) throw new Error(`The collation of master_meters.serial_number could not be read (got "${name}").`);
        return name;
      })
      .catch((error: unknown) => {
        COLLATIONS.delete(scope);
        throw error;
      });
    COLLATIONS.set(scope, cached);
  }
  return cached;
}

/**
 * The equivalence token (see serialTokenSql) of each serial number given, computed BY THE DATABASE in a few batched queries. The map is keyed by the serial number's canonical form; a blank
 * serial number has none. Two serial numbers are "the same" for the database exactly when their tokens are equal.
 */
export async function serialTokens(runner: SqlRunner, scope: object, serials: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set(serials.map((serial) => canonicalSerial(serial)).filter((serial): serial is string => serial !== null))];
  const tokens = new Map<string, string>();
  if (wanted.length === 0) return tokens;
  const collation = await serialCollation(runner, scope);
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const chunk = wanted.slice(i, i + CHUNK);
    const rows: Array<{ s: string; k: string | null }> = await runner.query(
      `SELECT t.s AS s, ${serialTokenSql('CONVERT(t.s USING utf8mb4)', collation)} AS k FROM (${chunk.map(() => 'SELECT ? AS s').join(' UNION ALL ')}) t`,
      chunk,
    );
    for (const row of rows) if (row.k) tokens.set(row.s, row.k);
  }
  return tokens;
}
