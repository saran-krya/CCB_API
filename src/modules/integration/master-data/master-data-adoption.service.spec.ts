import { MASTER_DATA_AUDIT_ACTION } from '../../../audit/audit.constants';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { fakeRepo } from '../sync/testing/sync-test-doubles';
import { AdoptionAmbiguityError, DuplicateSourceRecordError, MasterDataAdoptionService, NaturalKeyConflictError } from './master-data-adoption.service';

const SOURCE = 4;

function setup() {
  const communities = fakeRepo<any>();
  const properties = fakeRepo<any>();
  const units = fakeRepo<any>();
  const mappings = fakeRepo<any>();
  const audit = { record: jest.fn(async () => undefined) };
  // fakeRepo.find ignores `take`; the service only asks for three rows to see "more than one"
  const service = new MasterDataAdoptionService(communities as never, properties as never, units as never, mappings as never, audit as never);
  return { service, communities, properties, units, mappings, audit };
}

describe('MasterDataAdoptionService — linking a record CCB already holds to the external one, narrowly', () => {
  describe('communities and properties: by exact code', () => {
    it('finds the one live community with the code', async () => {
      const t = setup();
      const community = await t.communities.save({ communityCode: 'DM-01', name: 'Downtown' });
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.COMMUNITY, { communityCode: 'DM-01', name: 'Downtown Marina' }, {})).toEqual({ entityId: community.id, matchedBy: 'community code "DM-01"' });
    });

    it('creates nothing and links nothing for a code CCB does not hold (the caller creates the record)', async () => {
      const t = setup();
      await t.communities.save({ communityCode: 'OTHER' });
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.COMMUNITY, { communityCode: 'DM-01' }, {})).toBeNull();
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.COMMUNITY, { name: 'No code' }, {})).toBeNull();
    });

    it('refuses to guess between two live records with the same code', async () => {
      const t = setup();
      await t.communities.save({ communityCode: 'DM-01' });
      await t.communities.save({ communityCode: 'DM-01' });
      await expect(t.service.findCandidate(SOURCE, MappedEntityType.COMMUNITY, { communityCode: 'DM-01' }, {})).rejects.toThrow(AdoptionAmbiguityError);
    });

    it('finds a property by its code when it sits in the community the source names', async () => {
      const t = setup();
      const property = await t.properties.save({ propertyCode: 'TW-A', community: { id: 3 } });
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.PROPERTY, { propertyCode: 'TW-A' }, { communityId: 3 })).toEqual({ entityId: property.id, matchedBy: 'property code "TW-A"' });
    });

    it('does NOT adopt a property whose code matches but whose community does not — the code matches, the place does not', async () => {
      const t = setup();
      await t.properties.save({ propertyCode: 'TW-A', community: { id: 3 } });
      await expect(t.service.findCandidate(SOURCE, MappedEntityType.PROPERTY, { propertyCode: 'TW-A' }, { communityId: 9 })).rejects.toThrow(NaturalKeyConflictError);
      await expect(t.service.findCandidate(SOURCE, MappedEntityType.PROPERTY, { propertyCode: 'TW-A' }, { communityId: 9 })).rejects.toThrow(/different community than the source says/);
    });
  });

  describe('units: by unit number within the same property', () => {
    it('finds the unit with that number in that property, and only there', async () => {
      const t = setup();
      const unit = await t.units.save({ unitNumber: '1204', property: { id: 12 } });
      await t.units.save({ unitNumber: '1204', property: { id: 13 } }); // same number, another property: not a match
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { unitNumber: '1204' }, { propertyId: 12 })).toEqual({ entityId: unit.id, matchedBy: 'unit number "1204" in property 12' });
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { unitNumber: '1204' }, { propertyId: 99 })).toBeNull();
    });

    it('needs both a unit number and a resolved property, or there is nothing to match', async () => {
      const t = setup();
      await t.units.save({ unitNumber: '1204', property: { id: 12 } });
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { floorNumber: 3 }, { propertyId: 12 })).toBeNull();
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { unitNumber: '1204' }, {})).toBeNull();
    });

    it('refuses to guess between two live units with the same number in a property', async () => {
      const t = setup();
      await t.units.save({ unitNumber: '1204', property: { id: 12 } });
      await t.units.save({ unitNumber: '1204', property: { id: 12 } });
      await expect(t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { unitNumber: '1204' }, { propertyId: 12 })).rejects.toThrow(AdoptionAmbiguityError);
    });
  });

  describe('a record that is already linked', () => {
    it('is not linked a second time by the SAME source: two source rows must not become one CCB record', async () => {
      const t = setup();
      const unit = await t.units.save({ unitNumber: '1204', property: { id: 12 } });
      await t.mappings.save({ entityType: MappedEntityType.UNIT, entityId: unit.id, source: { id: SOURCE }, externalId: 'u-1' });

      await expect(t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { unitNumber: '1204' }, { propertyId: 12 })).rejects.toThrow(DuplicateSourceRecordError);
      await expect(t.service.findCandidate(SOURCE, MappedEntityType.UNIT, { unitNumber: '1204' }, { propertyId: 12 })).rejects.toThrow(/already linked to another record of this source \(external id "u-1"\)/);
    });

    it('may be linked by ANOTHER source too (a second system describing the same record), field ownership deciding who writes what', async () => {
      const t = setup();
      const community = await t.communities.save({ communityCode: 'DM-01' });
      await t.mappings.save({ entityType: MappedEntityType.COMMUNITY, entityId: community.id, source: { id: 99 }, externalId: 'other-1' });
      expect(await t.service.findCandidate(SOURCE, MappedEntityType.COMMUNITY, { communityCode: 'DM-01' }, {})).toMatchObject({ entityId: community.id });
    });
  });

  it('audits an adoption with the source, the external id and what it was matched on — and nothing secret', async () => {
    const t = setup();
    await t.service.recordAdoption({ id: SOURCE, code: 'ESTATE_DB' }, MappedEntityType.UNIT, { entityId: 5, matchedBy: 'unit number "1204" in property 12' }, 'u-1', { kind: 'system' });
    expect(t.audit.record).toHaveBeenCalledWith(
      { moduleName: 'units', entityId: 5, action: MASTER_DATA_AUDIT_ACTION.ADOPT, newValue: { sourceId: SOURCE, sourceCode: 'ESTATE_DB', externalId: 'u-1', matchedBy: 'unit number "1204" in property 12' } },
      undefined,
      { kind: 'system' },
    );
  });
});
