import { inspectBody } from '../adapters/profile-inspect';
import { previewRequest } from '../adapters/profile-request';
import { parsePage, readPaging, readTotalPages } from '../adapters/profile-response';
import { buildApiDefinitionMetadata } from '../api-definition/api-definition.metadata';
import { parseEntityDefinition } from '../api-definition/api-definition.parser';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { getByPath, isValidJsonPath, normalizeJsonPath } from './json-path';
import { PROFILE_LIMITS } from './provider-profile.constants';
import type { PaginationConfig, ProfileEntityDefinition } from './provider-profile.types';
import { validateEntityDefinition } from './provider-profile.validation';

/**
 * The dynamic capabilities of an entity definition, each from the definition's own point of view and with no network: `$` as the root path (a direct array), the page size and ceilings of one entity type, the
 * path of the page count an answer states, and the display name. They are stated in a definition, shaped and checked by the API's parser, executed by the same request/answer primitives a sync uses.
 */

const MM = MappedEntityType.MASTER_METER;
const definition = (over: Partial<ProfileEntityDefinition> = {}): ProfileEntityDefinition => ({
  method: 'GET',
  path: '/master_meters',
  params: { pageSize: { name: 'limit' } },
  pagination: { type: 'page', pageParam: { name: 'page' } },
  response: { recordsPath: '', idPath: 'id', fieldsPath: '' },
  ...over,
});
const withPaging = (pagination: PaginationConfig, over: Partial<ProfileEntityDefinition> = {}) => definition({ pagination, ...over });
const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `m-${index}`, serial_number: `SN-${index}` }));

describe('$ — the root of the answer — as the records path (a direct array)', () => {
  it('is the answer itself, written either way: "" and "$" are one path, "$.a.b" is "a.b"', () => {
    expect(normalizeJsonPath('$')).toBe('');
    expect(normalizeJsonPath('$.data.items')).toBe('data.items');
    expect(normalizeJsonPath('data.items')).toBe('data.items');
    expect(normalizeJsonPath('$.')).toBe('$.');
    expect(getByPath([1, 2], '$')).toEqual([1, 2]);
    expect(getByPath({ a: { b: 7 } }, '$.a.b')).toBe(7);
  });

  it('is a valid records path (where an empty path is allowed) and never a valid id path', () => {
    expect(isValidJsonPath('$', { allowEmpty: true })).toBe(true);
    expect(isValidJsonPath('$')).toBe(false);
    expect(isValidJsonPath('$.records')).toBe(true);
    expect(isValidJsonPath('$.', { allowEmpty: true })).toBe(false);
  });

  it('reads a direct array answer with "$" exactly as with an empty path', () => {
    const body = rows(2);
    const asDollar = parsePage(body, MM, definition({ response: { recordsPath: '$', idPath: 'id', fieldsPath: '' } }), { pageSize: 100 });
    const asEmpty = parsePage(body, MM, definition(), { pageSize: 100 });

    expect(asDollar.records.map((record) => record.externalId)).toEqual(['m-0', 'm-1']);
    expect(asDollar.records).toEqual(asEmpty.records);
  });

  it('is canonicalized by the parser — what is stored is "", whichever spelling was typed — in the other paths too', () => {
    const parsed = parseEntityDefinition('master_meters', {
      method: 'GET',
      path: '/master_meters',
      params: { pageSize: { name: 'limit' } },
      pagination: { type: 'offset', offsetParam: { name: 'offset' } },
      response: { recordsPath: '$', idPath: '$.id', fieldsPath: '$' },
    });

    expect(parsed.problems).toEqual([]);
    expect(parsed.definition?.response).toMatchObject({ recordsPath: '', idPath: 'id', fieldsPath: '' });
  });
});

describe('the page count an answer states (totalPagesPath)', () => {
  const paged = (totalPagesPath?: string, firstPage?: number): PaginationConfig => ({ type: 'page', pageParam: { name: 'page' }, ...(firstPage !== undefined ? { firstPage } : {}), ...(totalPagesPath ? { totalPagesPath } : {}) });

  it('reads a whole number, or text of digits — nothing else is a page count', () => {
    const pagination = paged('meta.total_pages');

    expect(readTotalPages({ meta: { total_pages: 3 } }, pagination)).toBe(3);
    expect(readTotalPages({ meta: { total_pages: ' 4 ' } }, pagination)).toBe(4);
    for (const bad of [{ meta: {} }, { meta: { total_pages: 'many' } }, { meta: { total_pages: 2.5 } }, { meta: { total_pages: -1 } }, { meta: { total_pages: null } }, 'not an object']) {
      expect(readTotalPages(bad, pagination)).toBeUndefined();
    }
    expect(readTotalPages({ meta: { total_pages: 3 } }, paged())).toBeUndefined();
    expect(readTotalPages({ meta: { total_pages: 3 } }, { type: 'cursor', cursorParam: { name: 'c' }, nextCursorPath: 'n' })).toBeUndefined();
  });

  it('ends the list at the last page the answer states, numbering pages from the first page', () => {
    const def = withPaging(paged('meta.total_pages'));
    const body = { meta: { total_pages: 3 } };
    const at = (cursor: string | null, recordCount = 100) => readPaging(body, def, { cursor, pageSize: 100, recordCount });

    expect(at(null)).toEqual({ nextCursor: '2', hasMore: true });
    expect(at('2')).toEqual({ nextCursor: '3', hasMore: true });
    expect(at('3')).toEqual({ nextCursor: null, hasMore: false });
    // numbered from 0: pages 0, 1, 2
    expect(readPaging(body, withPaging(paged('meta.total_pages', 0)), { cursor: '2', pageSize: 100, recordCount: 100 })).toEqual({ nextCursor: null, hasMore: false });
    expect(readPaging(body, withPaging(paged('meta.total_pages', 0)), { cursor: '1', pageSize: 100, recordCount: 100 })).toEqual({ nextCursor: '2', hasMore: true });
  });

  it('is more reliable than a short page: a full last page ends the list, a short page in the middle does not', () => {
    const def = withPaging(paged('meta.total_pages'));

    expect(readPaging({ meta: { total_pages: 2 } }, def, { cursor: '2', pageSize: 100, recordCount: 100 }).hasMore).toBe(false);
    expect(readPaging({ meta: { total_pages: 5 } }, def, { cursor: '1', pageSize: 100, recordCount: 40 }).hasMore).toBe(true);
  });

  it('an EMPTY page always ends the list — a provider that overstates its page count cannot keep a sync asking', () => {
    expect(readPaging({ meta: { total_pages: 99 } }, withPaging(paged('meta.total_pages')), { cursor: '4', pageSize: 100, recordCount: 0 })).toEqual({ nextCursor: null, hasMore: false });
  });

  it('an answer that holds no count falls back to the has-more path, then to a short page — a hole in one answer never extends a list by itself', () => {
    const withMore = withPaging({ type: 'page', pageParam: { name: 'page' }, totalPagesPath: 'meta.total_pages', hasMorePath: 'meta.more' });
    const short = withPaging(paged('meta.total_pages'));

    expect(readPaging({ meta: { more: true } }, withMore, { cursor: null, pageSize: 100, recordCount: 10 }).hasMore).toBe(true);
    expect(readPaging({ meta: { more: false } }, withMore, { cursor: null, pageSize: 100, recordCount: 100 }).hasMore).toBe(false);
    expect(readPaging({}, short, { cursor: null, pageSize: 100, recordCount: 100 }).hasMore).toBe(true);
    expect(readPaging({}, short, { cursor: null, pageSize: 100, recordCount: 99 }).hasMore).toBe(false);
  });

  it('is followed by a whole page read: records at "data", the count at "meta.total_pages"', () => {
    const def = withPaging(paged('meta.total_pages'), { response: { recordsPath: 'data', idPath: 'id', fieldsPath: '' } });

    const page = parsePage({ data: rows(2), meta: { total_pages: 2 } }, MM, def, { cursor: null, pageSize: 2 });

    expect(page).toMatchObject({ hasMore: true, nextCursor: '2' });
    expect(parsePage({ data: rows(1), meta: { total_pages: 2 } }, MM, def, { cursor: '2', pageSize: 2 })).toMatchObject({ hasMore: false, nextCursor: null });
  });

  it('a sync contract validation says whether the answer states the count — and what the end is read from instead', () => {
    const def = withPaging(paged('meta.total_pages'));
    const check = (body: unknown) => inspectBody(body, MM, def, { cursor: null, pageSize: 100 }).checks.find((item) => item.id === 'paging-total');

    expect(check({ data: [], meta: { total_pages: 7 } })).toBeUndefined(); // no list at the records path: nothing is judged
    const found = inspectBody({ meta: { total_pages: 7 } }, MM, { ...def, response: { ...def.response, recordsPath: '' } }, { cursor: null, pageSize: 100 });
    expect(found.checks.find((item) => item.id === 'paging-total')).toBeUndefined();

    const listed = withPaging(paged('meta.total_pages'), { response: { recordsPath: 'data', idPath: 'id', fieldsPath: '' } });
    const ok = inspectBody({ data: rows(1), meta: { total_pages: 7 } }, MM, listed, { cursor: null, pageSize: 100 }).checks.find((item) => item.id === 'paging-total');
    const missing = inspectBody({ data: rows(1) }, MM, listed, { cursor: null, pageSize: 100 }).checks.find((item) => item.id === 'paging-total');

    expect(ok).toMatchObject({ ok: true, severity: 'warning', message: 'The answer states 7 pages in all at "meta.total_pages".' });
    expect(missing).toMatchObject({ ok: false, severity: 'warning' });
    expect(missing?.message).toContain('read from a page shorter than the page size');
  });
});

describe('validation of the page size, the ceilings and the display name', () => {
  const problemsOf = (over: Partial<ProfileEntityDefinition>) => validateEntityDefinition('master_meters', definition(over));

  it('accepts a definition that states them within the engine\'s bounds', () => {
    expect(problemsOf({ displayName: 'Master meters (Company B)', limits: { pageSize: 50, maxPages: 10, maxRecords: 5000 } })).toEqual([]);
    expect(problemsOf({ limits: { pageSize: PROFILE_LIMITS.pageSizeMax, maxPages: PROFILE_LIMITS.maxPagesPerEntity, maxRecords: PROFILE_LIMITS.maxRecordsPerEntity } })).toEqual([]);
  });

  it('refuses a number that is not a whole number from 1 to the engine\'s ceiling — a definition may state a LOWER limit, never a higher one', () => {
    for (const pageSize of [0, -1, 2.5, PROFILE_LIMITS.pageSizeMax + 1, '50' as unknown as number]) expect(problemsOf({ limits: { pageSize } })[0]).toContain('page size is a whole number from 1 to');
    for (const maxPages of [0, PROFILE_LIMITS.maxPagesPerEntity + 1, 1.5]) expect(problemsOf({ limits: { maxPages } })[0]).toContain('most pages is a whole number from 1 to');
    for (const maxRecords of [0, PROFILE_LIMITS.maxRecordsPerEntity + 1, 1.5]) expect(problemsOf({ limits: { maxRecords } })[0]).toContain('most records is a whole number from 1 to');
  });

  it('a page size is sent only together with the parameter that carries it', () => {
    expect(problemsOf({ params: {}, pagination: { type: 'none' }, limits: { pageSize: 50 } })).toEqual([expect.stringContaining('only together with a page-size parameter')]);
  });

  it('refuses an unknown limit and limits that are not an object', () => {
    expect(problemsOf({ limits: { pageSize: 10, speed: 9 } as never })[0]).toContain('unknown limit "speed"');
    expect(problemsOf({ limits: 'lots' as never })[0]).toContain('limits must be an object');
  });

  it('a display name is plain text of 1 to 80 characters', () => {
    for (const displayName of ['', '   ', 'x'.repeat(PROFILE_LIMITS.displayNameMaxLength + 1), 'bad\u0000name', 'two\nlines', 7 as unknown as string]) {
      expect(problemsOf({ displayName })[0]).toContain('display name is plain text of 1 to 80 characters');
    }
  });

  it('a page-number scheme can end if it has a page size, a has-more path, or a page count — and cannot without any of them', () => {
    const noSize = { params: {} };

    expect(problemsOf({ ...noSize, pagination: { type: 'page', pageParam: { name: 'page' } } })[0]).toContain('cannot tell where the list ends');
    expect(problemsOf({ ...noSize, pagination: { type: 'page', pageParam: { name: 'page' }, totalPagesPath: 'meta.total_pages' } })).toEqual([]);
    expect(problemsOf({ ...noSize, pagination: { type: 'page', pageParam: { name: 'page' }, hasMorePath: 'meta.more' } })).toEqual([]);
    expect(problemsOf({ pagination: { type: 'page', pageParam: { name: 'page' }, totalPagesPath: 'not a path' } })[0]).toContain('totalPagesPath is not a valid path');
  });
});

describe('the API parser shapes what a client sends', () => {
  const send = (over: Record<string, unknown>) =>
    parseEntityDefinition('master_meters', {
      method: 'GET',
      path: '/master_meters',
      params: { pageSize: { name: 'limit' } },
      pagination: { type: 'page', pageParam: { name: 'page' } },
      response: { recordsPath: '', idPath: 'id', fieldsPath: '' },
      ...over,
    });

  it('keeps the display name (trimmed) and the limits, and nothing it was not given', () => {
    const parsed = send({ displayName: '  Master meters (Company B) ', limits: { pageSize: 50, maxPages: 10, maxRecords: 5000 } });

    expect(parsed.problems).toEqual([]);
    expect(parsed.definition).toMatchObject({ displayName: 'Master meters (Company B)', limits: { pageSize: 50, maxPages: 10, maxRecords: 5000 } });
    expect(send({}).definition).not.toHaveProperty('limits');
    expect(send({}).definition).not.toHaveProperty('displayName');
  });

  it('treats an empty limit as not stated and keeps the ones that are', () => {
    expect(send({ limits: { pageSize: null, maxPages: '', maxRecords: 100 } }).definition?.limits).toEqual({ maxRecords: 100 });
    expect(send({ limits: {} }).definition).not.toHaveProperty('limits');
  });

  it('refuses a limit outside the engine\'s bounds, an unknown limit and a limit that is not a number — saying which', () => {
    expect(send({ limits: { pageSize: 0 } }).problems[0]).toContain('the page size is a whole number from 1 to 500');
    expect(send({ limits: { maxPages: PROFILE_LIMITS.maxPagesPerEntity + 1 } }).problems[0]).toContain('the most pages');
    expect(send({ limits: { maxRecords: '12' } }).problems[0]).toContain('the most records');
    expect(send({ limits: { turbo: 1 } }).problems[0]).toContain('unknown limit "turbo"');
    expect(send({ limits: 5 }).problems[0]).toContain('the limits must be an object');
    expect(send({ limits: { pageSize: 5 } , params: {}, pagination: { type: 'none' } }).problems[0]).toContain('page-size parameter');
  });

  it('writes the page-count path in the engine\'s own spelling, for page paging only', () => {
    expect(send({ pagination: { type: 'page', pageParam: { name: 'page' }, totalPagesPath: '$.meta.total_pages' } }).definition?.pagination).toMatchObject({ type: 'page', totalPagesPath: 'meta.total_pages' });
    expect(send({ pagination: { type: 'offset', offsetParam: { name: 'offset' }, totalPagesPath: 'meta.total_pages' } }).problems[0]).toContain('takes no "totalPagesPath"');
  });
});

describe('what is shown of an entity definition before it runs', () => {
  it('the generated request names the display name and the limits the definition states — and nothing when it states none', () => {
    const stated = previewRequest(MM, definition({ displayName: 'Master meters (Company B)', limits: { pageSize: 50 } }));
    const plain = previewRequest(MM, definition());

    expect(stated).toMatchObject({ displayName: 'Master meters (Company B)', limits: { pageSize: 50 } });
    expect(plain).not.toHaveProperty('displayName');
    expect(plain).not.toHaveProperty('limits');
  });

  it('the vocabulary sent to the editor carries the engine\'s bounds, so the screen keeps no numbers of its own', () => {
    expect(buildApiDefinitionMetadata().limits).toMatchObject({
      pageSizeMax: PROFILE_LIMITS.pageSizeMax,
      pageSizeDefault: PROFILE_LIMITS.pageSizeDefault,
      maxPagesMax: PROFILE_LIMITS.maxPagesPerEntity,
      maxRecordsMax: PROFILE_LIMITS.maxRecordsPerEntity,
      displayNameMax: PROFILE_LIMITS.displayNameMaxLength,
    });
  });
});
