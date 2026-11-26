import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { MeterExternalId } from '../reading-ingestion/entities/meter-external-id.entity';
import { Unit } from '../unit/entities/unit.entity';
import { MAPPING_STATUS } from './meter-master.constants';
import { MasterMatchingConfig, NormalizedMasterRecord } from './meter-master-mapping';
import { CcbMeter, decideMatch, MatchDecision, normalizeSerial, UnitResolution } from './meter-match';
import { applySearch, normalizeSearchTerm } from '../../common/utils/search-text.util';

const norm = (text: string): string => text.trim().toUpperCase();
const CHUNK = 800;

async function inChunks<T, R>(values: readonly T[], load: (chunk: T[]) => Promise<R[]>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < values.length; i += CHUNK) out.push(...(await load(values.slice(i, i + CHUNK))));
  return out;
}

type MatchRecord = Pick<NormalizedMasterRecord, 'externalMeterId' | 'serialNumber' | 'additionalIdentifier' | 'propertyRef' | 'unitRef'>;

/** What the matcher knows about CCB for one batch of provider records: loaded once for the whole batch (a handful of queries, not one per row). */
export interface MatchContext {
  sourceId: number;
  matching: MasterMatchingConfig;
  /** The identifiers of this source that currently have a verified, open mapping → the CCB meter. */
  mappings: Map<string, number>;
  meters: Map<number, CcbMeter>;
  /** Normalised serial number → meters. */
  serials: Map<string, number[]>;
  /** Normalised additional identifier → meters. */
  additional: Map<string, number[]>;
  /** `property|unit` (normalised) → what the reference came to. */
  units: Map<string, UnitResolution>;
}

const unitKeyOf = (propertyRef: string | null, unitRef: string | null): string => `${norm(propertyRef ?? '')}|${norm(unitRef ?? '')}`;

/**
 * Loads CCB's meters, assignments and mappings for a batch of provider records and hands each record to the pure `decideMatch`. READ-ONLY: it never writes — the
 * import and resolution services do, and only ever to `meter_external_ids` and the import tables. Nothing here creates, changes or ends a Unit-Meter assignment.
 */
@Injectable()
export class MeterMatchingService {
  constructor(
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MeterAssignment) private readonly assignments: Repository<MeterAssignment>,
    @InjectRepository(MeterExternalId) private readonly mappingRows: Repository<MeterExternalId>,
    @InjectRepository(Property) private readonly properties: Repository<Property>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
  ) {}

  async buildContext(sourceId: number, records: readonly MatchRecord[], matching: MasterMatchingConfig): Promise<MatchContext> {
    const ctx: MatchContext = { sourceId, matching, mappings: new Map(), meters: new Map(), serials: new Map(), additional: new Map(), units: new Map() };
    const meterIds = new Set<number>();
    const push = (map: Map<string, number[]>, key: string, id: number) => map.set(key, [...new Set([...(map.get(key) ?? []), id])]);

    // 1. identifiers already mapped for this source
    const externalIds = [...new Set(records.map((r) => r.externalMeterId).filter((v): v is string => !!v))];
    const open = await inChunks(externalIds, (chunk) =>
      this.mappingRows.find({ where: { source: { id: sourceId }, externalId: In(chunk), status: MAPPING_STATUS.VERIFIED, validTo: IsNull() }, relations: { subMeter: true } }),
    );
    for (const row of open) {
      ctx.mappings.set(row.externalId, row.subMeter.id);
      meterIds.add(row.subMeter.id);
    }

    // 2. serial numbers (the database compares case-insensitively; the exact rule is applied here)
    const serials = [...new Set(records.map((r) => r.serialNumber).filter((v): v is string => !!v))];
    const wanted = new Set(serials.map(normalizeSerial));
    const bySerial = await inChunks(serials, (chunk) => this.subMeters.find({ where: { serialNumber: In(chunk) }, select: { id: true, serialNumber: true } }));
    for (const m of bySerial) {
      if (m.serialNumber && wanted.has(normalizeSerial(m.serialNumber))) {
        push(ctx.serials, normalizeSerial(m.serialNumber), m.id);
        meterIds.add(m.id);
      }
    }

    // 3. the additional identifier, only when the mapping configured one
    if (matching.additionalIdentifier) {
      const column = matching.additionalIdentifier === 'business_code' ? 'businessCode' : 'mBusAddress';
      const values = [...new Set(records.map((r) => r.additionalIdentifier).filter((v): v is string => !!v))];
      const wantedValues = new Set(values.map(norm));
      const rows = await inChunks(values, (chunk) => this.subMeters.find({ where: { [column]: In(chunk) } as never, select: { id: true, businessCode: true, mBusAddress: true } }));
      for (const m of rows) {
        const value = (matching.additionalIdentifier === 'business_code' ? m.businessCode : m.mBusAddress) ?? '';
        if (value && wantedValues.has(norm(value))) {
          push(ctx.additional, norm(value), m.id);
          meterIds.add(m.id);
        }
      }
    }

    // 4. property / unit references
    const unitMeterIds = await this.resolveUnits(ctx, records);
    for (const id of unitMeterIds) meterIds.add(id);

    // 5. the meters themselves: status, open assignment, identifiers of this source
    await this.loadMeters(ctx, [...meterIds]);
    for (const resolution of ctx.units.values()) {
      if (resolution.state === 'resolved' && resolution.activeMeter) {
        const loaded = ctx.meters.get(resolution.activeMeter.id);
        if (loaded) resolution.activeMeter = loaded;
      }
    }
    return ctx;
  }

  /** Resolves each distinct (property, unit) reference to exactly one CCB unit, or says why it cannot. Returns the ids of the meters active in those units. */
  private async resolveUnits(ctx: MatchContext, records: readonly MatchRecord[]): Promise<number[]> {
    const { matching } = ctx;
    const pairs = new Map<string, { propertyRef: string | null; unitRef: string | null }>();
    for (const r of records) pairs.set(unitKeyOf(r.propertyRef, r.unitRef), { propertyRef: r.propertyRef, unitRef: r.unitRef });

    const propertyColumn = matching.propertyKey === 'property_code' ? 'code' : matching.propertyKey === 'business_code' ? 'businessCode' : 'name';
    const propertyValue = (p: Property): string => String((p as unknown as Record<string, unknown>)[propertyColumn] ?? '');
    const propertyRefs = [...new Set([...pairs.values()].map((p) => p.propertyRef).filter((v): v is string => !!v))];
    const foundProperties = await inChunks(propertyRefs, (chunk) => this.properties.find({ where: { [propertyColumn]: In(chunk) } as never }));
    const propertiesByRef = new Map<string, Property[]>();
    for (const p of foundProperties) propertiesByRef.set(norm(propertyValue(p)), [...(propertiesByRef.get(norm(propertyValue(p))) ?? []), p]);

    // the units named by a pair
    const unitsByKey = new Map<string, Unit[]>();
    if (matching.unitKey === 'business_code') {
      const refs = [...new Set([...pairs.values()].map((p) => p.unitRef).filter((v): v is string => !!v))];
      for (const u of await inChunks(refs, (chunk) => this.units.find({ where: { businessCode: In(chunk) }, relations: { property: true } }))) {
        unitsByKey.set(norm(u.businessCode ?? ''), [...(unitsByKey.get(norm(u.businessCode ?? '')) ?? []), u]);
      }
    } else {
      const propertyIds = [...new Set(foundProperties.map((p) => p.id))];
      const refs = [...new Set([...pairs.values()].map((p) => p.unitRef).filter((v): v is string => !!v))];
      if (propertyIds.length > 0 && refs.length > 0) {
        for (const u of await inChunks(refs, (chunk) => this.units.find({ where: { property: { id: In(propertyIds) }, unitNumber: In(chunk) }, relations: { property: true } }))) {
          const key = `${u.property.id}|${norm(u.unitNumber)}`;
          unitsByKey.set(key, [...(unitsByKey.get(key) ?? []), u]);
        }
      }
    }

    const resolved = new Map<string, Unit>(); // pair key → unit
    for (const [key, pair] of pairs) {
      const { propertyRef, unitRef } = pair;
      if (!propertyRef && !unitRef) {
        ctx.units.set(key, { state: 'absent' });
        continue;
      }
      if (!unitRef) {
        ctx.units.set(key, { state: 'unresolved', detail: `The record names property "${propertyRef}" but no unit.` });
        continue;
      }
      if (matching.unitKey === 'business_code') {
        const candidates = unitsByKey.get(norm(unitRef)) ?? [];
        if (candidates.length === 0) ctx.units.set(key, { state: 'unresolved', detail: `No CCB unit has business code "${unitRef}".` });
        else if (candidates.length > 1) ctx.units.set(key, { state: 'ambiguous', detail: `${candidates.length} CCB units have business code "${unitRef}".` });
        else if (propertyRef && !(propertiesByRef.get(norm(propertyRef)) ?? []).some((p) => p.id === candidates[0].property.id)) {
          ctx.units.set(key, { state: 'unresolved', detail: `Unit "${unitRef}" is in property "${candidates[0].property.name}", not "${propertyRef}".` });
        } else resolved.set(key, candidates[0]);
        continue;
      }
      if (!propertyRef) {
        ctx.units.set(key, { state: 'unresolved', detail: `The record names unit "${unitRef}" but no property, and unit numbers repeat between properties.` });
        continue;
      }
      const owners = propertiesByRef.get(norm(propertyRef)) ?? [];
      if (owners.length === 0) {
        ctx.units.set(key, { state: 'unresolved', detail: `No CCB property has ${matching.propertyKey.replace('_', ' ')} "${propertyRef}".` });
        continue;
      }
      if (owners.length > 1) {
        ctx.units.set(key, { state: 'ambiguous', detail: `${owners.length} CCB properties have ${matching.propertyKey.replace('_', ' ')} "${propertyRef}".` });
        continue;
      }
      const candidates = unitsByKey.get(`${owners[0].id}|${norm(unitRef)}`) ?? [];
      if (candidates.length === 0) ctx.units.set(key, { state: 'unresolved', detail: `Property "${owners[0].name}" has no unit "${unitRef}".` });
      else if (candidates.length > 1) ctx.units.set(key, { state: 'ambiguous', detail: `Property "${owners[0].name}" has ${candidates.length} units numbered "${unitRef}".` });
      else resolved.set(key, candidates[0]);
    }

    // the active meter of each resolved unit (a unit has at most one open assignment)
    const unitIds = [...new Set([...resolved.values()].map((u) => u.id))];
    const open = await inChunks(unitIds, (chunk) => this.assignments.find({ where: { unit: { id: In(chunk) }, effectiveTo: IsNull() }, relations: { subMeter: true, unit: true } }));
    const activeByUnit = new Map<number, number>();
    for (const a of open) activeByUnit.set(a.unit.id, a.subMeter.id);
    const meterIds: number[] = [];
    for (const [key, unit] of resolved) {
      const activeId = activeByUnit.get(unit.id);
      if (activeId !== undefined) meterIds.push(activeId);
      ctx.units.set(key, {
        state: 'resolved',
        unitId: unit.id,
        label: `${unit.unitNumber} (${unit.property.name})`,
        // a placeholder with the id; replaced by the loaded meter once the meters are read
        activeMeter: activeId !== undefined ? ({ id: activeId } as CcbMeter) : null,
      });
    }
    return meterIds;
  }

  private async loadMeters(ctx: MatchContext, ids: number[]): Promise<void> {
    if (ids.length === 0) return;
    const meters = await inChunks(ids, (chunk) => this.subMeters.find({ where: { id: In(chunk) }, select: { id: true, businessCode: true, serialNumber: true, status: true } }));
    const assignments = await inChunks(ids, (chunk) =>
      this.assignments.find({ where: { subMeter: { id: In(chunk) }, effectiveTo: IsNull() }, relations: { subMeter: true, unit: { property: true } } }),
    );
    const mapped = await inChunks(ids, (chunk) =>
      this.mappingRows.find({ where: { source: { id: ctx.sourceId }, subMeter: { id: In(chunk) }, status: MAPPING_STATUS.VERIFIED, validTo: IsNull() }, relations: { subMeter: true } }),
    );
    const assignmentByMeter = new Map(assignments.map((a) => [a.subMeter.id, a]));
    for (const m of meters) {
      const a = assignmentByMeter.get(m.id);
      ctx.meters.set(m.id, {
        id: m.id,
        businessCode: m.businessCode ?? null,
        serialNumber: m.serialNumber ?? null,
        status: m.status,
        assignment: a ? { unitId: a.unit.id, unitNumber: a.unit.unitNumber, propertyId: a.unit.property?.id ?? null, propertyName: a.unit.property?.name ?? null, effectiveFrom: a.effectiveFrom } : null,
        mappedExternalIds: mapped.filter((row) => row.subMeter.id === m.id).map((row) => row.externalId),
      });
    }
  }

  /** The decision for one record against the loaded context. */
  decide(record: MatchRecord, ctx: MatchContext): MatchDecision {
    const meterOf = (id: number | undefined): CcbMeter | null => (id === undefined ? null : (ctx.meters.get(id) ?? null));
    const existingId = record.externalMeterId ? ctx.mappings.get(record.externalMeterId) : undefined;
    const serialIds = record.serialNumber ? (ctx.serials.get(normalizeSerial(record.serialNumber)) ?? []) : [];
    const additionalIds = record.additionalIdentifier ? (ctx.additional.get(norm(record.additionalIdentifier)) ?? []) : [];
    return decideMatch({
      record,
      matching: ctx.matching,
      existingMapping: meterOf(existingId),
      serialMatches: serialIds.map(meterOf).filter((m): m is CcbMeter => !!m),
      additionalMatches: additionalIds.map(meterOf).filter((m): m is CcbMeter => !!m),
      unit: ctx.units.get(unitKeyOf(record.propertyRef, record.unitRef)) ?? { state: 'absent' },
    });
  }

  /** Remembers a mapping made during this batch, so a later record cannot claim the same meter (or identifier) again. */
  claim(ctx: MatchContext, subMeterId: number, externalId: string): void {
    ctx.mappings.set(externalId, subMeterId);
    const meter = ctx.meters.get(subMeterId);
    if (meter && !meter.mappedExternalIds.includes(externalId)) meter.mappedExternalIds.push(externalId);
  }

  /** CCB meters matching a search text (business code, serial number, M-Bus address), with where they are installed — for choosing one by hand. */
  async searchMeters(sourceId: number, search: string, limit = 20): Promise<CcbMeter[]> {
    const text = normalizeSearchTerm(search);
    if (text === null || text.length < 2) return [];
    const finder = this.subMeters.createQueryBuilder('m').select(['m.id']);
    // every word of what was typed must be found in the code, the serial number or the M-Bus address
    applySearch(finder, ['m.business_code', 'm.serial_number', 'm.m_bus_address'], text);
    const found = await finder
      .orderBy('m.business_code', 'ASC')
      .take(Math.min(limit, 50))
      .getMany();
    const ctx: MatchContext = { sourceId, matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true }, mappings: new Map(), meters: new Map(), serials: new Map(), additional: new Map(), units: new Map() };
    await this.loadMeters(ctx, found.map((m) => m.id));
    return found.map((m) => ctx.meters.get(m.id)).filter((m): m is CcbMeter => !!m);
  }

  /** Loads meters by id (for resolution and detail views). */
  async metersById(sourceId: number, ids: number[]): Promise<Map<number, CcbMeter>> {
    const ctx: MatchContext = { sourceId, matching: { propertyKey: 'property_code', unitKey: 'unit_number', unitOnly: true }, mappings: new Map(), meters: new Map(), serials: new Map(), additional: new Map(), units: new Map() };
    await this.loadMeters(ctx, ids);
    return ctx.meters;
  }
}
