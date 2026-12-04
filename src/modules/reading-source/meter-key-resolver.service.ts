import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MeterExternalId } from '../reading-ingestion/entities/meter-external-id.entity';
import { MeterKeyStrategy } from '../reading-ingestion/mapping/mapping.types';

export interface MeterKeyResolution {
  /** The source's identifier → the CCB sub meter's sub meter code (what the ingestion core resolves meters by). */
  map: Map<string, string>;
  /** Identifiers that match MORE than one CCB meter (a serial number reused across properties): never guessed, the row is rejected. */
  ambiguous: Set<string>;
  /** Alias strategy: the meter an identifier meant ON a given reading date (YYYY-MM-DD) — mappings open and close when a meter is replaced, and a reading belongs to the
   *  meter the identifier meant when it was taken. Undefined when no mapping covers that date (the caller falls back to `map`). */
  codeAt?: (key: string, date: string) => string | undefined;
}

/** Turns the identifier a source uses for its meters into CCB's sub meter code, per the source's meter-key strategy. An identifier nothing matches is simply
 *  left out of `map`: the row keeps its original text and the core flags it as an unknown meter (VAL-007) for review, exactly as an SFTP file would be. */
@Injectable()
export class MeterKeyResolverService {
  constructor(
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MeterExternalId) private readonly aliases: Repository<MeterExternalId>,
  ) {}

  async resolve(strategy: MeterKeyStrategy, sourceId: number, keys: string[]): Promise<MeterKeyResolution> {
    const distinct = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
    const map = new Map<string, string>();
    const ambiguous = new Set<string>();
    if (distinct.length === 0) return { map, ambiguous };

    if (strategy === 'sub_meter_code') {
      for (const key of distinct) map.set(key, key);
      return { map, ambiguous };
    }

    if (strategy === 'alias') {
      // verified mappings only (a revoked one never resolves), open or closed: a closed one still says which meter the identifier meant in its time
      const rows = await this.aliases.find({ where: { source: { id: sourceId }, externalId: In(distinct), status: 'verified' }, relations: { subMeter: true } });
      const byKey = new Map<string, MeterExternalId[]>();
      for (const row of rows) if (row.subMeter?.subMeterCode) byKey.set(row.externalId, [...(byKey.get(row.externalId) ?? []), row]);
      // an identifier whose mappings have ALL been closed (its meter was replaced or taken off): a reading that still arrives under it is the old device, still reporting. It resolves to
      // the meter the identifier LAST meant, so the reading is linked to that meter and flagged (VAL-012 replaced device / VAL-007 not mapped) instead of vanishing as "unknown".
      const lastMeant = new Map<string, string>();
      for (const [key, list] of byKey) {
        list.sort((a, b) => (b.validFrom ?? '').localeCompare(a.validFrom ?? '')); // the newest start first, "since the beginning" last
        const open = list.find((r) => r.validTo === null);
        if (open?.subMeter.subMeterCode) map.set(key, open.subMeter.subMeterCode);
        else {
          const closed = [...list].sort((a, b) => (b.validTo ?? '').localeCompare(a.validTo ?? ''))[0];
          if (closed?.subMeter.subMeterCode) lastMeant.set(key, closed.subMeter.subMeterCode);
        }
      }
      const codeAt = (key: string, date: string): string | undefined =>
        byKey.get(key)?.find((r) => (r.validFrom === null || r.validFrom <= date) && (r.validTo === null || date <= r.validTo))?.subMeter.subMeterCode ?? lastMeant.get(key);
      return { map, ambiguous, codeAt };
    }

    const column = strategy === 'serial_number' ? 'serialNumber' : 'mBusAddress';
    const rows = await this.subMeters.find({ where: { [column]: In(distinct) } as never, select: { id: true, subMeterCode: true, serialNumber: true, mBusAddress: true } });
    const byKey = new Map<string, Set<string>>();
    for (const row of rows) {
      const key = (strategy === 'serial_number' ? row.serialNumber : row.mBusAddress) ?? '';
      if (!key || !row.subMeterCode) continue;
      const set = byKey.get(key) ?? new Set<string>();
      set.add(row.subMeterCode);
      byKey.set(key, set);
    }
    for (const [key, codes] of byKey) {
      if (codes.size === 1) map.set(key, [...codes][0]);
      else ambiguous.add(key);
    }
    return { map, ambiguous };
  }
}
