import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { EntitySourceMapping, MappedEntityType } from '../integration/entities/entity-source-mapping.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { MeterStatus } from '../meter/entities/meter-status.enum';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { LOOKUP_CHUNK_SIZE } from './meter-asset-mapping.constants';
import { MappingOverrides } from './entities/meter-mapping-record.entity';
import {
  absent,
  foldReference,
  Lookup,
  MappingRow,
  MasterMeterFacts,
  PropertyFacts,
  RowFacts,
  SubMeterFacts,
  UnitFacts,
} from './meter-asset-mapping.rules';

/** The CCB records a code named: `ids` is empty for no match, more than one for an ambiguity. */
export interface CodeMatch {
  ids: number[];
}

/** The four kinds of record a register row names, each by the code column of its own table. */
export type CodedKind = 'masterMeter' | 'property' | 'subMeter' | 'unit';

/** The mapped entity type each kind of record is synchronized as. */
const ENTITY_TYPE_OF: Readonly<Record<CodedKind, MappedEntityType>> = {
  masterMeter: MappedEntityType.MASTER_METER,
  subMeter: MappedEntityType.SUB_METER,
  property: MappedEntityType.PROPERTY,
  unit: MappedEntityType.UNIT,
};

export interface ResolverContext {
  /** The meter provider the import is for: where master meters and sub meters are looked up. */
  meterSourceId: number;
  /** The master-data provider the import is for: where properties and units are looked up. */
  masterDataSourceId: number;
}

const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** A meter in a message: its entity code, else its serial number (what a person can read off the device), else its number. */
const labelOf = (meter: { masterMeterCode?: string | null; subMeterCode?: string | null; serialNumber?: string | null; id: number }): string => meter.masterMeterCode ?? meter.subMeterCode ?? meter.serialNumber ?? `#${meter.id}`;

/** A unit in a message: the code the register names it by (a unit number such as 101 repeats in every tower), else its number. */
const unitLabelOf = (unit: { unitCode?: string | null; unitNumber: string }): string => unit.unitCode ?? unit.unitNumber;

/**
 * Entity-code resolution for the meter asset mapping: turns the four codes of a register row into the CCB records they name, and loads the facts the matching rules decide on.
 *
 * A reference is a CODE of its own kind, looked up in the column of its own table and nowhere else:
 *   Master Meter Code → master_meters.master_meter_code    Property Code → properties.property_code
 *   Sub Meter Code    → sub_meters.sub_meter_code          Unit Code     → units.unit_code
 * These are the codes a provider sends (`fields.masterMeterCode` …) and a synchronization stores. A reference is NEVER read as a CCB primary key, a unit number, a serial number, the generic business code or the id a
 * provider gives the record (`entity_source_mappings.external_id`): another number that happens to look like a code must not map a meter to the wrong unit.
 *
 * The lookup stays inside the provider the register is for — a master meter and sub meter code among the records the METER provider sends, a property and unit code among the MASTER-DATA provider's — so the same
 * code in two providers can never meet. The link table (`entity_source_mappings`) is only that scope (is this record one the provider currently sends?), never what a code is matched against. A code is unique in its
 * table, so it names at most one record there; a record the provider has stopped sending, or that has been deleted, is not a match.
 *
 * The lookups are batched: a file of ten thousand rows costs a handful of `IN (...)` queries per kind of record, never one query per row.
 */
@Injectable()
export class MeterAssetResolverService {
  constructor(
    @InjectRepository(EntitySourceMapping) private readonly mappings: Repository<EntitySourceMapping>,
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
  ) {}

  /** The records of one kind whose own code column holds one of `codes`: the id and the code as stored. */
  private async codedRows(kind: CodedKind, codes: string[]): Promise<{ id: number; code: string | null }[]> {
    switch (kind) {
      case 'masterMeter':
        return (await this.masterMeters.find({ where: { masterMeterCode: In(codes) }, select: { id: true, masterMeterCode: true } })).map((r) => ({ id: r.id, code: r.masterMeterCode ?? null }));
      case 'subMeter':
        return (await this.subMeters.find({ where: { subMeterCode: In(codes) }, select: { id: true, subMeterCode: true } })).map((r) => ({ id: r.id, code: r.subMeterCode ?? null }));
      case 'property':
        return (await this.properties.find({ where: { propertyCode: In(codes) }, select: { id: true, propertyCode: true } })).map((r) => ({ id: r.id, code: r.propertyCode }));
      case 'unit':
        return (await this.units.find({ where: { unitCode: In(codes) }, select: { id: true, unitCode: true } })).map((r) => ({ id: r.id, code: r.unitCode ?? null }));
    }
  }

  /** Which of these records the provider currently sends (its link is `present`): the scope of a code lookup. */
  private async sentBy(sourceId: number, kind: CodedKind, ids: readonly number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const links = await this.mappings.find({ where: { source: { id: sourceId }, entityType: ENTITY_TYPE_OF[kind], sourceStatus: 'present', entityId: In([...ids]) }, select: { id: true, entityId: true } });
    return new Set(links.map((link) => link.entityId));
  }

  /** The records `references` name, by the code column of their own table and among the records ONE provider sends, keyed by the folded reference. */
  async resolveCodes(sourceId: number, kind: CodedKind, references: readonly string[]): Promise<Map<string, CodeMatch>> {
    const wanted = new Map<string, string>();
    for (const reference of references) wanted.set(foldReference(reference), reference);
    const found = new Map<string, CodeMatch>();
    for (const part of chunk([...wanted.values()], LOOKUP_CHUNK_SIZE)) {
      const rows = await this.codedRows(kind, part);
      const sent = await this.sentBy(sourceId, kind, rows.map((row) => row.id));
      for (const row of rows) {
        if (row.code === null || !sent.has(row.id)) continue;
        const folded = foldReference(row.code);
        if (!wanted.has(folded)) continue; // the database matched through its collation what this text does not pair with: never guessed
        const match: CodeMatch = found.get(folded) ?? { ids: [] };
        if (!match.ids.includes(row.id)) match.ids.push(row.id);
        found.set(folded, match);
      }
    }
    return found;
  }

  /** Whether a live CCB record of that kind exists — what a person's choice for a reference has to name. */
  async exists(kind: 'masterMeter' | 'property' | 'subMeter' | 'unit', id: number): Promise<boolean> {
    const repo = { masterMeter: this.masterMeters, property: this.properties, subMeter: this.subMeters, unit: this.units }[kind] as Repository<{ id: number }>;
    return repo.exist({ where: { id } });
  }

  // ── facts: what CCB holds about the records the references named ───────────────────────────────────────────────────────────────────

  private async masterFacts(ids: readonly number[]): Promise<Map<number, MasterMeterFacts>> {
    const out = new Map<number, MasterMeterFacts>();
    for (const part of chunk([...new Set(ids)], LOOKUP_CHUNK_SIZE)) {
      const rows = await this.masterMeters.find({ where: { id: In(part) }, relations: ['property'] });
      for (const m of rows) out.set(m.id, { id: m.id, label: labelOf(m), propertyId: m.property?.id ?? null, propertyName: m.property?.name ?? null, active: m.status === MeterStatus.ACTIVE });
    }
    return out;
  }

  private async propertyFacts(ids: readonly number[]): Promise<Map<number, PropertyFacts>> {
    const out = new Map<number, PropertyFacts>();
    for (const part of chunk([...new Set(ids)], LOOKUP_CHUNK_SIZE)) {
      // the master meter that stands at each property now (a property has one): what placing another one there would collide with
      const standing = new Map<number, { id: number; label: string }>();
      for (const m of await this.masterMeters.find({ where: { property: { id: In(part) } }, relations: ['property'] })) if (m.property) standing.set(m.property.id, { id: m.id, label: labelOf(m) });
      for (const p of await this.properties.find({ where: { id: In(part) } })) out.set(p.id, { id: p.id, label: p.name, masterMeter: standing.get(p.id) ?? null });
    }
    return out;
  }

  private async subMeterFacts(ids: readonly number[]): Promise<Map<number, SubMeterFacts>> {
    const out = new Map<number, SubMeterFacts>();
    for (const part of chunk([...new Set(ids)], LOOKUP_CHUNK_SIZE)) {
      const rows = await this.subMeters.find({ where: { id: In(part) }, relations: ['masterMeter', 'property'] });
      const open = await this.assignments.find({ where: { subMeter: { id: In(part) }, effectiveTo: IsNull() }, relations: ['unit', 'subMeter'] });
      const openBy = new Map(open.map((a) => [a.subMeter.id, a]));
      for (const s of rows) {
        const a = openBy.get(s.id);
        out.set(s.id, {
          id: s.id,
          label: labelOf(s),
          masterMeterId: s.masterMeter.id,
          masterMeterLabel: labelOf(s.masterMeter),
          masterMeterActive: s.masterMeter.status === MeterStatus.ACTIVE,
          propertyId: s.property?.id ?? null,
          active: s.status === MeterStatus.ACTIVE,
          openAssignment: a ? { id: a.id, unitId: a.unit.id, unitLabel: unitLabelOf(a.unit) } : null,
        });
      }
    }
    return out;
  }

  private async unitFacts(ids: readonly number[]): Promise<Map<number, UnitFacts>> {
    const out = new Map<number, UnitFacts>();
    for (const part of chunk([...new Set(ids)], LOOKUP_CHUNK_SIZE)) {
      const rows = await this.units.find({ where: { id: In(part) }, relations: ['property'] });
      const open = await this.assignments.find({ where: { unit: { id: In(part) }, effectiveTo: IsNull() }, relations: ['unit', 'subMeter'] });
      const openBy = new Map(open.map((a) => [a.unit.id, a]));
      for (const u of rows) {
        const a = openBy.get(u.id);
        out.set(u.id, {
          id: u.id,
          label: unitLabelOf(u),
          propertyId: u.property.id,
          propertyName: u.property.name,
          openAssignment: a ? { id: a.id, subMeterId: a.subMeter.id, subMeterLabel: labelOf(a.subMeter) } : null,
        });
      }
    }
    return out;
  }

  /**
   * The facts for every row: each code the row gives is looked up in the code column of its own table, then the CCB records found are loaded once. `overrides` are the records a person chose for a
   * row's references (by record key); a chosen record that no longer exists is treated as not found.
   */
  async factsFor(context: ResolverContext, rows: readonly { row: MappingRow; key: string; overrides?: MappingOverrides | null }[]): Promise<Map<string, RowFacts>> {
    const refs = (pick: (row: MappingRow) => string | null) => rows.map((r) => pick(r.row)).filter((v): v is string => v !== null);
    const [masterIds, subIds, propertyIds, unitIds] = await Promise.all([
      this.resolveCodes(context.meterSourceId, 'masterMeter', refs((r) => r.masterMeterReference)),
      this.resolveCodes(context.meterSourceId, 'subMeter', refs((r) => r.subMeterReference)),
      this.resolveCodes(context.masterDataSourceId, 'property', refs((r) => r.propertyReference)),
      this.resolveCodes(context.masterDataSourceId, 'unit', refs((r) => r.unitReference)),
    ]);
    const idsOf = (matches: Map<string, CodeMatch>, manual: (o: MappingOverrides) => number | undefined): number[] => {
      const ids = new Set<number>();
      for (const match of matches.values()) for (const id of match.ids) ids.add(id);
      for (const r of rows) {
        const chosen = r.overrides ? manual(r.overrides) : undefined;
        if (chosen !== undefined) ids.add(chosen);
      }
      return [...ids];
    };
    const [masters, subs, properties, units] = await Promise.all([
      this.masterFacts(idsOf(masterIds, (o) => o.masterMeterId)),
      this.subMeterFacts(idsOf(subIds, (o) => o.subMeterId)),
      this.propertyFacts(idsOf(propertyIds, (o) => o.propertyId)),
      this.unitFacts(idsOf(unitIds, (o) => o.unitId)),
    ]);

    const lookup = <T>(reference: string | null, matches: Map<string, CodeMatch>, loaded: Map<number, T>, manual: number | undefined): Lookup<T> => {
      if (reference === null) return absent();
      // a record a person chose stands for the reference: it is the decision, and it is only valid while the record exists
      if (manual !== undefined) {
        const entity = loaded.get(manual);
        return entity ? { state: 'found', entity, via: 'manual' } : { state: 'unmatched' };
      }
      const match = matches.get(foldReference(reference));
      if (!match) return { state: 'unmatched' };
      // a record that is gone (deleted) is not a match
      const live = match.ids.filter((id) => loaded.has(id));
      if (live.length === 0) return { state: 'unmatched' };
      if (live.length > 1) return { state: 'ambiguous', ids: live };
      return { state: 'found', entity: loaded.get(live[0]) as T, via: 'code' };
    };

    const result = new Map<string, RowFacts>();
    for (const { row, key, overrides } of rows) {
      result.set(key, {
        masterMeter: lookup(row.masterMeterReference, masterIds, masters, overrides?.masterMeterId),
        property: lookup(row.propertyReference, propertyIds, properties, overrides?.propertyId),
        subMeter: lookup(row.subMeterReference, subIds, subs, overrides?.subMeterId),
        unit: lookup(row.unitReference, unitIds, units, overrides?.unitId),
      });
    }
    return result;
  }
}
