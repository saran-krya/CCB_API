import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { ENTITY_DISCOVERY_LIMITS, readSupportedEntities } from './entity-discovery';

/**
 * Entity discovery reads what an API says it offers — and nothing else: the entity types it lists that CCB synchronizes (in the order a run processes them), the names it lists that CCB does not (reported, never
 * offered), and a failure that says what is wrong when it lists nothing CCB can import. Pure: no request is made here.
 */
const FIELD = 'supportedEntities';

describe('readSupportedEntities', () => {
  it('offers the entity types the API lists, in the order a run processes them — whatever order the API wrote them in', () => {
    const result = readSupportedEntities({ status: 'ok', supportedEntities: ['sub_meters', 'communities', 'units', 'properties', 'master_meters'] }, FIELD);

    expect(result).toEqual({
      found: true,
      entities: [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT, MappedEntityType.MASTER_METER, MappedEntityType.SUB_METER],
      other: [],
    });
  });

  it('offers ONLY what the API lists: an entity type CCB knows that the API did not name is not offered', () => {
    const result = readSupportedEntities({ status: 'ok', supportedEntities: ['communities', 'units'] }, FIELD);

    expect(result).toEqual({ found: true, entities: [MappedEntityType.COMMUNITY, MappedEntityType.UNIT], other: [] });
  });

  it('names what the API lists that CCB does not synchronize, and never offers it; a repeated name is listed once', () => {
    const result = readSupportedEntities({ supportedEntities: ['communities', 'tenants', 'communities', 'tenants', 'invoices'] }, FIELD);

    expect(result).toEqual({ found: true, entities: [MappedEntityType.COMMUNITY], other: ['tenants', 'invoices'] });
  });

  it('reads only plain names: text that is not a name, or not text at all, is ignored and never echoed', () => {
    const result = readSupportedEntities({ supportedEntities: ['properties', 'drop table;', '../x', 42, null, { name: 'units' }, '', 'a'.repeat(ENTITY_DISCOVERY_LIMITS.maxNameLength + 1)] }, FIELD);

    expect(result).toEqual({ found: true, entities: [MappedEntityType.PROPERTY], other: [] });
  });

  it('is bounded: only the first names of a very long list are read', () => {
    const names = [...Array.from({ length: ENTITY_DISCOVERY_LIMITS.maxListed }, (_, index) => `other_${index}`), 'communities'];

    const result = readSupportedEntities({ supportedEntities: names }, FIELD);

    // `communities` stands after the limit: it was not read, and the names that were read are bounded too
    expect(result).toEqual({ found: false, reason: 'none_supported', message: expect.any(String) });
  });

  it('reports at most a few of the names it does not synchronize', () => {
    const names = ['communities', ...Array.from({ length: ENTITY_DISCOVERY_LIMITS.maxListed - 1 }, (_, index) => `other_${index}`)];

    const result = readSupportedEntities({ supportedEntities: names }, FIELD);

    expect(result.found && result.other).toHaveLength(ENTITY_DISCOVERY_LIMITS.maxOtherShown);
  });

  it('is not discovery when the API says it is not ready — even if it lists its data', () => {
    expect(readSupportedEntities({ status: 'starting', supportedEntities: ['communities'] }, FIELD)).toEqual({ found: false, reason: 'not_ready', message: expect.any(String) });
    expect(readSupportedEntities({ status: 'OK ', supportedEntities: ['communities'] }, FIELD)).toMatchObject({ found: true });
  });

  it('is not discovery when the answer is not a JSON object', () => {
    for (const body of [null, undefined, 'ok', 7, ['communities']]) {
      expect(readSupportedEntities(body, FIELD)).toEqual({ found: false, reason: 'not_json', message: expect.any(String) });
    }
  });

  it('is not discovery when the answer does not list the data it offers — an API that answers 200 at its Base URL has not said anything yet', () => {
    expect(readSupportedEntities({ status: 'ok' }, FIELD)).toEqual({ found: false, reason: 'no_list', message: expect.any(String) });
    expect(readSupportedEntities({ status: 'ok', supportedEntities: 'communities' }, FIELD)).toMatchObject({ found: false, reason: 'no_list' });
    // a field inherited from the prototype chain is not the answer's own
    expect(readSupportedEntities(Object.create({ supportedEntities: ['communities'] }), FIELD)).toMatchObject({ found: false, reason: 'no_list' });
  });

  it('is a failure — not an empty success — when nothing the API lists is something CCB imports', () => {
    expect(readSupportedEntities({ status: 'ok', supportedEntities: [] }, FIELD)).toEqual({ found: false, reason: 'none_supported', message: expect.any(String) });
    expect(readSupportedEntities({ status: 'ok', supportedEntities: ['tenants'] }, FIELD)).toMatchObject({ found: false, reason: 'none_supported' });
  });

  it('reads the list under the name the API style gives it', () => {
    expect(readSupportedEntities({ entities: ['units'] }, 'entities')).toMatchObject({ found: true, entities: [MappedEntityType.UNIT] });
    expect(readSupportedEntities({ entities: ['units'] }, FIELD)).toMatchObject({ found: false, reason: 'no_list' });
  });
});
