import { buildSourceMappings, loadSourceMappings } from './meter-source-mapping';
import { MeterKind } from './meter-origin.constants';

describe('meter source mappings (what a meter shows about the integration sources it is linked to)', () => {
  it('lists the source, the source\'s identifier, when it last synced and what it reported — and nothing else', () => {
    const [row] = buildSourceMappings([
      { sourceId: '3', sourceName: 'Acme PMS', externalId: 'M-77', lastSyncedAt: '2026-11-27T10:00:00', externalContext: { unitRef: 'U-12', floor: 3 } },
    ]);
    expect(row).toEqual({
      sourceId: 3, sourceName: 'Acme PMS', externalId: 'M-77', lastSyncedAt: '2026-11-27T10:00:00', reported: { unitRef: 'U-12', floor: 3 },
      // no ownership rule: the source owns every field it may own on a sub meter (a DTU id is a master meter field)
      ownedFields: ['subMeterCode', 'serialNumber', 'mBusAddress', 'meterMake', 'meterModel', 'meterType', 'meterSize', 'communicationType', 'unitOfMeasure', 'technicalDetails'],
    });
  });

  it('reads the reported location whether the driver gives an object or a JSON string, and drops an empty or unreadable one', () => {
    const rows = buildSourceMappings([
      { sourceId: 1, sourceName: 'A', externalId: '1', lastSyncedAt: null, externalContext: '{"unitRef":"U-1"}' },
      { sourceId: 1, sourceName: 'A', externalId: '2', lastSyncedAt: null, externalContext: {} },
      { sourceId: 1, sourceName: 'A', externalId: '3', lastSyncedAt: null, externalContext: 'not json' },
      { sourceId: 1, sourceName: 'A', externalId: '4', lastSyncedAt: null, externalContext: null },
    ]);
    expect(rows.map((r) => r.reported)).toEqual([{ unitRef: 'U-1' }, null, null, null]);
  });

  it('asks for the right entity type and meter, and answers null (not an error) when the table cannot be read', async () => {
    const query = jest.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Unknown column external_context'));

    expect(await loadSourceMappings({ query } as never, MeterKind.SUB, 5)).toEqual([]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FROM entity_source_mappings'), ['sub_meters', 5]);
    expect(await loadSourceMappings({ query } as never, MeterKind.MASTER, 6)).toBeNull();
    expect(query).toHaveBeenLastCalledWith(expect.any(String), ['master_meters', 6]);
  });
});
