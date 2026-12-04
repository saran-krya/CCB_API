/**
 * In-memory doubles for the value-mapping service's collaborators — small real data stores, not canned `jest.fn()` answers, because what the resolver does depends on relational behaviour: a word is found by
 * (source, entity type, field, word) compared WITHOUT regard to case (as the database's unique key is), a mapping is per source, and a list value can be active or not. Shared by the service's own spec and the
 * synchronization-flow spec; nothing here is used outside tests.
 */
import { Brackets } from 'typeorm';
import { ExternalValueMappingService } from '../external-value-mapping.service';

export interface LovFixture {
  category: string;
  code: string;
  label: string;
  isActive: boolean;
}

/** The meter lists as CCB seeds them (lov.service.ts), plus one INACTIVE value per list so "mapped to a value that is not active" can be exercised. */
export const LOV_FIXTURE: LovFixture[] = [
  { category: 'METER_TYPE', code: 'thermal-energy', label: 'Thermal energy', isActive: true },
  { category: 'METER_TYPE', code: 'electricity', label: 'Electricity', isActive: true },
  { category: 'METER_TYPE', code: 'water', label: 'Water', isActive: true },
  { category: 'METER_TYPE', code: 'other', label: 'Other', isActive: true },
  { category: 'METER_TYPE', code: 'chilled-water', label: 'Chilled water', isActive: false },
  ...['dn15', 'dn20', 'dn25', 'dn32', 'dn40', 'dn50', 'dn65', 'dn80', 'dn100'].map((code) => ({ category: 'METER_SIZE', code, label: code.toUpperCase(), isActive: true })),
  { category: 'METER_SIZE', code: 'dn150', label: 'DN150', isActive: false },
  { category: 'METER_COMMUNICATION_TYPE', code: 'm-bus', label: 'M-Bus', isActive: true },
  { category: 'METER_COMMUNICATION_TYPE', code: 'modbus', label: 'Modbus', isActive: true },
  { category: 'METER_COMMUNICATION_TYPE', code: 'other', label: 'Other', isActive: true },
  { category: 'METER_UNIT_OF_MEASURE', code: 'kwh', label: 'kWh', isActive: true },
  { category: 'METER_UNIT_OF_MEASURE', code: 'mwh', label: 'MWh', isActive: true },
  { category: 'METER_UNIT_OF_MEASURE', code: 'gj', label: 'GJ', isActive: true },
];

/** The LOV service over a mutable list: `findByCategory(category, includeInactive)` like the real one. */
export function fakeLov(entries: LovFixture[] = LOV_FIXTURE.map((entry) => ({ ...entry }))) {
  return {
    entries,
    findByCategory: jest.fn(async (category: string, includeInactive = false) => entries.filter((entry) => entry.category === category && (includeInactive || entry.isActive))),
  };
}

const sameValue = (actual: unknown, wanted: unknown): boolean => (typeof actual === 'string' && typeof wanted === 'string' ? actual.toLowerCase() === wanted.toLowerCase() : actual === wanted);
const matches = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, wanted]) => {
    if (wanted && typeof wanted === 'object' && !(wanted instanceof Date)) return matches(row[key] ?? {}, wanted);
    return sameValue(row[key], wanted);
  });

/** A repository over an array: find / findOne / save / create / delete by id, strings compared case-insensitively; `resolveQuery` is the one query-builder shape the resolver uses. */
export function memoryRepo<T extends { id?: number }>() {
  const rows: any[] = [];
  let nextId = 1;
  return {
    _rows: rows,
    create: jest.fn((partial: Partial<T>) => ({ ...partial })),
    save: jest.fn(async (entity: any) => {
      const now = new Date();
      if (entity.id) {
        const index = rows.findIndex((row) => row.id === entity.id);
        if (index >= 0) {
          rows[index] = { ...rows[index], ...entity, updatedAt: now };
          return rows[index];
        }
      }
      const row = { ...entity, id: entity.id ?? nextId++, createdAt: entity.createdAt ?? now, updatedAt: now };
      rows.push(row);
      return row;
    }),
    findOne: jest.fn(async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null),
    find: jest.fn(async ({ where, take }: any = {}) => rows.filter((row) => matches(row, where)).slice(0, take ?? rows.length)),
    delete: jest.fn(async ({ id }: { id: number }) => {
      const index = rows.findIndex((row) => row.id === id);
      if (index >= 0) rows.splice(index, 1);
    }),
    createQueryBuilder: jest.fn(() => {
      let base: { sourceId: number; entityType: string } = { sourceId: 0, entityType: '' };
      const pairs: Array<{ field: string; value: string }> = [];
      const qb: any = {
        where: (_expression: string, params: { sourceId: number; entityType: string }) => {
          base = params;
          return qb;
        },
        andWhere: (brackets: Brackets) => {
          const collected: Record<string, string> = {};
          const inner: any = {
            orWhere: (_expression: string, params: Record<string, string>) => {
              Object.assign(collected, params);
              return inner;
            },
          };
          (brackets as unknown as { whereFactory: (builder: unknown) => void }).whereFactory(inner);
          for (const key of Object.keys(collected).filter((name) => name.startsWith('field'))) pairs.push({ field: collected[key], value: collected[`value${key.slice('field'.length)}`] });
          return qb;
        },
        getMany: async () =>
          rows.filter((row) => row.source?.id === base.sourceId && row.entityType === base.entityType && pairs.some((pair) => row.fieldName === pair.field && sameValue(row.externalValue, pair.value))),
      };
      return qb;
    }),
  };
}

/** The REAL service over in-memory stores: one source (id 1) and a second (id 2) so "a mapping belongs to ONE source" can be shown. */
export function buildValueMappingService(lov = fakeLov()) {
  const mappings = memoryRepo<any>();
  const issues = memoryRepo<any>();
  const sources = memoryRepo<any>();
  void sources.save({ id: 1, name: 'Supabase' });
  void sources.save({ id: 2, name: 'Other source' });
  const audit = { record: jest.fn(async (..._args: any[]): Promise<void> => undefined) };
  const service = new ExternalValueMappingService(mappings as never, issues as never, sources as never, lov as never, audit as never);
  return { service, mappings, issues, sources, lov, audit };
}
