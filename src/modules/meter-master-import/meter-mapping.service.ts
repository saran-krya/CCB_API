import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, IsNull, Repository } from 'typeorm';
import { todayInBusinessZone } from '../../common/utils/business-date.util';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MeterExternalId } from '../reading-ingestion/entities/meter-external-id.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { MAPPING_STATUS } from './meter-master.constants';

export interface MapInput {
  sourceId: number;
  subMeterId: number;
  externalId: string;
  /** The first day the mapping applies (CCB's own assignment start when known); null = since the beginning. */
  validFrom: string | null;
  method: string;
  importId: number | null;
  recordId: number | null;
  userId: number | null;
  note?: string | null;
  /** Replace the identifier's current mapping to ANOTHER meter (or the meter's current identifier): the old row is CLOSED, never changed otherwise or deleted. */
  supersede?: { closeOn?: string };
}

export interface MapResult {
  mapping: MeterExternalId;
  /** False when an identical open mapping already existed (nothing was written). */
  created: boolean;
  /** The mapping that was closed to make room, if any. */
  closed: MeterExternalId[];
}

const isDuplicateKey = (err: unknown): boolean => /ER_DUP_ENTRY|Duplicate entry/i.test(err instanceof Error ? `${(err as { code?: string }).code ?? ''} ${err.message}` : String(err));

/**
 * The ONLY writer of identifier mappings for the master import: it creates a verified mapping, closes one that is being replaced, and keeps mappings in line with
 * the Unit-Meter assignment history. A mapping row is never overwritten or deleted — a replaced mapping gets its `valid_to` and stays, so every reading ever received
 * can be traced to the meter it was attributed to. Idempotent: mapping the same identifier to the same meter again writes nothing.
 */
@Injectable()
export class MeterMappingService {
  constructor(
    @InjectRepository(MeterExternalId) private readonly rows: Repository<MeterExternalId>,
    private readonly dataSource: DataSource,
  ) {}

  async map(input: MapInput): Promise<MapResult> {
    return this.dataSource.transaction(async (m) => {
      const repo = m.getRepository(MeterExternalId);
      // serialise concurrent imports / resolutions of the same identifier
      await m.query('SELECT id FROM meter_external_ids WHERE source_id = ? AND external_id = ? FOR UPDATE', [input.sourceId, input.externalId]);

      const existing = await repo.find({ where: { source: { id: input.sourceId }, externalId: input.externalId }, relations: { subMeter: true } });
      const open = existing.find((r) => r.status === MAPPING_STATUS.VERIFIED && r.validTo === null);
      const closed: MeterExternalId[] = [];
      if (open) {
        if (open.subMeter.id === input.subMeterId) return { mapping: open, created: false, closed };
        if (!input.supersede) throw new ConflictException(`"${input.externalId}" is already mapped to another CCB meter. Replacing it needs an explicit decision.`);
        closed.push(await this.close(repo, open, input.supersede.closeOn ?? input.validFrom ?? todayInBusinessZone()));
      }

      // a meter takes one open identifier from a source: another one must be replaced on purpose too
      const sameMeter = await repo.find({ where: { source: { id: input.sourceId }, subMeter: { id: input.subMeterId }, status: MAPPING_STATUS.VERIFIED, validTo: IsNull() }, relations: { subMeter: true } });
      for (const other of sameMeter.filter((r) => r.externalId !== input.externalId)) {
        if (!input.supersede) throw new ConflictException(`This CCB meter is already mapped from this source as "${other.externalId}".`);
        closed.push(await this.close(repo, other, input.supersede.closeOn ?? input.validFrom ?? todayInBusinessZone()));
      }

      const build = (validFrom: string | null) =>
        repo.create({
          source: { id: input.sourceId } as ReadingSource,
          subMeter: { id: input.subMeterId } as SubMeter,
          externalId: input.externalId,
          status: MAPPING_STATUS.VERIFIED,
          method: input.method,
          validFrom,
          validTo: null,
          verifiedAt: new Date(),
          verifiedBy: input.userId,
          importId: input.importId,
          recordId: input.recordId,
          note: input.note?.slice(0, 255) ?? null,
          createdBy: input.userId,
        });
      try {
        return { mapping: await repo.save(build(input.validFrom)), created: true, closed };
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        // a closed or revoked row already starts on that day: history is not overwritten — the new mapping starts today
        const today = todayInBusinessZone();
        if (input.validFrom === today) throw new ConflictException(`"${input.externalId}" already has a mapping that starts on ${today}.`);
        return { mapping: await repo.save(build(today)), created: true, closed };
      }
    });
  }

  private close(repo: Repository<MeterExternalId>, row: MeterExternalId, closeOn: string): Promise<MeterExternalId> {
    row.validTo = row.validFrom && closeOn < row.validFrom ? row.validFrom : closeOn;
    return repo.save(row);
  }

  /**
   * Keeps the mappings in line with the Unit-Meter assignment history (Engine 2): a meter that has NO open assignment any more — it was replaced or taken off its unit —
   * has its open mappings closed on the day its last assignment ended. Only `valid_to` is set (never cleared, never changed once set); the row stays. A mapping made after
   * the last assignment ended (by hand, for a meter that is not installed) is left alone. Returns how many mappings were closed.
   */
  async closeEndedMappings(sourceId?: number): Promise<number> {
    const result = (await this.rows.query(
      `UPDATE meter_external_ids e
         JOIN (SELECT a.sub_meter_id, MAX(a.effective_to) AS last_end
                 FROM meter_assignments a
                WHERE a.deleted_at IS NULL
                GROUP BY a.sub_meter_id
               HAVING SUM(a.effective_to IS NULL) = 0) x ON x.sub_meter_id = e.sub_meter_id
          SET e.valid_to = x.last_end
        WHERE e.status = ? AND e.valid_to IS NULL AND (e.valid_from IS NULL OR e.valid_from <= x.last_end)
          ${sourceId !== undefined ? 'AND e.source_id = ?' : ''}`,
      sourceId !== undefined ? [MAPPING_STATUS.VERIFIED, sourceId] : [MAPPING_STATUS.VERIFIED],
    )) as { affectedRows?: number };
    return Number(result.affectedRows ?? 0);
  }
}
