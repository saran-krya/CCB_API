import { serialCollation, serialTokens } from './meter-serial-db';
import { serialKeySql, serialTokenSql } from './meter-serial.util';

describe('serialTokenSql — the database decides what "the same serial number" means', () => {
  it('hashes the collation sort key of the serial key, over whatever value expression is given', () => {
    expect(serialTokenSql('x.s', 'utf8mb4_0900_ai_ci')).toBe(`SHA2(HEX(WEIGHT_STRING(${serialKeySql('x.s')} COLLATE utf8mb4_0900_ai_ci)), 256)`);
  });
});

describe('serialTokens', () => {
  const runner = () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    return {
      calls,
      query: jest.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (sql.includes('information_schema.COLUMNS')) return [{ name: 'utf8mb4_0900_ai_ci' }];
        // the fake database: the same token for serial numbers equal ignoring case and whitespace
        return (params as string[]).map((s) => ({ s, k: 'tok-' + s.replace(/\s+/g, ' ').trim().toLowerCase() }));
      }),
    };
  };

  it('asks the database once per batch, keyed by the canonical serial number, and skips blank ones', async () => {
    const r = runner();
    const tokens = await serialTokens(r, {}, ['  SN  1 ', 'sn 1', null, '   ', undefined, 'SN-2']);
    expect([...tokens.keys()].sort()).toEqual(['SN 1', 'SN-2', 'sn 1']);
    expect(tokens.get('SN 1')).toBe(tokens.get('sn 1')); // one token for what the database treats as one
    expect(tokens.get('SN-2')).not.toBe(tokens.get('SN 1'));
    expect(r.calls.filter((c) => c.sql.includes('WEIGHT_STRING'))).toHaveLength(1);
  });

  it('batches many serial numbers and reads the collation once per connection', async () => {
    const r = runner();
    const scope = {};
    const many = Array.from({ length: 250 }, (_, i) => 'S-' + i);
    expect((await serialTokens(r, scope, many)).size).toBe(250);
    await serialTokens(r, scope, ['X']);
    expect(r.calls.filter((c) => c.sql.includes('WEIGHT_STRING'))).toHaveLength(4); // 100 + 100 + 50, then one more
    expect(r.calls.filter((c) => c.sql.includes('information_schema.COLUMNS'))).toHaveLength(1);
  });

  it('refuses a collation name that is not a plain identifier', async () => {
    const bad = { query: jest.fn(async () => [{ name: 'x; DROP TABLE y' }]) };
    await expect(serialCollation(bad, {})).rejects.toThrow(/could not be read/);
  });

  it('has nothing to ask when there is no serial number', async () => {
    const r = runner();
    expect((await serialTokens(r, {}, [null, ' '])).size).toBe(0);
    expect(r.query).not.toHaveBeenCalled();
  });
});
