import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ccbContractEntity } from '../provider-profile/built-in-profiles';
import { ProfileEntityDefinition } from '../provider-profile/provider-profile.types';
import { ContractCheck } from '../sync-contract/sync-contract.types';
import { INSPECT_SAMPLE_SIZE, inspectBody, sanitizeFieldNames, SAMPLE_FIELD_NAMES_MAX, SAMPLE_FIELD_NAME_MAX_LENGTH } from './profile-inspect';

const ccb = ccbContractEntity();
const input = { cursor: null, pageSize: 5 };
const byId = (checks: ContractCheck[]): Record<string, ContractCheck> => Object.fromEntries(checks.map((check) => [check.id, check]));
const record = (id: string | number, extra: Record<string, unknown> = {}) => ({ id, updatedAt: '2024-03-01T00:00:00.000Z', parentId: 'p-1', fields: { name: `name-${id}`, code: `code-${id}` }, ...extra });

describe('inspectBody — what an answer says about whether a synchronization can read it', () => {
  it('a good page passes every check, and reports its size, its paging and the NAMES of the first record’s fields', () => {
    const result = inspectBody({ records: [record('a'), record('b')], nextCursor: 'tok', hasMore: true }, MappedEntityType.PROPERTY, ccb, input);

    expect(result.checks.every((check) => check.ok)).toBe(true);
    expect(result.checks.map((check) => check.id)).toEqual(['records-list', 'record-object', 'record-id', 'record-fields', 'parent-id', 'updated-at', 'paging']);
    expect(result.recordCount).toBe(2);
    expect(result.hasMore).toBe(true);
    expect(result.sampleFieldNames).toEqual(['name', 'code']);
  });

  it('an empty page has the structure, no record to prove it, and says so in a warning — no record checks', () => {
    const result = inspectBody({ records: [], nextCursor: null, hasMore: false }, MappedEntityType.COMMUNITY, ccb, input);

    expect(result.recordCount).toBe(0);
    expect(result.hasMore).toBe(false);
    expect(result.sampleFieldNames).toEqual([]);
    expect(result.checks.map((check) => check.id)).toEqual(['records-list', 'records-sample', 'paging']);
    expect(result.checks.filter((check) => check.severity === 'error').every((check) => check.ok)).toBe(true);
    expect(byId(result.checks)['records-sample']).toEqual({ id: 'records-sample', severity: 'warning', ok: false, message: 'The page holds no records, so the structure of a record could not be checked.' });
  });

  it('an answer that is not a list of records at the profile’s path stops there, naming the path', () => {
    for (const body of ['text', null, {}, { records: {} }, { data: [] }]) {
      const result = inspectBody(body, MappedEntityType.UNIT, ccb, input);
      expect(result.checks).toEqual([{ id: 'records-list', severity: 'error', ok: false, message: 'The answer holds no list of records at "records".' }]);
      expect(result.recordCount).toBeUndefined();
      expect(result.sampleFieldNames).toEqual([]);
    }
    const whole = ccbContractEntity();
    whole.response = { ...whole.response, recordsPath: '' };
    expect(inspectBody({ records: [] }, MappedEntityType.UNIT, whole, input).checks[0].message).toBe('The answer is not a list of records.');
    expect(inspectBody([], MappedEntityType.UNIT, whole, input).checks[0]).toMatchObject({ ok: true, message: 'The answer is a list of records.' });
  });

  it('counts what is wrong with the sampled records, by kind, without echoing any of it', () => {
    const body = { records: [record('ok'), { fields: { name: 'no id' } }, { id: 'no-fields' }, 'text', record('ok2')], nextCursor: null, hasMore: false };

    const checks = byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input).checks);

    expect(checks['record-object']).toMatchObject({ severity: 'error', ok: false, message: '1 of 5 sampled records is not an object.' });
    expect(checks['record-id']).toMatchObject({ severity: 'error', ok: false, message: '1 of 5 sampled records has no text or number id at "id".' });
    expect(checks['record-fields']).toMatchObject({ severity: 'error', ok: false, message: '1 of 5 sampled records has no fields object at "fields".' });
    expect(JSON.stringify(checks)).not.toMatch(/no id|no-fields/);
  });

  it('names the fields path of a provider whose records are their own fields', () => {
    const flat: ProfileEntityDefinition = { ...ccbContractEntity(), response: { recordsPath: 'rows', idPath: 'ref', fieldsPath: '' } };
    const checks = byId(inspectBody({ rows: [{ ref: 'r', name: 'x' }] }, MappedEntityType.COMMUNITY, flat, input).checks);
    expect(checks['record-fields'].message).toBe('Every sampled record has its fields at the record itself.');
    expect(checks['record-id'].message).toBe('Every sampled record has an id at "ref".');
  });

  describe('the parent of a record', () => {
    it('is looked for only where the entity is created under a parent', () => {
      const body = { records: [{ id: 'a', fields: { name: 'x' } }], nextCursor: null, hasMore: false };
      expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input).checks)['parent-id']).toBeUndefined();
      expect(byId(inspectBody(body, MappedEntityType.PROPERTY, ccb, input).checks)['parent-id']).toMatchObject({
        severity: 'warning',
        ok: false,
        message: '1 of 1 readable record name no parent at "parentId"; a record is created under its parent, so those would fail.',
      });
      expect(byId(inspectBody({ records: [record('a')], nextCursor: null, hasMore: false }, MappedEntityType.SUB_METER, ccb, input).checks)['parent-id']).toMatchObject({ ok: true });
    });

    it('is a warning when the profile names no parent path at all', () => {
      const noParent: ProfileEntityDefinition = { ...ccbContractEntity(), response: { ...ccbContractEntity().response, parentIdPath: undefined } };
      const checks = byId(inspectBody({ records: [record('a')], nextCursor: null, hasMore: false }, MappedEntityType.UNIT, noParent, input).checks);
      expect(checks['parent-id']).toMatchObject({ severity: 'warning', ok: false });
      expect(checks['parent-id'].message).toBe('The provider profile names no parent id for units, so a record cannot be created under its properties.');
    });
  });

  describe('the change time of a record', () => {
    it('is looked for when the provider can be asked for changes only', () => {
      const none = { records: [{ id: 'a', parentId: 'p', fields: {} }], nextCursor: null, hasMore: false };
      expect(byId(inspectBody(none, MappedEntityType.UNIT, ccb, input).checks)['updated-at']).toMatchObject({
        severity: 'warning',
        ok: false,
        message: 'No sampled record has a readable change time at "updatedAt", so an incremental sync cannot tell what changed.',
      });
      expect(byId(inspectBody({ records: [record('a')], nextCursor: null, hasMore: false }, MappedEntityType.UNIT, ccb, input).checks)['updated-at']).toMatchObject({ ok: true });
    });

    it('is not looked for when the provider cannot be asked for changes', () => {
      const full: ProfileEntityDefinition = { ...ccbContractEntity(), params: { entityType: { name: 'entityType' }, pageSize: { name: 'pageSize' } } };
      const checks = byId(inspectBody({ records: [{ id: 'a', parentId: 'p', fields: {} }], nextCursor: null, hasMore: false }, MappedEntityType.UNIT, full, input).checks);
      expect(checks['updated-at']).toBeUndefined();
    });
  });

  describe('paging', () => {
    it('a cursor provider that says there is more but names no cursor is an error: a synchronization could never reach it', () => {
      const checks = byId(inspectBody({ records: [record('a')], nextCursor: null, hasMore: true }, MappedEntityType.COMMUNITY, ccb, input).checks);
      expect(checks.paging).toMatchObject({ severity: 'error', ok: false, message: 'The answer says there is another page but names no cursor at "nextCursor": a synchronization could never reach it.' });
    });

    it('is fine when the next page is named, or there is none', () => {
      for (const body of [{ records: [], nextCursor: 'tok', hasMore: true }, { records: [], nextCursor: null, hasMore: false }, { records: [] }]) {
        expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input).checks).paging.ok).toBe(true);
      }
    });

    it('a page-number or offset provider has no cursor to check', () => {
      const byPage: ProfileEntityDefinition = { ...ccbContractEntity(), pagination: { type: 'page', pageParam: { name: 'page' } } };
      const checks = byId(inspectBody({ records: [record('a')] }, MappedEntityType.COMMUNITY, byPage, input).checks);
      expect(checks.paging).toBeUndefined();
    });

    it('warns when the provider returns more records than the page size it was asked for', () => {
      const body = { records: [record('1'), record('2'), record('3')], nextCursor: null, hasMore: false };
      expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, { cursor: null, pageSize: 2 }).checks)['page-size']).toMatchObject({
        severity: 'warning',
        ok: false,
        message: 'The endpoint returned more records than the page size asked for (3 instead of at most 2).',
      });
      expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, { cursor: null, pageSize: 3 }).checks)['page-size']).toBeUndefined();
      // a provider that is never told a page size is not blamed for its own
      const noSize: ProfileEntityDefinition = { ...ccbContractEntity(), params: {} };
      expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, noSize, { cursor: null, pageSize: 2 }).checks)['page-size']).toBeUndefined();
    });
  });

  describe('the CCB fields a new record needs', () => {
    const body = { records: [{ id: 'a', parentId: 'p', updatedAt: '2024-03-01T00:00:00Z', fields: { community_name: 'Palm', community_code: 'PM-1', extra: 'x' } }], nextCursor: null, hasMore: false };

    it('can be produced when the mapping reaches them', () => {
      const checks = byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input, { mapping: { community_name: 'name', community_code: 'code' }, requiredFields: ['name', 'code'] }).checks);
      expect(checks['required-fields']).toMatchObject({ severity: 'warning', ok: true });
      expect(checks['required-fields'].message).toBe('The CCB fields a new communities record needs (name, code) can be produced from the sampled records.');
    });

    it('are named when the mapping misses one — as a warning, never an error', () => {
      const checks = byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input, { mapping: { community_name: 'name' }, requiredFields: ['name', 'code'] }).checks);
      expect(checks['required-fields']).toMatchObject({ severity: 'warning', ok: false });
      expect(checks['required-fields'].message).toBe('The CCB field code could not be produced from every sampled record: map a field of the provider to it, or new communities records cannot be created.');
    });

    it('with no mapping, the provider’s own names are CCB’s', () => {
      const own = { records: [{ id: 'a', fields: { name: 'Palm', code: 'PM-1' } }], nextCursor: null, hasMore: false };
      expect(byId(inspectBody(own, MappedEntityType.COMMUNITY, ccb, input, { requiredFields: ['name', 'code'] }).checks)['required-fields'].ok).toBe(true);
      expect(byId(inspectBody(own, MappedEntityType.COMMUNITY, ccb, input, { mapping: {}, requiredFields: ['name', 'code', 'city'] }).checks)['required-fields'].ok).toBe(false);
    });

    it('counts an empty or null value as missing — the sync would refuse to create the record', () => {
      const empty = { records: [{ id: 'a', fields: { name: '', code: null } }], nextCursor: null, hasMore: false };
      const checks = byId(inspectBody(empty, MappedEntityType.COMMUNITY, ccb, input, { requiredFields: ['name', 'code'] }).checks);
      expect(checks['required-fields'].message).toContain('name, code');
      expect(checks['required-fields'].ok).toBe(false);
    });

    it('looks at every sampled record: one that lacks a field is enough', () => {
      const mixed = { records: [{ id: 'a', fields: { name: 'A', code: 'A' } }, { id: 'b', fields: { name: 'B' } }], nextCursor: null, hasMore: false };
      expect(byId(inspectBody(mixed, MappedEntityType.COMMUNITY, ccb, input, { requiredFields: ['name', 'code'] }).checks)['required-fields'].ok).toBe(false);
    });

    it('is not asked when there is nothing to ask of, or no record to ask it of', () => {
      expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input).checks)['required-fields']).toBeUndefined();
      expect(byId(inspectBody(body, MappedEntityType.COMMUNITY, ccb, input, { requiredFields: [] }).checks)['required-fields']).toBeUndefined();
      expect(byId(inspectBody({ records: [] }, MappedEntityType.COMMUNITY, ccb, input, { requiredFields: ['name'] }).checks)['required-fields']).toBeUndefined();
    });
  });

  it('looks at no more than the first records of a page', () => {
    const many = Array.from({ length: INSPECT_SAMPLE_SIZE + 10 }, (_, index) => (index < INSPECT_SAMPLE_SIZE ? record(index) : { id: null, fields: {} }));
    const result = inspectBody({ records: many, nextCursor: null, hasMore: false }, MappedEntityType.COMMUNITY, ccb, { cursor: null, pageSize: 100 });
    expect(result.recordCount).toBe(INSPECT_SAMPLE_SIZE + 10);
    expect(byId(result.checks)['record-id'].ok).toBe(true);
    expect(byId(result.checks)['record-id'].message).toBe('Every sampled record has an id at "id".');
  });

  it('reports structure only: no field VALUE and none of the provider’s text appears anywhere in the report', () => {
    const body = {
      records: [{ id: 'SECRET-ID-1', updatedAt: 'SECRET-DATE', parentId: 'SECRET-PARENT', fields: { name: 'SECRET-VALUE-1', code: 'SECRET-VALUE-2' } }, { id: null, fields: { name: 'SECRET-VALUE-3' } }],
      nextCursor: 'SECRET-CURSOR',
      hasMore: true,
      message: 'SECRET-MESSAGE',
    };
    const result = inspectBody(body, MappedEntityType.UNIT, ccb, input, { mapping: { name: 'unitNumber' }, requiredFields: ['unitNumber', 'floorNumber', 'unitType'] });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    // …except the NAMES of the first record's fields, which is what a person writes the mapping from
    expect(result.sampleFieldNames).toEqual(['name', 'code']);
  });
});

describe('sanitizeFieldNames — the field names a person may be shown', () => {
  it('keeps text names in order, once each', () => {
    expect(sanitizeFieldNames(['name', 'code', 'name', 'city'])).toEqual(['name', 'code', 'city']);
  });

  it('strips control characters and surrounding space, and drops what is then empty', () => {
    expect(sanitizeFieldNames([' na\u0000me\n', '\t', '', 'co\u007fde'])).toEqual(['name', 'code']);
  });

  it('cuts a name that is too long, and stops at the cap', () => {
    const long = 'x'.repeat(SAMPLE_FIELD_NAME_MAX_LENGTH + 40);
    expect(sanitizeFieldNames([long])[0]).toHaveLength(SAMPLE_FIELD_NAME_MAX_LENGTH);
    const many = Array.from({ length: SAMPLE_FIELD_NAMES_MAX + 25 }, (_, index) => `field_${index}`);
    expect(sanitizeFieldNames(many)).toHaveLength(SAMPLE_FIELD_NAMES_MAX);
    expect(sanitizeFieldNames(many)[0]).toBe('field_0');
  });
});

describe('inspectBody — numeric identity is checked, never silently assumed', () => {
  const numeric: ProfileEntityDefinition = { ...ccb, response: { ...ccb.response, idFormat: 'numeric' } };
  const page = (...records: unknown[]) => ({ records, nextCursor: null, hasMore: false });

  it('adds a check for the ids and one for the parent references, and both pass when they are whole numbers', () => {
    const result = inspectBody(page(record(1, { parentId: 3 }), record(2, { parentId: 3 })), MappedEntityType.PROPERTY, numeric, input);
    const checks = byId(result.checks);
    expect(checks['record-id-format']).toMatchObject({ ok: true, severity: 'error' });
    expect(checks['parent-id-format']).toMatchObject({ ok: true, severity: 'error' });
  });

  it('fails the ids that are business codes: counts them and says what is expected — without ever printing a value', () => {
    const result = inspectBody(page(record('RIV-T01', { parentId: 3 }), record(2, { parentId: 3 })), MappedEntityType.PROPERTY, numeric, input);
    const check = byId(result.checks)['record-id-format'];
    expect(check).toMatchObject({ ok: false, severity: 'error' });
    expect(check.message).toBe('1 of 2 sampled records has an id at "id" that is not a whole number: this connection identifies records by their numeric id, so an id such as a business code is refused.');
    expect(JSON.stringify(result)).not.toContain('RIV-T01');
  });

  it('fails the parent references that are business codes', () => {
    const result = inspectBody(page(record(1, { parentId: 'RIV' }), record(2, { parentId: 3 })), MappedEntityType.PROPERTY, numeric, input);
    expect(byId(result.checks)['parent-id-format']).toMatchObject({ ok: false, severity: 'error' });
    expect(byId(result.checks)['record-id-format'].ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain('RIV');
  });

  it('adds nothing for a connection that states no format', () => {
    const result = inspectBody(page(record('RIV-T01')), MappedEntityType.PROPERTY, ccb, input);
    expect(result.checks.map((check) => check.id)).not.toContain('record-id-format');
    expect(result.checks.map((check) => check.id)).not.toContain('parent-id-format');
  });
});
