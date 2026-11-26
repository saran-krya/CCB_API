import { aliasColumns, applySort, isSortField, resolveSortColumn, resolveSortDirection } from './sort.util';

/** A query-builder stand-in that records what ORDER BY it was given. */
interface FakeQb {
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
}

function fakeQb() {
  const calls: Array<{ method: 'orderBy' | 'addOrderBy'; column: string; order?: string }> = [];
  const qb: FakeQb = {
    orderBy: jest.fn((column: string, order?: string) => {
      calls.push({ method: 'orderBy', column, order });
      return qb;
    }),
    addOrderBy: jest.fn((column: string, order?: string) => {
      calls.push({ method: 'addOrderBy', column, order });
      return qb;
    }),
  };
  return { qb, calls };
}

const COLUMNS = aliasColumns('c', ['name', 'createdAt', 'status']);

const INJECTIONS = [
  'name; DROP TABLE communities',
  'name, (SELECT SLEEP(5))',
  '(SELECT password_hash FROM users LIMIT 1)',
  'name DESC, id',
  "name' OR '1'='1",
  'c.passwordHash',
  '`name`',
  'name--',
  'name/**/',
  '',
  ' ',
];

describe('aliasColumns', () => {
  it('builds alias.property for each name', () => {
    expect(COLUMNS).toEqual({ name: 'c.name', createdAt: 'c.createdAt', status: 'c.status' });
  });
});

describe('resolveSortDirection', () => {
  it.each([
    ['ASC', 'ASC'],
    ['DESC', 'DESC'],
    ['asc', 'ASC'],
    ['desc', 'DESC'],
    ['Asc', 'ASC'],
  ])('%s is %s', (raw, expected) => {
    expect(resolveSortDirection(raw)).toBe(expected);
  });

  it.each(['ASC; DROP TABLE x', 'ASCENDING', '', ' ASC', 'up', 1, null, undefined, {}, ['ASC']])('anything else (%p) is the fallback', (raw) => {
    expect(resolveSortDirection(raw)).toBe('DESC');
    expect(resolveSortDirection(raw, 'ASC')).toBe('ASC');
  });
});

describe('isSortField / resolveSortColumn', () => {
  it('accepts exactly the fields of the list', () => {
    expect(isSortField(COLUMNS, 'name')).toBe(true);
    expect(isSortField(COLUMNS, 'passwordHash')).toBe(false);
  });

  it('never reads anything inherited from Object.prototype', () => {
    for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      expect(isSortField(COLUMNS, key)).toBe(false);
      expect(resolveSortColumn(COLUMNS, key, 'createdAt')).toBe('c.createdAt');
    }
  });

  it.each(INJECTIONS)('a sort field of %j can never reach the query: the list default is used', (raw) => {
    expect(resolveSortColumn(COLUMNS, raw, 'createdAt')).toBe('c.createdAt');
  });

  it('non-string values fall back too', () => {
    for (const raw of [undefined, null, 5, {}, ['name']]) expect(resolveSortColumn(COLUMNS, raw, 'status')).toBe('c.status');
  });

  it('a fallback that is not one of the list columns is a programming error, not a silent unsorted query', () => {
    expect(() => resolveSortColumn(COLUMNS, undefined, 'nope')).toThrow(/not one of the list's sort columns/);
  });
});

describe('applySort', () => {
  it('orders by the chosen allowlisted field, in the chosen direction', () => {
    const { qb, calls } = fakeQb();
    applySort(qb, COLUMNS, { sortBy: 'name', sortOrder: 'ASC' }, { key: 'createdAt' });
    expect(calls).toEqual([{ method: 'orderBy', column: 'c.name', order: 'ASC' }]);
  });

  it('uses the fallback field and direction when none is chosen', () => {
    const { qb, calls } = fakeQb();
    applySort(qb, COLUMNS, {}, { key: 'createdAt' });
    applySort(qb, COLUMNS, {}, { key: 'name', order: 'ASC' });
    expect(calls).toEqual([
      { method: 'orderBy', column: 'c.createdAt', order: 'DESC' },
      { method: 'orderBy', column: 'c.name', order: 'ASC' },
    ]);
  });

  it.each(INJECTIONS)('an injected sort field %j sorts by the default instead and never reaches ORDER BY', (raw) => {
    const { qb, calls } = fakeQb();
    applySort(qb, COLUMNS, { sortBy: raw, sortOrder: 'DESC' }, { key: 'createdAt' });
    expect(calls).toEqual([{ method: 'orderBy', column: 'c.createdAt', order: 'DESC' }]);
  });

  it.each(['DESC; DROP TABLE x', 'sideways', '1', 'ASC, name'])('an injected direction %j becomes the default direction', (raw) => {
    const { qb, calls } = fakeQb();
    applySort(qb, COLUMNS, { sortBy: 'name', sortOrder: raw }, { key: 'createdAt' });
    expect(calls).toEqual([{ method: 'orderBy', column: 'c.name', order: 'DESC' }]);
  });

  it('adds the tie-breaker last, unless it is the column already sorted by', () => {
    const { qb, calls } = fakeQb();
    applySort(qb, COLUMNS, { sortBy: 'name', sortOrder: 'DESC' }, { key: 'createdAt' }, 'c.id');
    expect(calls).toEqual([
      { method: 'orderBy', column: 'c.name', order: 'DESC' },
      { method: 'addOrderBy', column: 'c.id', order: 'ASC' },
    ]);

    const second = fakeQb();
    applySort(second.qb, { id: 'c.id' }, { sortBy: 'id' }, { key: 'id' }, 'c.id');
    expect(second.calls).toEqual([{ method: 'orderBy', column: 'c.id', order: 'DESC' }]);
  });

  it('returns the builder for chaining', () => {
    const { qb } = fakeQb();
    expect(applySort(qb, COLUMNS, {}, { key: 'name' })).toBe(qb);
  });
});
