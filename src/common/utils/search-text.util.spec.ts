import {
  applyMultiWordSearch,
  applySearch,
  cleanSearchInput,
  escapeLikeTerm,
  likeContainsPattern,
  MAX_SEARCH_TERM_LENGTH,
  matchesSearchTerm,
  normalizeSearchTerm,
  splitSearchWords,
} from './search-text.util';

// Isolated tests for the multi-word search fix — the real, confirmed gap this closes: every provider
// used to require the ENTIRE search phrase as one rigid, contiguous LIKE pattern ('%Azizi Pearl%'),
// so a two-word search failed against a record whose text had the words in a different order or with
// something else between them (e.g. "The Pearl by Azizi"). A fake query builder stands in for TypeORM's
// real one — only `andWhere`'s call arguments are under test here, not a real database.
describe('applyMultiWordSearch', () => {
  interface FakeQb {
    andWhere: jest.Mock;
  }

  function fakeQueryBuilder(): { qb: FakeQb; calls: Array<{ where: string; params: Record<string, unknown> }> } {
    const calls: Array<{ where: string; params: Record<string, unknown> }> = [];
    const qb: FakeQb = {
      andWhere: jest.fn((where: string, params: Record<string, unknown> = {}) => {
        calls.push({ where, params });
        return qb;
      }),
    };
    return { qb, calls };
  }

  it('a single-word term adds exactly one andWhere, OR-ed across every given column', () => {
    const { qb, calls } = fakeQueryBuilder();

    applyMultiWordSearch(qb, ['c.name', 'c.code'], 'Pearl');

    expect(calls).toHaveLength(1);
    expect(calls[0].where).toBe('(c.name LIKE :w0 OR c.code LIKE :w0)');
    expect(calls[0].params).toEqual({ w0: '%Pearl%' });
  });

  it('a two-word term adds one AND-ed andWhere PER WORD, not one clause requiring the exact phrase', () => {
    const { qb, calls } = fakeQueryBuilder();

    applyMultiWordSearch(qb, ['c.name'], 'Azizi Pearl');

    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ where: '(c.name LIKE :w0)', params: { w0: '%Azizi%' } });
    expect(calls[1]).toEqual({ where: '(c.name LIKE :w1)', params: { w1: '%Pearl%' } });
    // Two independent andWhere calls is exactly what proves "Azizi" and "Pearl" can each match ANYWHERE
    // in the column, in any order — never one clause demanding the literal contiguous phrase.
  });

  it('collapses repeated whitespace between words instead of treating it as an empty word', () => {
    const { qb, calls } = fakeQueryBuilder();

    applyMultiWordSearch(qb, ['c.name'], '  Azizi   Pearl  ');

    expect(calls).toHaveLength(2);
    expect(calls[0].params).toEqual({ w0: '%Azizi%' });
    expect(calls[1].params).toEqual({ w1: '%Pearl%' });
  });

  it('escapes LIKE wildcard characters in each word independently', () => {
    const { qb, calls } = fakeQueryBuilder();

    applyMultiWordSearch(qb, ['u.email'], 'saran.kumar 50%_off');

    expect(calls[0].params).toEqual({ w0: '%saran.kumar%' });
    expect(calls[1].params).toEqual({ w1: '%50\\%\\_off%' });
  });

  it('uses the given paramPrefix so two calls on the same query never collide', () => {
    const { qb, calls } = fakeQueryBuilder();

    applyMultiWordSearch(qb, ['a.x'], 'one two', 'extra');

    expect(calls[0].where).toContain(':extra0');
    expect(calls[1].where).toContain(':extra1');
  });

  it('returns the same builder instance for chaining', () => {
    const { qb } = fakeQueryBuilder();

    expect(applyMultiWordSearch(qb, ['a.x'], 'term')).toBe(qb);
  });
});

describe('splitSearchWords', () => {
  it('splits on whitespace and drops empty segments', () => {
    expect(splitSearchWords('  Azizi   Pearl  ')).toEqual(['Azizi', 'Pearl']);
  });

  it('returns [] for an empty or whitespace-only string', () => {
    expect(splitSearchWords('')).toEqual([]);
    expect(splitSearchWords('   ')).toEqual([]);
  });
});

describe('likeContainsPattern / escapeLikeTerm (pre-existing, re-confirmed alongside the new behavior)', () => {
  it('wraps the escaped term in %...%', () => {
    expect(likeContainsPattern('Pearl')).toBe('%Pearl%');
  });

  it('escapes %, _ and backslash', () => {
    expect(escapeLikeTerm('50%_off\\')).toBe('50\\%\\_off\\\\');
  });
});

// ── The shared search pipeline: clean (DTO) → normalize → applySearch → bound, escaped LIKE per word ─────────────────────────────────────────

describe('cleanSearchInput', () => {
  it('trims and collapses whitespace runs to one space', () => {
    expect(cleanSearchInput('  Marina   Community \t')).toBe('Marina Community');
  });

  it('turns an empty or blank value into undefined (no search), never an empty string', () => {
    expect(cleanSearchInput('')).toBeUndefined();
    expect(cleanSearchInput('   ')).toBeUndefined();
    expect(cleanSearchInput('\t\n')).toBeUndefined();
  });

  it('leaves a non-string untouched so validation rejects it (a repeated ?search=a&search=b is an array)', () => {
    expect(cleanSearchInput(['a', 'b'])).toEqual(['a', 'b']);
    expect(cleanSearchInput(5)).toBe(5);
    expect(cleanSearchInput(undefined)).toBeUndefined();
  });

  it('keeps case, punctuation and wildcard characters exactly as typed', () => {
    expect(cleanSearchInput(" O'Brien 50%_off ")).toBe("O'Brien 50%_off");
  });
});

describe('normalizeSearchTerm', () => {
  it('trims and single-spaces', () => {
    expect(normalizeSearchTerm('  John   Kumar ')).toBe('John Kumar');
  });

  it('is null for nothing to search: empty, blank, non-string, or over the length cap', () => {
    expect(normalizeSearchTerm('')).toBeNull();
    expect(normalizeSearchTerm('   ')).toBeNull();
    expect(normalizeSearchTerm(undefined)).toBeNull();
    expect(normalizeSearchTerm(42)).toBeNull();
    expect(normalizeSearchTerm('x'.repeat(MAX_SEARCH_TERM_LENGTH + 1))).toBeNull();
  });

  it('accepts a term exactly at the cap', () => {
    expect(normalizeSearchTerm('x'.repeat(MAX_SEARCH_TERM_LENGTH))).toHaveLength(MAX_SEARCH_TERM_LENGTH);
  });
});

describe('applySearch / applyMultiWordSearch — what reaches the query builder', () => {
  function fakeQb() {
    const calls: Array<{ where: string; params: Record<string, unknown> }> = [];
    const qb: { andWhere: jest.Mock } = {
      andWhere: jest.fn((where: string, params: Record<string, unknown> = {}) => {
        calls.push({ where, params });
        return qb;
      }),
    };
    return { qb, calls };
  }

  it('adds nothing for an empty, blank or non-string search', () => {
    for (const raw of [undefined, null, '', '   ', 7]) {
      const { qb, calls } = fakeQb();
      applySearch(qb, ['c.name'], raw);
      expect(calls).toHaveLength(0);
    }
  });

  it.each([
    ['Marina Community', ['%Marina%', '%Community%']],
    ['Azizi Pearl', ['%Azizi%', '%Pearl%']],
    ['Building A', ['%Building%', '%A%']],
    ['John Kumar', ['%John%', '%Kumar%']],
  ])('"%s" needs every word — one AND-ed condition per word', (term, patterns) => {
    const { qb, calls } = fakeQb();
    applySearch(qb, ['c.name', 'c.code'], term);
    expect(calls.map((c) => Object.values(c.params)[0])).toEqual(patterns);
    for (const call of calls) expect(call.where).toMatch(/^\(c\.name LIKE :w\d OR c\.code LIKE :w\d\)$/);
  });

  it('a single identifier or code is one plain contains-match, exactly as before', () => {
    const { qb, calls } = fakeQb();
    applySearch(qb, ['c.code'], 'AZR-001');
    expect(calls).toEqual([{ where: '(c.code LIKE :w0)', params: { w0: '%AZR-001%' } }]);
  });

  it('trims the text and escapes % _ and \\ so they are searched literally', () => {
    const { qb, calls } = fakeQb();
    applySearch(qb, ['u.email'], '  100%_done\\ ');
    expect(calls[0].params).toEqual({ w0: '%100\\%\\_done\\\\%' });
  });

  it('never puts the typed text into the SQL string — only into a bound parameter', () => {
    const { qb, calls } = fakeQb();
    const hostile = "x'; DROP TABLE users; --";
    applySearch(qb, ['c.name'], hostile);
    for (const call of calls) {
      expect(call.where).not.toContain('DROP');
      expect(call.where).not.toContain("'");
    }
    expect(JSON.stringify(calls.map((c) => c.params))).toContain('DROP');
  });

  it('a second search on the same query gets its own parameter names (paramPrefix)', () => {
    const { qb, calls } = fakeQb();
    applySearch(qb, ['c.name'], 'one two');
    applySearch(qb, ['c.city'], 'new york', 'city');
    const names = calls.flatMap((c) => Object.keys(c.params));
    expect(names).toEqual(['w0', 'w1', 'city0', 'city1']);
    expect(new Set(names).size).toBe(names.length);
  });

  it('extraPredicates are OR-ed with the columns of every word (e.g. an EXISTS over a role name)', () => {
    const { qb, calls } = fakeQb();
    applySearch(qb, ['u.email'], 'john admin', { extraPredicates: (param) => [`EXISTS (SELECT 1 FROM roles r WHERE r.name LIKE :${param})`] });
    expect(calls).toHaveLength(2);
    expect(calls[0].where).toBe('(u.email LIKE :w0 OR EXISTS (SELECT 1 FROM roles r WHERE r.name LIKE :w0))');
    expect(calls[1].where).toBe('(u.email LIKE :w1 OR EXISTS (SELECT 1 FROM roles r WHERE r.name LIKE :w1))');
  });

  it('a search with nothing to look in is a programming error', () => {
    const { qb } = fakeQb();
    expect(() => applyMultiWordSearch(qb, [], 'term')).toThrow(/at least one column/);
  });

  it('keeps the old positional paramPrefix argument working', () => {
    const { qb, calls } = fakeQb();
    applyMultiWordSearch(qb, ['a.x'], 'one', 'legacy');
    expect(calls[0].where).toContain(':legacy0');
  });
});

describe('matchesSearchTerm (in-memory lists)', () => {
  it('no term matches everything', () => {
    expect(matchesSearchTerm(undefined, 'x')).toBe(true);
    expect(matchesSearchTerm('  ', 'x')).toBe(true);
  });

  it('every word must be found, in any field and any order, ignoring case', () => {
    expect(matchesSearchTerm('pearl azizi', 'The Pearl by Azizi')).toBe(true);
    expect(matchesSearchTerm('fin role', 'FINANCE', 'Role')).toBe(true);
    expect(matchesSearchTerm('fin nope', 'FINANCE', 'Role')).toBe(false);
  });

  it('ignores null and empty fields', () => {
    expect(matchesSearchTerm('abc', null, undefined, '', 'xabcx')).toBe(true);
    expect(matchesSearchTerm('abc', null, undefined)).toBe(false);
  });

  it('% and _ are plain characters here (no wildcard semantics in memory)', () => {
    expect(matchesSearchTerm('50%', '50% off')).toBe(true);
    expect(matchesSearchTerm('5_', '50 off')).toBe(false);
  });
});
