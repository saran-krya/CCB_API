import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { naturalKeyOf, unsuppliedDefaults, validateMasterDataFields } from './master-data-validation';

const ok = (type: MappedEntityType, fields: Record<string, unknown>) => {
  const result = validateMasterDataFields(type, fields);
  expect(result.errors).toEqual([]);
  return result.fields;
};
const errors = (type: MappedEntityType, fields: Record<string, unknown>) => validateMasterDataFields(type, fields).errors;
const notes = (type: MappedEntityType, fields: Record<string, unknown>) => validateMasterDataFields(type, fields).notes;

describe('validateMasterDataFields — nothing is written that the database cannot hold, nothing is cut off to make it fit, and what the source sent is kept as it was sent', () => {
  describe('communities and properties', () => {
    it('keeps text EXACTLY as sent — spaces, case and punctuation — and passes a complete record through', () => {
      expect(ok(MappedEntityType.COMMUNITY, { name: '  Palm Tower  ', communityCode: ' PT-01 ', city: 'dubai MARINA', contactEmail: 'ops@example.com' })).toEqual({
        name: '  Palm Tower  ',
        communityCode: ' PT-01 ',
        city: 'dubai MARINA',
        contactEmail: 'ops@example.com',
      });
      expect(notes(MappedEntityType.COMMUNITY, { name: '  Palm Tower  ', communityCode: ' PT-01 ' })).toEqual([]);
    });

    it('names the field and the limit instead of truncating', () => {
      expect(errors(MappedEntityType.COMMUNITY, { name: 'x'.repeat(161), communityCode: 'C' })).toEqual(['name is too long (161 characters; at most 160).']);
      expect(errors(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'c'.repeat(51) })).toEqual(['propertyCode is too long (51 characters; at most 50).']);
      expect(errors(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', zipCode: '1'.repeat(21) })).toEqual(['zipCode is too long (21 characters; at most 20).']);
      // the length is the length of what was SENT: surrounding spaces count, they are not quietly removed to make it fit
      expect(errors(MappedEntityType.COMMUNITY, { name: ` ${'x'.repeat(160)}`, communityCode: 'C' })).toEqual(['name is too long (161 characters; at most 160).']);
    });

    it('refuses an empty required field; keeps null as null, an empty text as an empty text and spaces as spaces (no made-up value, no quiet conversion)', () => {
      expect(errors(MappedEntityType.COMMUNITY, { name: '   ', communityCode: 'C' })).toEqual(['name is required and is empty.']);
      expect(errors(MappedEntityType.COMMUNITY, { name: 'N', communityCode: null })).toEqual(['communityCode is required and is empty.']);
      expect(ok(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', city: '  ', description: '', location: null })).toEqual({ name: 'N', communityCode: 'C', city: '  ', description: '', location: null });
    });

    it('does not turn a field the record did not carry into anything — it is simply not written', () => {
      expect(ok(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C' })).toEqual({ name: 'N', communityCode: 'C' });
    });

    it('refuses an e-mail that is not one (surrounding spaces make it not one — they are not removed), control characters, and a type that is not text', () => {
      expect(errors(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', contactEmail: 'not-an-email' })).toEqual(['contactEmail is not a valid e-mail address.']);
      expect(errors(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', contactEmail: ' ops@example.com ' })).toEqual(['contactEmail is not a valid e-mail address.']);
      expect(ok(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', contactEmail: '' })).toMatchObject({ contactEmail: '' });
      expect(errors(MappedEntityType.COMMUNITY, { name: 'N\u0000ame', communityCode: 'C' })).toEqual(['name contains control characters.']);
      expect(errors(MappedEntityType.COMMUNITY, { name: { nested: true }, communityCode: 'C' })).toEqual(['name must be text.']);
    });

    it('reads an identifier that arrives as a number as the text of that number', () => {
      expect(ok(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 7 })).toMatchObject({ communityCode: '7' });
    });

    it("matches a property type to CCB's category without regard to case — and SAYS the stored code differs from the word sent — and refuses one it does not know", () => {
      expect(ok(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', propertyType: 'Residential' })).toMatchObject({ propertyType: 'residential' });
      expect(notes(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', propertyType: 'Residential' })).toEqual([`propertyType "Residential" is stored as CCB's category "residential"; the word sent is kept in the source record.`]);
      expect(notes(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', propertyType: 'residential' })).toEqual([]);
      expect(errors(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', propertyType: 'castle' })).toEqual(['propertyType must be one of residential, commercial, mixed (got "castle").']);
      expect(errors(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', propertyType: ' residential' })).toEqual(['propertyType must be one of residential, commercial, mixed (got " residential").']);
    });

    it('takes a number of floors from a number or numeric text, refuses 0, fractions and words', () => {
      expect(ok(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', numberOfFloors: '12' })).toMatchObject({ numberOfFloors: 12 });
      expect(errors(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', numberOfFloors: 0 })).toEqual(['numberOfFloors must be from 1 to 32767 (got 0).']);
      expect(errors(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', numberOfFloors: 2.5 })).toEqual(['numberOfFloors must be a whole number.']);
      expect(errors(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', numberOfFloors: 'many' })).toEqual(['numberOfFloors must be a whole number.']);
      // an empty cell has no number: it is no value (null), not zero
      expect(ok(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', numberOfFloors: '' })).toMatchObject({ numberOfFloors: null });
    });
  });

  describe('units', () => {
    const base = { unitNumber: '1204', floorNumber: 12, unitType: 'apartment' };

    it('passes a complete unit, reads text numbers and booleans, and SAYS what the columns could not hold as sent', () => {
      const sent = { ...base, unitNumber: 1204, floorNumber: '12', unitType: 'Studio', unitSize: '1350.456', bedrooms: '2', balcony: 'Yes', parkingSpaces: 1, amenities: 'gym, pool,gym, ' };
      expect(ok(MappedEntityType.UNIT, sent)).toEqual({ unitNumber: '1204', floorNumber: 12, unitType: 'studio', unitSize: 1350.46, bedrooms: 2, balcony: true, parkingSpaces: 1, amenities: ['gym', 'pool', 'gym'] });
      expect(notes(MappedEntityType.UNIT, sent)).toEqual([
        `unitType "Studio" is stored as CCB's category "studio"; the word sent is kept in the source record.`,
        'unitSize 1350.456 is stored as 1350.46 (the column keeps 2 decimal places); the value sent is kept in the source record.',
      ]);
    });

    it('does not round a size the column holds exactly, and says nothing about it', () => {
      expect(ok(MappedEntityType.UNIT, { ...base, unitSize: '85.50' })).toMatchObject({ unitSize: 85.5 });
      expect(notes(MappedEntityType.UNIT, { ...base, unitSize: '85.50' })).toEqual([]);
      expect(notes(MappedEntityType.UNIT, { ...base, unitSize: 85.5 })).toEqual([]);
    });

    it('keeps a list the source sent AS a list item for item — nothing trimmed, de-duplicated or dropped — and splits only a comma-separated text', () => {
      expect(ok(MappedEntityType.UNIT, { ...base, amenities: ['Gym', ' Pool', 'Gym', ''] })).toMatchObject({ amenities: ['Gym', ' Pool', 'Gym', ''] });
      expect(errors(MappedEntityType.UNIT, { ...base, amenities: [{ a: 1 }] })).toEqual(['amenities must be a list of words.']);
      expect(errors(MappedEntityType.UNIT, { ...base, amenities: ['x'.repeat(81)] })).toEqual(['amenities has an entry longer than 80 characters.']);
    });

    it('allows a basement floor, refuses a floor that is not a whole number or does not fit a smallint', () => {
      expect(ok(MappedEntityType.UNIT, { ...base, floorNumber: -2 })).toMatchObject({ floorNumber: -2 });
      expect(errors(MappedEntityType.UNIT, { ...base, floorNumber: 40000 })).toEqual(['floorNumber must be from -32768 to 32767 (got 40000).']);
      expect(errors(MappedEntityType.UNIT, { ...base, floorNumber: 'ground' })).toEqual(['floorNumber must be a whole number.']);
    });

    it('refuses an unknown unit type, a unit number that is too long, a negative size, a bedroom count a tinyint cannot hold', () => {
      expect(errors(MappedEntityType.UNIT, { ...base, unitType: 'penthouse' })).toEqual(['unitType must be one of apartment, studio, office, shop, garage (got "penthouse").']);
      expect(errors(MappedEntityType.UNIT, { ...base, unitNumber: 'u'.repeat(51) })).toEqual(['unitNumber is too long (51 characters; at most 50).']);
      expect(errors(MappedEntityType.UNIT, { ...base, unitSize: -1 })).toEqual(['unitSize must be from 0 to 99999999.99 (got -1).']);
      expect(errors(MappedEntityType.UNIT, { ...base, bedrooms: 300 })).toEqual(['bedrooms must be from 0 to 255 (got 300).']);
    });

    it('refuses a value that is neither true nor false for balcony; false and zero stay false and zero (never read as "missing")', () => {
      expect(errors(MappedEntityType.UNIT, { ...base, balcony: 'maybe' })).toEqual(['balcony must be true or false.']);
      expect(ok(MappedEntityType.UNIT, { ...base, balcony: 0 })).toMatchObject({ balcony: false });
      expect(ok(MappedEntityType.UNIT, { ...base, balcony: false, bedrooms: 0, parkingSpaces: 0 })).toMatchObject({ balcony: false, bedrooms: 0, parkingSpaces: 0 });
    });

    it('reports EVERY problem of a record, not only the first', () => {
      expect(errors(MappedEntityType.UNIT, { unitNumber: '', floorNumber: 'x', unitType: 'cave', bedrooms: -1 })).toEqual([
        'unitNumber is required and is empty.',
        'floorNumber must be a whole number.',
        'unitType must be one of apartment, studio, office, shop, garage (got "cave").',
        'bedrooms must be from 0 to 255 (got -1).',
      ]);
    });
  });

  it('passes fields it has no rule for through untouched (the allow-list has already decided what may be written), and leaves meter records alone', () => {
    expect(validateMasterDataFields(MappedEntityType.UNIT, { ...{ unitNumber: '1', floorNumber: 1, unitType: 'shop' }, somethingElse: 5 }).fields).toMatchObject({ somethingElse: 5 });
    const meter = { serialNumber: 'SN-1', anything: [1, 2] };
    expect(validateMasterDataFields(MappedEntityType.MASTER_METER, meter)).toEqual({ fields: meter, errors: [], notes: [] });
  });
});

describe('unsuppliedDefaults — a value the source never sent is not made up for it', () => {
  it('a community created without a country gets NULL (the column\'s default "UAE" would be a value the source never sent)', () => {
    expect(unsuppliedDefaults(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C' })).toEqual({ asNull: ['country'], filledByDefault: [] });
    expect(unsuppliedDefaults(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', country: 'Oman' })).toEqual({ asNull: [], filledByDefault: [] });
    // the source said "no country" explicitly: that is a value (null) already, and it is written as it is
    expect(unsuppliedDefaults(MappedEntityType.COMMUNITY, { name: 'N', communityCode: 'C', country: null })).toEqual({ asNull: [], filledByDefault: [] });
  });

  it('names the NOT NULL columns that CCB\'s default has to fill because they cannot be empty', () => {
    expect(unsuppliedDefaults(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1' })).toEqual({ asNull: [], filledByDefault: ['propertyType', 'numberOfFloors'] });
    expect(unsuppliedDefaults(MappedEntityType.PROPERTY, { name: 'P', propertyCode: 'P1', propertyType: 'mixed' })).toEqual({ asNull: [], filledByDefault: ['numberOfFloors'] });
    expect(unsuppliedDefaults(MappedEntityType.UNIT, { unitNumber: '1', floorNumber: 1, unitType: 'shop', balcony: false })).toEqual({ asNull: [], filledByDefault: ['parkingSpaces'] });
  });

  it('has nothing to say about a meter', () => {
    expect(unsuppliedDefaults(MappedEntityType.SUB_METER, {})).toEqual({ asNull: [], filledByDefault: [] });
  });
});

describe('naturalKeyOf', () => {
  it('is the communityCode for a community, the propertyCode for a property, the unit number for a unit, and null without one — a bare `code` or `businessCode` is never a key', () => {
    expect(naturalKeyOf(MappedEntityType.COMMUNITY, { communityCode: 'C1' })).toEqual({ communityCode: 'C1' });
    expect(naturalKeyOf(MappedEntityType.PROPERTY, { propertyCode: 'P1' })).toEqual({ propertyCode: 'P1' });
    expect(naturalKeyOf(MappedEntityType.COMMUNITY, { code: 'C1', businessCode: 'C1' })).toBeNull();
    expect(naturalKeyOf(MappedEntityType.PROPERTY, { communityCode: 'C1', code: 'P1' })).toBeNull();
    expect(naturalKeyOf(MappedEntityType.UNIT, { unitNumber: '12' })).toEqual({ unitNumber: '12' });
    expect(naturalKeyOf(MappedEntityType.UNIT, {})).toBeNull();
    expect(naturalKeyOf(MappedEntityType.COMMUNITY, { communityCode: '' })).toBeNull();
    expect(naturalKeyOf(MappedEntityType.MASTER_METER, { masterMeterCode: 'x' })).toBeNull();
  });
});
