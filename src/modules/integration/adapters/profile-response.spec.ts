import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ccbContractEntity } from '../provider-profile/built-in-profiles';
import { ProfileEntityDefinition } from '../provider-profile/provider-profile.types';
import { parsePage, parseSingleRecord, readPaging, readRecord, readRecordList, readTime, shapeMessage } from './profile-response';

const ccb = ccbContractEntity();
const custom = (patch: Partial<ProfileEntityDefinition> = {}): ProfileEntityDefinition => ({ ...ccbContractEntity(), ...patch });

const UNIT = MappedEntityType.UNIT;

describe('shapeMessage — what an answer without the list of records is told as', () => {
  it('keeps the original sentence for the original contract', () => {
    expect(shapeMessage(ccb)).toBe('Unexpected response shape — expected { records: [...], nextCursor, hasMore }.');
  });

  it('names where the profile says the list is, for any other', () => {
    expect(shapeMessage(custom({ response: { ...ccb.response, recordsPath: 'data.items' } }))).toBe('Unexpected response shape — expected the list of records at "data.items".');
    expect(shapeMessage(custom({ response: { ...ccb.response, recordsPath: '' } }))).toBe('Unexpected response shape — expected the list of records as the whole answer.');
    // a profile that keeps the original selectors but pages differently is no longer "the original contract"
    expect(shapeMessage(custom({ pagination: { type: 'none' } }))).toBe('Unexpected response shape — expected the list of records at "records".');
  });
});

describe('readRecordList', () => {
  it('finds the list where the profile says, at any depth, or as the whole answer', () => {
    expect(readRecordList({ records: [1, 2] }, ccb)).toEqual({ ok: true, value: [1, 2] });
    expect(readRecordList({ data: { items: [1] } }, custom({ response: { ...ccb.response, recordsPath: 'data.items' } }))).toEqual({ ok: true, value: [1] });
    expect(readRecordList([1, 2, 3], custom({ response: { ...ccb.response, recordsPath: '' } }))).toEqual({ ok: true, value: [1, 2, 3] });
  });

  it('refuses everything that is not a list there', () => {
    for (const body of ['text', 42, null, undefined, {}, { records: {} }, { records: 'x' }, { records: null }, { data: { records: [] } }, []]) {
      expect(readRecordList(body, ccb).ok).toBe(false);
    }
    expect(readRecordList({ records: [] }, custom({ response: { ...ccb.response, recordsPath: '' } })).ok).toBe(false);
    expect(readRecordList({ records: [] }, ccb)).toEqual({ ok: true, value: [] });
  });
});

describe('readTime', () => {
  it('reads an ISO 8601 text, and nothing else, by default', () => {
    expect(readTime('2024-03-01T00:00:00.000Z')).toEqual(new Date('2024-03-01T00:00:00.000Z'));
    expect(readTime('2024-03-01T00:00:00.000Z', 'iso')).toEqual(new Date('2024-03-01T00:00:00.000Z'));
    for (const value of ['not-a-date', 1795941000, null, undefined, {}, true]) expect(readTime(value)).toBeUndefined();
  });

  it('reads Unix seconds and milliseconds, as a number or as the digits of one', () => {
    expect(readTime(1795941000, 'epoch_seconds')).toEqual(new Date(1795941000 * 1000));
    expect(readTime('1795941000', 'epoch_seconds')).toEqual(new Date(1795941000 * 1000));
    expect(readTime(1795941000123, 'epoch_ms')).toEqual(new Date(1795941000123));
    expect(readTime('1795941000123', 'epoch_ms')).toEqual(new Date(1795941000123));
    expect(readTime(1795941000.5, 'epoch_seconds')).toEqual(new Date(1795941000500));
  });

  it('gives nothing for what is not a time in that format', () => {
    for (const value of ['2024-03-01', 'abc', '', null, undefined, NaN, Infinity, 1e30, {}, [], '1e5', '-5']) {
      expect(readTime(value, 'epoch_seconds')).toBeUndefined();
      expect(readTime(value, 'epoch_ms')).toBeUndefined();
    }
  });
});

describe('readRecord — one record, by the profile’s selectors', () => {
  it('reads the original contract: numeric id → text, a parseable updatedAt → a date, a parentId → text', () => {
    const entry = { id: 42, updatedAt: '2024-03-01T00:00:00.000Z', parentId: 7, fields: { name: 'Acme' } };
    expect(readRecord(entry, UNIT, 0, ccb.response)).toEqual({
      ok: true,
      // the record as the source sent it is kept WHOLE (its own id, updatedAt and parentId beside the fields): it becomes the mapping's source_record
      value: { externalId: '42', externalUpdatedAt: new Date('2024-03-01T00:00:00.000Z'), fields: { name: 'Acme' }, sourceRecord: entry, parentExternalId: '7' },
    });
  });

  it('reads the numeric-id contract of the third-party API: the id is the external identity (as text), the business code stays a field, parentId names the parent, and the record is kept whole as sent', () => {
    // a master meter as the provider sends it: `id` is ITS primary key, `masterMeterCode` is the business identifier (a field, never the identity), `parentId` is the parent's primary key at the provider
    const master = { id: 1, updatedAt: '2026-11-30T10:35:04.702942Z', parentId: 10, fields: { masterMeterCode: 'MM-RIV-001', serialNumber: 'MASTER-RIV-2026-001', dtuId: 'DTU-RIV-001', status: 'ACTIVE' } };
    for (const selectors of [ccb.response, { ...ccb.response, idFormat: 'numeric' as const }]) {
      const read = readRecord(master, MappedEntityType.MASTER_METER, 0, selectors);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.value.externalId).toBe('1');
      expect(read.value.parentExternalId).toBe('10');
      expect(read.value.fields.masterMeterCode).toBe('MM-RIV-001');
      expect(read.value.externalUpdatedAt).toEqual(new Date('2026-11-30T10:35:04.702942Z'));
      // nothing the source sent is lost: its numeric id, the timestamp to the microsecond (a Date holds milliseconds) and its parent's id are in the kept record, beside the original fields
      expect(read.value.sourceRecord).toEqual(master);
      expect(read.value.sourceRecord?.id).toBe(1);
      expect(read.value.sourceRecord?.updatedAt).toBe('2026-11-30T10:35:04.702942Z');
      expect(read.value.sourceRecord?.parentId).toBe(10);
      expect(read.value.sourceRecord?.fields).toEqual(master.fields);
    }
  });

  it('keeps the whole record, camelCase twins aside, when the fields are nested and the provider names them in snake_case', () => {
    const entry = { id: 5, updatedAt: '2026-11-30T10:35:04.702942Z', parentId: 2, fields: { sub_meter_code: 'SM-RIV-001', serial_number: 'S-1' } };
    const read = readRecord(entry, MappedEntityType.SUB_METER, 0, { ...ccb.response, keyStyle: 'snake_to_camel' as const });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    // the twins are CCB's, added to `fields` for the mapping; the kept record is the entry exactly as sent
    expect(read.value.fields).toEqual({ sub_meter_code: 'SM-RIV-001', serial_number: 'S-1', subMeterCode: 'SM-RIV-001', serialNumber: 'S-1' });
    expect(read.value.sourceRecord).toEqual(entry);
    expect(read.value.sourceRecord?.fields).toEqual({ sub_meter_code: 'SM-RIV-001', serial_number: 'S-1' });
  });

  it('leaves the change time and the parent out when the record has none, and treats a parent of 0 as present', () => {
    const bare = readRecord({ id: 'a', fields: {} }, UNIT, 0, ccb.response);
    expect(bare).toEqual({ ok: true, value: { externalId: 'a', externalUpdatedAt: undefined, fields: {}, sourceRecord: { id: 'a', fields: {} }, parentExternalId: undefined } });
    const zero = readRecord({ id: 'a', parentId: 0, fields: {} }, UNIT, 0, ccb.response);
    expect(zero.ok && zero.value.parentExternalId).toBe('0');
    const none = readRecord({ id: 'a', parentId: null, fields: {} }, UNIT, 0, ccb.response);
    expect(none.ok && none.value.parentExternalId).toBeUndefined();
  });

  it('reads nested paths: the id, the change time, the parent and the fields can each be anywhere in the record', () => {
    const selectors = { recordsPath: 'rows', idPath: 'meta.uuid', updatedAtPath: 'meta.modified', updatedAtFormat: 'epoch_seconds' as const, parentIdPath: 'links.parent.id', fieldsPath: 'attributes' };
    const entry = { meta: { uuid: 'u-1', modified: 1795941000 }, links: { parent: { id: 99 } }, attributes: { name: 'Nested' } };
    expect(readRecord(entry, UNIT, 0, selectors)).toEqual({
      ok: true,
      value: { externalId: 'u-1', externalUpdatedAt: new Date(1795941000 * 1000), fields: { name: 'Nested' }, sourceRecord: entry, parentExternalId: '99' },
    });
  });

  it('can take the record itself as its fields', () => {
    const selectors = { recordsPath: '', idPath: 'id', fieldsPath: '' };
    const entry = { id: 'x', name: 'Flat', code: 'F-1' };
    const result = readRecord(entry, UNIT, 0, selectors);
    expect(result.ok && result.value.fields).toBe(entry);
    expect(result.ok && result.value.externalId).toBe('x');
  });

  it('refuses a record that is not an object, naming where it was', () => {
    for (const entry of ['text', 7, null, undefined, true]) {
      expect(readRecord(entry, UNIT, 3, ccb.response)).toEqual({ ok: false, problem: 'not_object', message: 'units record at index 3 is not an object.' });
    }
  });

  it('refuses a record with no text or number id, naming the path it looked at', () => {
    for (const entry of [{ fields: {} }, { id: null, fields: {} }, { id: {}, fields: {} }, { id: true, fields: {} }, { id: ['a'], fields: {} }]) {
      expect(readRecord(entry, UNIT, 0, ccb.response)).toEqual({ ok: false, problem: 'no_id', message: 'units record at index 0 is missing a string/number "id".' });
    }
    expect(readRecord({ uuid: 'x', fields: {} }, UNIT, 2, { ...ccb.response, idPath: 'meta.uuid' })).toEqual({
      ok: false,
      problem: 'no_id',
      message: 'units record at index 2 is missing a string/number "meta.uuid".',
    });
  });

  it('refuses a record with no fields object, naming its id and the path it looked at', () => {
    for (const entry of [{ id: 'ext-1' }, { id: 'ext-1', fields: null }, { id: 'ext-1', fields: 'text' }, { id: 'ext-1', fields: 5 }]) {
      expect(readRecord(entry, UNIT, 0, ccb.response)).toEqual({ ok: false, problem: 'no_fields', message: 'units record at index 0 ("ext-1") is missing a "fields" object.' });
    }
  });

  it('accepts a list as the fields, as the original adapter did — a provider that serializes an EMPTY set of fields as [] (PHP json_encode) must keep working', () => {
    const empty = readRecord({ id: 'ext-1', fields: [] }, UNIT, 0, ccb.response);
    expect(empty).toEqual({ ok: true, value: { externalId: 'ext-1', externalUpdatedAt: undefined, fields: [], sourceRecord: { id: 'ext-1', fields: [] }, parentExternalId: undefined } });
  });

  it('accepts a numeric id of 0 and an empty-text id as what they are (the original behaviour)', () => {
    const zero = readRecord({ id: 0, fields: {} }, UNIT, 0, ccb.response);
    expect(zero.ok && zero.value.externalId).toBe('0');
    const empty = readRecord({ id: '', fields: {} }, UNIT, 0, ccb.response);
    expect(empty.ok && empty.value.externalId).toBe('');
  });
});

describe('readPaging — where the next page is', () => {
  const page = (cursor: string | null = null, pageSize: number | undefined = 3) => ({ cursor, pageSize, recordCount: 0 });

  describe('cursor (the original contract)', () => {
    it('takes the cursor as text and hasMore as the provider says it', () => {
      expect(readPaging({ nextCursor: 'tok', hasMore: true }, ccb, page())).toEqual({ nextCursor: 'tok', hasMore: true });
      expect(readPaging({ nextCursor: null, hasMore: false }, ccb, page())).toEqual({ nextCursor: null, hasMore: false });
      expect(readPaging({}, ccb, page())).toEqual({ nextCursor: null, hasMore: false });
    });

    it('keeps the original reading: a cursor that is not text is none, and hasMore is whatever is truthy', () => {
      expect(readPaging({ nextCursor: 123, hasMore: 'yes' }, ccb, page())).toEqual({ nextCursor: null, hasMore: true });
      expect(readPaging({ nextCursor: 'x', hasMore: 0 }, ccb, page())).toEqual({ nextCursor: 'x', hasMore: false });
    });

    it('hands back a provider that says there is more but names no cursor as exactly that (a synchronization must not follow it forever)', () => {
      expect(readPaging({ nextCursor: null, hasMore: true }, ccb, page('tok'))).toEqual({ nextCursor: null, hasMore: true });
      expect(readPaging({ hasMore: true }, ccb, page(null))).toEqual({ nextCursor: null, hasMore: true });
    });

    it('with no hasMore path, there is a next page while a cursor is named', () => {
      const noFlag = custom({ pagination: { type: 'cursor', cursorParam: { name: 'after' }, nextCursorPath: 'meta.next' } });
      expect(readPaging({ meta: { next: 'tok' } }, noFlag, page())).toEqual({ nextCursor: 'tok', hasMore: true });
      expect(readPaging({ meta: { next: null } }, noFlag, page())).toEqual({ nextCursor: null, hasMore: false });
      expect(readPaging({ meta: { next: '' } }, noFlag, page())).toEqual({ nextCursor: '', hasMore: false });
      expect(readPaging({}, noFlag, page())).toEqual({ nextCursor: null, hasMore: false });
    });

    it('reads both from wherever the profile says', () => {
      const nested = custom({ pagination: { type: 'cursor', cursorParam: { name: 'after' }, nextCursorPath: 'page.after', hasMorePath: 'page.more' } });
      expect(readPaging({ page: { after: 'tok', more: true } }, nested, page())).toEqual({ nextCursor: 'tok', hasMore: true });
    });
  });

  describe('page number', () => {
    const byPage = (patch: Record<string, unknown> = {}) => custom({ pagination: { type: 'page', pageParam: { name: 'page' }, ...patch } as ProfileEntityDefinition['pagination'] });

    it('goes on to the next page while the provider says there is one', () => {
      const withFlag = byPage({ hasMorePath: 'has_next' });
      expect(readPaging({ has_next: true }, withFlag, { cursor: null, pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: '2', hasMore: true });
      expect(readPaging({ has_next: true }, withFlag, { cursor: '2', pageSize: 3, recordCount: 2 })).toEqual({ nextCursor: '3', hasMore: true });
      expect(readPaging({ has_next: false }, withFlag, { cursor: '3', pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: null, hasMore: false });
      expect(readPaging({}, withFlag, { cursor: null, pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: null, hasMore: false });
    });

    it('with no flag, a page as long as the size asked for means there may be another; a shorter one is the last', () => {
      const bare = byPage();
      expect(readPaging({}, bare, { cursor: null, pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: '2', hasMore: true });
      expect(readPaging({}, bare, { cursor: '2', pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: '3', hasMore: true });
      expect(readPaging({}, bare, { cursor: '3', pageSize: 3, recordCount: 2 })).toEqual({ nextCursor: null, hasMore: false });
    });

    it('an empty page ends the list — even when the provider says there is more', () => {
      expect(readPaging({ has_next: true }, byPage({ hasMorePath: 'has_next' }), { cursor: '9', pageSize: 3, recordCount: 0 })).toEqual({ nextCursor: null, hasMore: false });
      expect(readPaging({}, byPage(), { cursor: '9', pageSize: 3, recordCount: 0 })).toEqual({ nextCursor: null, hasMore: false });
    });

    it('counts from the first page the profile names', () => {
      const zeroBased = byPage({ firstPage: 0, hasMorePath: 'more' });
      expect(readPaging({ more: true }, zeroBased, { cursor: null, pageSize: 2, recordCount: 2 })).toEqual({ nextCursor: '1', hasMore: true });
      expect(readPaging({ more: true }, zeroBased, { cursor: '1', pageSize: 2, recordCount: 2 })).toEqual({ nextCursor: '2', hasMore: true });
    });

    it('without a page size to compare with and without a flag, there is no way to tell: the list ends', () => {
      expect(readPaging({}, byPage(), { cursor: null, pageSize: undefined, recordCount: 50 })).toEqual({ nextCursor: null, hasMore: false });
    });
  });

  describe('offset', () => {
    const byOffset = (patch: Record<string, unknown> = {}) => custom({ pagination: { type: 'offset', offsetParam: { name: 'offset' }, ...patch } as ProfileEntityDefinition['pagination'] });

    it('goes on from the offset after the records it just read', () => {
      expect(readPaging({}, byOffset(), { cursor: null, pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: '3', hasMore: true });
      expect(readPaging({}, byOffset(), { cursor: '3', pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: '6', hasMore: true });
      expect(readPaging({}, byOffset(), { cursor: '6', pageSize: 3, recordCount: 1 })).toEqual({ nextCursor: null, hasMore: false });
    });

    it('moves by the records a page really held, not by the size it asked for', () => {
      expect(readPaging({ more: true }, byOffset({ hasMorePath: 'more' }), { cursor: '10', pageSize: 100, recordCount: 40 })).toEqual({ nextCursor: '50', hasMore: true });
    });

    it('ends on an empty page, and on a flag that says so', () => {
      expect(readPaging({ more: true }, byOffset({ hasMorePath: 'more' }), { cursor: '9', pageSize: 3, recordCount: 0 })).toEqual({ nextCursor: null, hasMore: false });
      expect(readPaging({ more: false }, byOffset({ hasMorePath: 'more' }), { cursor: '3', pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: null, hasMore: false });
    });
  });

  it('an unpaged provider has one page', () => {
    expect(readPaging({ records: [1, 2, 3] }, custom({ pagination: { type: 'none' } }), { cursor: null, pageSize: 3, recordCount: 3 })).toEqual({ nextCursor: null, hasMore: false });
  });
});

describe('parsePage — one page, or the first thing wrong with it', () => {
  it('reads the original contract exactly as it always has', () => {
    const body = {
      records: [
        { id: 'a', updatedAt: '2024-03-01T00:00:00.000Z', parentId: 'p', fields: { n: 1 } },
        { id: 'b', fields: { n: 2 } },
      ],
      nextCursor: 'tok',
      hasMore: true,
    };
    expect(parsePage(body, UNIT, ccb, { cursor: null, pageSize: 10 })).toEqual({
      records: [
        { externalId: 'a', externalUpdatedAt: new Date('2024-03-01T00:00:00.000Z'), fields: { n: 1 }, sourceRecord: body.records[0], parentExternalId: 'p' },
        { externalId: 'b', externalUpdatedAt: undefined, fields: { n: 2 }, sourceRecord: body.records[1], parentExternalId: undefined },
      ],
      nextCursor: 'tok',
      hasMore: true,
    });
  });

  it('reads an unusual provider end to end: nested list, nested ids, epoch change times, paging by number', () => {
    const definition = custom({
      params: { pageSize: { name: 'per_page' } },
      pagination: { type: 'page', pageParam: { name: 'page' }, hasMorePath: 'meta.has_next' },
      response: { recordsPath: 'data.items', idPath: 'key', updatedAtPath: 'changed', updatedAtFormat: 'epoch_ms', parentIdPath: 'owner.ref', fieldsPath: '' },
    });
    const body = { data: { items: [{ key: 7, changed: 1795941000123, owner: { ref: 'o-1' }, name: 'Seven' }] }, meta: { has_next: true } };

    const page = parsePage(body, UNIT, definition, { cursor: '2', pageSize: 10 });

    expect(page.records).toEqual([{ externalId: '7', externalUpdatedAt: new Date(1795941000123), fields: body.data.items[0], parentExternalId: 'o-1' }]);
    expect(page.nextCursor).toBe('3');
    expect(page.hasMore).toBe(true);
  });

  it('the short page of a provider that has a page size ends the list', () => {
    const definition = custom({ params: { pageSize: { name: 'limit' } }, pagination: { type: 'offset', offsetParam: { name: 'offset' } }, response: { recordsPath: 'results', idPath: 'id', fieldsPath: '' } });
    const full = parsePage({ results: [{ id: 1 }, { id: 2 }, { id: 3 }] }, UNIT, definition, { cursor: null, pageSize: 3 });
    expect(full).toMatchObject({ nextCursor: '3', hasMore: true });
    const short = parsePage({ results: [{ id: 7 }] }, UNIT, definition, { cursor: '6', pageSize: 3 });
    expect(short).toMatchObject({ nextCursor: null, hasMore: false });
  });

  it('a profile that sends no page size cannot call a page short', () => {
    const definition = custom({ params: {}, pagination: { type: 'page', pageParam: { name: 'p' } }, response: { recordsPath: '', idPath: 'id', fieldsPath: '' } });
    expect(parsePage([{ id: 1 }, { id: 2 }], UNIT, definition, { cursor: null, pageSize: 2 })).toMatchObject({ nextCursor: null, hasMore: false });
  });

  it('throws the first problem — the list, then each record in order', () => {
    expect(() => parsePage({ nope: [] }, UNIT, ccb, { pageSize: 10 })).toThrow(/Unexpected response shape/);
    expect(() => parsePage({ records: ['x'] }, UNIT, ccb, { pageSize: 10 })).toThrow('units record at index 0 is not an object.');
    expect(() => parsePage({ records: [{ id: 'ok', fields: {} }, { fields: {} }, 'x'] }, UNIT, ccb, { pageSize: 10 })).toThrow('units record at index 1 is missing a string/number "id".');
    expect(() => parsePage({ records: [{ id: 'ok', fields: {} }, { id: 'b' }] }, UNIT, ccb, { pageSize: 10 })).toThrow('units record at index 1 ("b") is missing a "fields" object.');
  });

  it('reads an empty page', () => {
    expect(parsePage({ records: [], nextCursor: null, hasMore: false }, UNIT, ccb, { pageSize: 10 })).toEqual({ records: [], nextCursor: null, hasMore: false });
  });
});

describe('parseSingleRecord — what a webhook delivers', () => {
  it('reads the payload as one record, with the same selectors', () => {
    const payload = { id: 99, updatedAt: '2024-05-01T00:00:00.000Z', parentId: 'prop-1', fields: { unitNumber: 'U-1' } };
    expect(parseSingleRecord(UNIT, payload, ccb)).toEqual({
      externalId: '99',
      externalUpdatedAt: new Date('2024-05-01T00:00:00.000Z'),
      fields: { unitNumber: 'U-1' },
      sourceRecord: payload,
      parentExternalId: 'prop-1',
    });
    const definition = custom({ response: { recordsPath: 'rows', idPath: 'ref', fieldsPath: 'data' } });
    expect(parseSingleRecord(UNIT, { ref: 'r-1', data: { a: 1 } }, definition)).toMatchObject({ externalId: 'r-1', fields: { a: 1 } });
  });

  it('throws what a record that cannot be read throws', () => {
    expect(() => parseSingleRecord(UNIT, null, ccb)).toThrow('units record at index 0 is not an object.');
    expect(() => parseSingleRecord(UNIT, { fields: {} }, ccb)).toThrow(/missing a string\/number "id"/);
    expect(() => parseSingleRecord(UNIT, { id: 'x' }, ccb)).toThrow(/missing a "fields" object/);
  });
});

describe('numeric identity (idFormat "numeric") — a record is identified by a whole-number id, never by whatever text the provider sends', () => {
  const numeric = { ...ccb.response, idFormat: 'numeric' as const };

  it('accepts a whole-number id and parent — a JSON number or text made of digits — and keeps them as text', () => {
    expect(readRecord({ id: 7, parentId: 3, fields: {} }, UNIT, 0, numeric)).toMatchObject({ ok: true, value: { externalId: '7', parentExternalId: '3' } });
    expect(readRecord({ id: '0042', parentId: '9', fields: {} }, UNIT, 0, numeric)).toMatchObject({ ok: true, value: { externalId: '0042', parentExternalId: '9' } });
  });

  it.each(['RIV-T01', '7.5', 1.5, -1, '', ' 7', '1e3', '12345678901234567890'])('refuses the id %p as a problem of that record, naming the path', (id) => {
    const refused = readRecord({ id, parentId: 3, fields: {} }, UNIT, 2, numeric);
    expect(refused).toMatchObject({ ok: false, problem: 'bad_id' });
    expect((refused as { message: string }).message).toContain('units record at index 2 has the id');
    expect((refused as { message: string }).message).toContain('which is not a whole number');
  });

  it('refuses a parent reference that is not a whole number, but not a missing or a null one (a community has none)', () => {
    const refused = readRecord({ id: 1, parentId: 'RIV-T01', fields: {} }, UNIT, 0, numeric);
    expect(refused).toMatchObject({ ok: false, problem: 'bad_parent' });
    expect((refused as { message: string }).message).toMatch(/names its parent as "RIV-T01" at "parentId"/);
    expect(readRecord({ id: 1, parentId: null, fields: {} }, UNIT, 0, numeric)).toMatchObject({ ok: true, value: { externalId: '1' } });
    expect(readRecord({ id: 1, fields: {} }, UNIT, 0, numeric)).toMatchObject({ ok: true });
  });

  it('applies to a connection that states the format and to no other: a text id is as good as ever without it', () => {
    expect(readRecord({ id: 'RIV-T01', parentId: 'RIV', fields: {} }, UNIT, 0, ccb.response)).toMatchObject({ ok: true, value: { externalId: 'RIV-T01', parentExternalId: 'RIV' } });
  });

  it('reports a refused record instead of aborting the page when the connection collects record errors', () => {
    const definition = custom({ recordErrors: 'collect', response: { recordsPath: '', idPath: 'id', fieldsPath: '', idFormat: 'numeric' }, pagination: { type: 'none' } });
    const page = parsePage([{ id: 'COM-01', name: 'a' }, { id: 2, name: 'b' }], UNIT, definition, { pageSize: 10 });
    expect(page.records.map((record) => record.externalId)).toEqual(['2']);
    expect(page.invalid).toHaveLength(1);
    expect(page.invalid?.[0]).toMatchObject({ externalId: 'COM-01' });
    expect(page.invalid?.[0].message).toMatch(/not a whole number/);
  });
});

describe('what a sub meter row says about where it stands', () => {
  const selectors = { recordsPath: '', idPath: 'id', parentIdPath: 'master_meter_id', fieldsPath: '' };

  it('is not read: a sub meter\'s parent is its master meter and nothing else — the unit and property columns are only fields', () => {
    const read = readRecord({ id: 1, master_meter_id: 5, unit_id: 100, property_id: 10 }, MappedEntityType.SUB_METER, 0, selectors);
    expect(read).toMatchObject({ ok: true, value: { externalId: '1', parentExternalId: '5' } });
    expect(read.ok && ('unitExternalId' in read.value || 'propertyExternalId' in read.value)).toBe(false);
  });
});
