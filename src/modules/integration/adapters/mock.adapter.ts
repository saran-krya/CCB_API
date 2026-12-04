import { Injectable } from '@nestjs/common';
import { FetchPageParams, FetchPageResult, NormalizedExternalRecord, ProviderAdapter } from './provider-adapter.interface';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { PARENT_ENTITY_TYPE } from '../integration.constants';

export interface MockAdapterConfig {
  /** How many fake records exist for EACH entity type requested. Default 10. */
  mockRecordCount?: number;
  /** A fixed 0-based epoch (ms) every record's synthetic `externalUpdatedAt` counts up from, one second per
   *  index — lets a test compute an exact `updatedSince` cutoff deterministically instead of depending on
   *  wall-clock time. Default 1700000000000. */
  mockBaseTimestampMs?: number;
  /** External ids (e.g. "units-3") that come back with an EMPTY `fields` object — exercises real validation
   *  failure (missing required fields) rather than a fabricated adapter-level error. */
  mockInvalidExternalIds?: string[];
  /** External ids that come back with `parentExternalId` pointing at a parent that does not exist in this
   *  mock dataset at all — exercises "parent reference not yet synced" rejection. */
  mockOrphanExternalIds?: string[];
  /** Per entity type record count, overriding `mockRecordCount` for that type (e.g. { master_meters: 3 }). */
  mockEntityCounts?: Partial<Record<MappedEntityType, number>>;
  /** When true every record's parent is spread round-robin over the parent type's records (`properties-0`, `properties-1` ...) instead of all pointing at `<parent>-0`. */
  mockSpreadParents?: boolean;
}

/**
 * The "controlled mock adapter" Phase 2's own spec explicitly sanctions ("implement and test the generic
 * framework using controlled mock adapters, clearly documenting what remains unverified"). Fully
 * deterministic — no `Math.random()`, no wall-clock dependency beyond `mockBaseTimestampMs` — so the same
 * config always produces the same dataset, run after run, which is what makes "fetch it twice, assert no
 * duplicate CCB records" and "fetch only what changed since X" actually testable.
 *
 * Never performs network I/O. Selected by `SyncOrchestratorService` only for the test source (`sourceType: test_mock`, which is bound BY ITS TYPE to the internal mock provider profile — never listed in
 * the catalog, never chosen by a provider key), so a live installation can never accidentally end up "syncing" against fabricated data.
 */
/** How many records the PARENT type of `entityType` has in the mock dataset (the round-robin spread's modulus). */
function parentTypeCount(entityType: MappedEntityType, config: MockAdapterConfig): number {
  const parentType = PARENT_ENTITY_TYPE[entityType];
  if (!parentType) return 1;
  return Math.max(1, config.mockEntityCounts?.[parentType] ?? config.mockRecordCount ?? 10);
}

@Injectable()
export class MockAdapter implements ProviderAdapter {
  readonly supportsIncremental = true;
  readonly supportsWebhook = true;

  async fetchPage(params: FetchPageParams): Promise<FetchPageResult> {
    const config = params.authConfig as MockAdapterConfig;
    const all = this.buildDataset(params.entityType, config);
    const filtered = params.updatedSince
      ? all.filter((record) => (record.externalUpdatedAt?.getTime() ?? 0) >= params.updatedSince!.getTime())
      : all;

    const startIndex = params.cursor ? Number.parseInt(params.cursor, 10) : 0;
    const page = filtered.slice(startIndex, startIndex + params.pageSize);
    const nextIndex = startIndex + page.length;
    return {
      records: page,
      nextCursor: nextIndex < filtered.length ? String(nextIndex) : null,
      hasMore: nextIndex < filtered.length,
    };
  }

  normalizeWebhookPayload(_entityType: MappedEntityType, payload: Record<string, unknown>): NormalizedExternalRecord {
    if (typeof payload.id !== 'string' && typeof payload.id !== 'number') {
      throw new Error('Mock webhook payload is missing a string/number "id".');
    }
    if (typeof payload.fields !== 'object' || payload.fields === null) {
      throw new Error('Mock webhook payload is missing a "fields" object.');
    }
    return {
      externalId: String(payload.id),
      externalUpdatedAt: typeof payload.updatedAt === 'string' ? new Date(payload.updatedAt) : undefined,
      fields: payload.fields as Record<string, unknown>,
      parentExternalId: payload.parentId != null ? String(payload.parentId) : undefined,
    };
  }

  private buildDataset(entityType: MappedEntityType, config: MockAdapterConfig): NormalizedExternalRecord[] {
    const count = config.mockEntityCounts?.[entityType] ?? config.mockRecordCount ?? 10;
    const parentCount = parentTypeCount(entityType, config);
    const baseMs = config.mockBaseTimestampMs ?? 1700000000000;
    const invalid = new Set(config.mockInvalidExternalIds ?? []);
    const orphan = new Set(config.mockOrphanExternalIds ?? []);
    const parentType = PARENT_ENTITY_TYPE[entityType];

    const records: NormalizedExternalRecord[] = [];
    for (let i = 0; i < count; i++) {
      const externalId = `${entityType}-${i}`;
      const fields = invalid.has(externalId) ? {} : this.fieldsFor(entityType, i);
      const parentExternalId = parentType
        ? orphan.has(externalId)
          ? `${parentType}-nonexistent`
          : `${parentType}-${config.mockSpreadParents ? i % parentCount : 0}`
        : undefined;
      records.push({
        externalId,
        externalUpdatedAt: new Date(baseMs + i * 1000),
        fields,
        parentExternalId,
      });
    }
    return records;
  }

  private fieldsFor(entityType: MappedEntityType, index: number): Record<string, unknown> {
    const label = `Mock ${entityType} ${index}`;
    const code = `MOCK-${entityType.slice(0, 3).toUpperCase()}-${index}`;
    switch (entityType) {
      case MappedEntityType.UNIT:
        return { unitNumber: `U-${index}`, floorNumber: (index % 10) + 1, unitType: 'apartment', bedrooms: 2, bathrooms: 2 };
      case MappedEntityType.MASTER_METER:
        return { serialNumber: `MOCK-MM-SN-${index}`, meterMake: 'MockMake', meterModel: 'MM-1', meterType: 'thermal-energy' };
      case MappedEntityType.SUB_METER:
        return { serialNumber: `MOCK-SM-SN-${index}`, meterMake: 'MockMake', meterModel: 'SM-1', meterType: 'thermal-energy', communicationType: 'm-bus', floor: (index % 10) + 1 };
      case MappedEntityType.PROPERTY:
        return { name: label, propertyCode: code, description: `Deterministic mock ${entityType} record #${index}` };
      default:
        return { name: label, communityCode: code, description: `Deterministic mock ${entityType} record #${index}` };
    }
  }
}
