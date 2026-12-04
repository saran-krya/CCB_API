import { ApiDefinitionService } from './api-definition.service';

/**
 * What each source calls its entity types — the display names of its saved API definitions — read for MANY sources in ONE query, so a list of sources can say them without a query per source. Names only: nothing
 * else of a definition leaves. A definition that no longer passes today's checks is not used (the same trust rule as a run), and a source that named nothing is simply absent. A recording stand-in for the table.
 */

const definition = (over: Record<string, unknown> = {}) => ({ method: 'GET', path: '/x', params: {}, pagination: { type: 'none' }, response: { recordsPath: '', idPath: 'id', fieldsPath: '' }, ...over });

function build(rows: Array<{ sourceId: number | string; entityType: string; definition: unknown }>) {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder: any = {};
  for (const method of ['select', 'addSelect', 'where']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.getRawMany = async () => rows;
  const repo = { createQueryBuilder: jest.fn(() => builder) };
  const service = new ApiDefinitionService(repo as never, {} as never, {} as never);
  return { service, repo, calls };
}

describe('ApiDefinitionService.displayNames', () => {
  it('answers the names by source and entity type — and only for the sources that named something', async () => {
    const { service } = build([
      { sourceId: 4, entityType: 'properties', definition: definition({ displayName: 'Properties (Company A)' }) },
      { sourceId: 4, entityType: 'communities', definition: definition() },
      { sourceId: '8', entityType: 'master_meters', definition: definition({ displayName: '  Master meters (Company B) ' }) },
      { sourceId: 8, entityType: 'sub_meters', definition: definition({ displayName: 'Sub meters (Company B)' }) },
    ]);

    const names = await service.displayNames([4, 8, 11]);

    expect([...names.entries()]).toEqual([
      [4, { properties: 'Properties (Company A)' }],
      [8, { master_meters: 'Master meters (Company B)', sub_meters: 'Sub meters (Company B)' }],
    ]);
    expect(names.has(11)).toBe(false);
  });

  it('is ONE query for any number of sources, with the ids bound — and none at all when there are none', async () => {
    const { service, repo, calls } = build([]);

    await service.displayNames([4, 8, 11]);
    await service.displayNames([]);

    expect(repo.createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(calls.find((call) => call[0] === 'where')).toEqual(['where', 'd.source_id IN (:...ids)', { ids: [4, 8, 11] }]);
  });

  it('reads a definition the driver returned as text too', async () => {
    const { service } = build([{ sourceId: 4, entityType: 'properties', definition: JSON.stringify(definition({ displayName: 'Towers' })) }]);

    expect((await service.displayNames([4])).get(4)).toEqual({ properties: 'Towers' });
  });

  it('does not use a stored definition that no longer passes today\'s checks (or is not JSON, or names an entity type CCB does not synchronize)', async () => {
    const { service } = build([
      { sourceId: 4, entityType: 'properties', definition: definition({ displayName: 'x'.repeat(200) }) },
      { sourceId: 4, entityType: 'units', definition: '{not json' },
      { sourceId: 4, entityType: 'galaxies', definition: definition({ displayName: 'Galaxies' }) },
      { sourceId: 4, entityType: 'communities', definition: definition({ displayName: 'Communities (A)' }) },
    ]);

    expect([...(await service.displayNames([4])).entries()]).toEqual([[4, { communities: 'Communities (A)' }]]);
  });

  it('carries names only — never anything else of a definition', async () => {
    const { service } = build([{ sourceId: 4, entityType: 'properties', definition: definition({ displayName: 'Towers', path: '/secret', staticHeaders: { 'X-Key': 'abc' } }) }]);

    expect(JSON.stringify([...(await service.displayNames([4])).values()])).toBe('[{"properties":"Towers"}]');
  });
});
