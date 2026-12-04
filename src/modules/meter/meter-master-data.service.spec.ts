import { BadRequestException } from '@nestjs/common';
import { MeterMasterDataService, MeterLovLists, normaliseMasterData } from './meter-master-data.service';
import { LOV_CATEGORY } from '../lov/lov.constants';
import { METER_LOV_FIELDS, TECHNICAL_DETAILS_MAX_BYTES } from './meter-origin.constants';

const lists: MeterLovLists = {
  meterType: [{ code: 'thermal-energy', label: 'Thermal energy' }, { code: 'water', label: 'Water' }],
  meterSize: [{ code: 'dn25', label: 'DN25' }],
  communicationType: [{ code: 'm-bus', label: 'M-Bus' }],
  unitOfMeasure: [{ code: 'kwh', label: 'kWh' }],
};

describe('meter master data (the fields that come from managed lists)', () => {
  it('names the four lists in the LOV module, so nothing is typed into the code', () => {
    expect(METER_LOV_FIELDS.map((f) => [f.field, f.category])).toEqual([
      ['meterType', LOV_CATEGORY.METER_TYPE],
      ['meterSize', LOV_CATEGORY.METER_SIZE],
      ['communicationType', LOV_CATEGORY.METER_COMMUNICATION_TYPE],
      ['unitOfMeasure', LOV_CATEGORY.METER_UNIT_OF_MEASURE],
    ]);
  });

  describe('normaliseMasterData', () => {
    it('returns only the keys that were sent: an absent key means "leave it as it is"', () => {
      expect(normaliseMasterData({ serialNumber: 'X' }, lists)).toEqual({ data: {}, errors: [] });
      expect(normaliseMasterData({ meterSize: 'dn25' }, lists).data).toEqual({ meterSize: 'dn25' });
    });

    it('stores the list value\'s CODE, whether the caller sent the code or the label, in any case', () => {
      const { data, errors } = normaliseMasterData({ meterType: 'Thermal Energy', communicationType: 'M-BUS', unitOfMeasure: 'kwh', meterSize: ' dn25 ' }, lists);
      expect(errors).toEqual([]);
      expect(data).toEqual({ meterType: 'thermal-energy', communicationType: 'm-bus', unitOfMeasure: 'kwh', meterSize: 'dn25' });
    });

    it('clears a field sent as null or blank', () => {
      expect(normaliseMasterData({ meterType: null, meterSize: '   ', technicalDetails: null }, lists).data).toEqual({ meterType: null, meterSize: null, technicalDetails: null });
    });

    it('refuses a value that is not on the (active) list, naming the field', () => {
      const { errors } = normaliseMasterData({ meterType: 'plasma', meterSize: 'dn25' }, lists);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/Meter type "plasma" is not an active value of the meter type list/);
    });

    it('accepts technical details only as an object, and not above the size cap', () => {
      expect(normaliseMasterData({ technicalDetails: { dn: 25, pn: '16' } }, lists).data.technicalDetails).toEqual({ dn: 25, pn: '16' });
      expect(normaliseMasterData({ technicalDetails: ['a'] }, lists).errors[0]).toMatch(/must be an object/);
      expect(normaliseMasterData({ technicalDetails: 'text' }, lists).errors[0]).toMatch(/must be an object/);
      expect(normaliseMasterData({ technicalDetails: { blob: 'x'.repeat(TECHNICAL_DETAILS_MAX_BYTES) } }, lists).errors[0]).toMatch(/larger than 8 KB/);
    });
  });

  describe('MeterMasterDataService', () => {
    const lovValues = (category: string) => (category === LOV_CATEGORY.METER_TYPE ? [{ code: 'water', label: 'Water' }] : []);

    it('reads only the lists a request actually uses, and only their ACTIVE values', async () => {
      const findByCategory = jest.fn(async (category: string) => lovValues(category));
      const service = new MeterMasterDataService({ findByCategory } as never);

      await expect(service.normalise({ meterType: 'Water', serialNumber: 'S' })).resolves.toEqual({ meterType: 'water' });

      expect(findByCategory).toHaveBeenCalledTimes(1);
      expect(findByCategory).toHaveBeenCalledWith(LOV_CATEGORY.METER_TYPE, false);
    });

    it('reads no list at all when no list-backed field is sent', async () => {
      const findByCategory = jest.fn();
      await new MeterMasterDataService({ findByCategory } as never).normalise({ serialNumber: 'S', meterMake: 'Kamstrup' });
      expect(findByCategory).not.toHaveBeenCalled();
    });

    it('answers a bad value with one 400 listing every problem', async () => {
      const service = new MeterMasterDataService({ findByCategory: jest.fn(async () => []) } as never);
      await expect(service.normalise({ meterType: 'a', meterSize: 'b' })).rejects.toThrow(BadRequestException);
      await expect(service.normalise({ meterType: 'a', meterSize: 'b' })).rejects.toThrow(/Meter type "a".*Meter size "b"/);
    });
  });
});
