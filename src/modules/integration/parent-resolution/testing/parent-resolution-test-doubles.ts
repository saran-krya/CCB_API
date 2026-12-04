/**
 * In-memory doubles for the parent resolution service's collaborators — small real data stores, not canned `jest.fn()` answers, because what a resolution does depends on relational behaviour: a parent is
 * found by (source, external id, type) in the mappings of the ONE running source, and a CCB record can be gone while its mapping stays. Shared by the service's own spec, the synchronization-flow spec and
 * the existing orchestrator specs (which run the REAL service over their own fake repositories); nothing here is used outside tests.
 */
import { memoryRepo } from '../../value-mapping/testing/value-mapping-test-doubles';
import { ParentResolutionService } from '../parent-resolution.service';

const TABLE_OF_TYPE: Record<string, string> = { communities: 'communities', properties: 'properties', units: 'units', master_meters: 'master_meters', sub_meters: 'sub_meters' };

/** The `DataSource` of the live-record check: every CCB record exists unless a test marks it gone (`markGone('properties', 102)`). Given the mappings store, it also answers "does this source hold a stale link?" (`hasStaleLinks`). */
export function fakeLiveRecords(mappings?: { _rows: any[] }) {
  const gone = new Set<string>();
  return {
    gone,
    markGone: (table: string, id: number) => gone.add(`${table}:${id}`),
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('entity_source_mappings')) {
        const [sourceId, entityType] = params as [number, string];
        const stale = (mappings?._rows ?? []).some((row) => row.source?.id === sourceId && row.entityType === entityType && (row.sourceStatus ?? 'present') === 'present' && gone.has(`${TABLE_OF_TYPE[row.entityType]}:${row.entityId}`));
        return stale ? [{ stale: 1 }] : [];
      }
      const table = /FROM `(\w+)`/.exec(sql)?.[1] ?? '';
      return gone.has(`${table}:${params[0]}`) ? [] : [{ present: 1 }];
    }),
  };
}

export interface SourceSeed {
  id: number;
  name: string;
  enabled?: boolean;
  sourceType?: string;
  supportedEntities?: string[] | null;
}

/** The REAL service over in-memory stores. `mappings` / `sources` are the caller's own when the test already has them (the orchestrator specs); otherwise fresh ones. */
export function buildParentResolutionService(options: { mappings?: any; sources?: any; seedSources?: SourceSeed[] } = {}) {
  const mappings = options.mappings ?? memoryRepo<any>();
  const sources = options.sources ?? memoryRepo<any>();
  for (const seed of options.seedSources ?? []) {
    void sources.save({ sourceType: 'other_external', enabled: true, supportedEntities: null, ...seed });
  }
  const live = fakeLiveRecords(mappings);
  const service = new ParentResolutionService(mappings as never, live as never);
  return { service, mappings, sources, live };
}
