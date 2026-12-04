import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ccbContractEntity } from '../provider-profile/built-in-profiles';
import { parsePage, readRecord } from './profile-response';

const PROPERTY = MappedEntityType.PROPERTY;
const withAlias = (aliasIdPath: string) => ({ ...ccbContractEntity().response, aliasIdPath });

/**
 * A record's SECOND identifier, read from where the connection's definition says (`response.aliasIdPath`). It rides beside the external id — never in its place — and a record that carries none (or a connection that
 * names no path) is simply without one: a missing alias is never a problem of the record.
 */
describe('readRecord — the alias', () => {
  it('reads the system\'s own key from a nested path and keeps the external id exactly as sent', () => {
    const entry = { id: 'RIV-T01', parentId: 'AZR', fields: { name: 'Rivera Tower 01', sourcePrimaryId: 23 } };
    const read = readRecord(entry, PROPERTY, 0, withAlias('fields.sourcePrimaryId'));

    expect(read).toEqual({ ok: true, value: { externalId: 'RIV-T01', fields: { name: 'Rivera Tower 01', sourcePrimaryId: 23 }, sourceRecord: entry, parentExternalId: 'AZR', aliasExternalId: '23' } });
  });

  it('keeps a text alias as text, EXACTLY as sent — the identifier of the source, whatever it looks like (spaces and case are part of it)', () => {
    const read = readRecord({ id: 'a', fields: { key: '  P-23  ' } }, PROPERTY, 0, withAlias('fields.key'));

    expect(read).toMatchObject({ ok: true, value: { externalId: 'a', aliasExternalId: '  P-23  ' } });
  });

  it('reads no alias — and refuses nothing — when the record carries none: missing, null, blank, a list or an object', () => {
    for (const value of [undefined, null, '', '   ', [], {}, true]) {
      const read = readRecord({ id: 'a', fields: { sourcePrimaryId: value } }, PROPERTY, 0, withAlias('fields.sourcePrimaryId'));
      expect(read.ok).toBe(true);
      expect(read.ok ? read.value : null).not.toHaveProperty('aliasExternalId');
    }
    expect(readRecord({ id: 'a', fields: {} }, PROPERTY, 0, withAlias('fields.sourcePrimaryId')).ok).toBe(true);
  });

  it('reads no alias at all when the connection names no path for it (every connection saved before this existed)', () => {
    const entry = { id: 'a', fields: { sourcePrimaryId: 23 } };
    const read = readRecord(entry, PROPERTY, 0, ccbContractEntity().response);

    expect(read).toEqual({ ok: true, value: { externalId: 'a', fields: { sourcePrimaryId: 23 }, sourceRecord: entry } });
  });

  it('puts the alias on every record of a page, and the external id still identifies it', () => {
    const page = parsePage(
      { records: [{ id: 'RIV-T01', fields: { sourcePrimaryId: 23 } }, { id: 'AZP-T01', fields: { sourcePrimaryId: 24 } }, { id: 'NEW-1', fields: {} }], nextCursor: null, hasMore: false },
      PROPERTY,
      { ...ccbContractEntity(), response: withAlias('fields.sourcePrimaryId') },
      { pageSize: 100 },
    );

    expect(page.records.map((record) => [record.externalId, record.aliasExternalId])).toEqual([
      ['RIV-T01', '23'],
      ['AZP-T01', '24'],
      ['NEW-1', undefined],
    ]);
  });
});
