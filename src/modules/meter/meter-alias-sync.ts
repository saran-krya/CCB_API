import { BadRequestException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { AuditService } from '../../audit/audit.service';

/** One identifier a person gives for the NEW meter of a replacement, at one reading source. */
export interface NewMeterIdentifier {
  sourceId: number;
  externalId: string;
}

export interface AliasSyncResult {
  /** The identifiers the sources used for the OLD meter, closed on the replacement date. */
  closed: Array<{ sourceId: number; externalId: string; mappingId: number }>;
  /** The new meter's identifiers mapped now (given with the replacement, or already open at that source). */
  mapped: Array<{ sourceId: number; externalId: string; mappingId: number }>;
  /** Sources that have no identifier for the new meter yet: a pending task each (see meter_replacement_mappings), readings under the new device's id are unlinked until it is mapped. */
  pending: Array<{ sourceId: number; oldExternalId: string; replacementMappingId: number }>;
}

interface OpenAlias {
  id: number;
  source_id: number;
  external_id: string;
  valid_from: string | null;
}

/**
 * Keeps the identifiers reading sources use for meters (`meter_external_ids`) in line with a meter REPLACEMENT — inside the replacement's own transaction, so the assignment history and
 * the identifier history can never disagree:
 *
 *   1. every open, verified identifier of the OLD meter is closed on the replacement date (`valid_to` = that day; never before its own start, never deleted);
 *   2. for each source the old meter was known to, a `meter_replacement_mappings` task records that the NEW meter needs its own identifier there — `pending` until somebody maps it;
 *   3. an identifier given with the replacement for the new meter is mapped at once (valid from the replacement date), and a source where the new meter already has an open
 *      identifier needs no task.
 *
 * It never guesses an identifier, never takes one that another meter holds, and writes nothing about the readings: readings already received are re-evaluated later, on request
 * (ReadingReevaluationService), against the mappings as they are then.
 */
export async function syncAliasesOnReplacement(
  m: EntityManager,
  audit: AuditService,
  input: { oldMeterId: number; newMeterId: number; replacementDate: string; newIdentifiers?: readonly NewMeterIdentifier[]; actorId?: number },
): Promise<AliasSyncResult> {
  const { oldMeterId, newMeterId, replacementDate, actorId } = input;
  const result: AliasSyncResult = { closed: [], mapped: [], pending: [] };

  const supplied = new Map<number, string>();
  for (const id of input.newIdentifiers ?? []) {
    const externalId = (id.externalId ?? '').trim();
    if (!externalId || externalId.length > 100) throw new BadRequestException('A new-device identifier must be 1 to 100 characters.');
    if (supplied.has(id.sourceId)) throw new BadRequestException(`Source ${id.sourceId} is named twice: a meter takes ONE identifier from a source.`);
    supplied.set(id.sourceId, externalId);
  }

  // the old meter's open identifiers, locked for the rest of the transaction
  const open: OpenAlias[] = await m.query(
    "SELECT id, source_id, external_id, DATE_FORMAT(valid_from, '%Y-%m-%d') AS valid_from FROM meter_external_ids WHERE sub_meter_id = ? AND status = 'verified' AND valid_to IS NULL ORDER BY id FOR UPDATE",
    [oldMeterId],
  );

  // an identifier given for the new meter must not already belong to ANOTHER meter at that source
  for (const [sourceId, externalId] of supplied) {
    const sources: Array<{ id: number }> = await m.query('SELECT id FROM reading_sources WHERE id = ?', [sourceId]);
    if (sources.length === 0) throw new BadRequestException(`Reading source ${sourceId} does not exist.`);
    const taken: Array<{ sub_meter_id: number }> = await m.query(
      "SELECT sub_meter_id FROM meter_external_ids WHERE source_id = ? AND external_id = ? AND status = 'verified' AND valid_to IS NULL AND sub_meter_id NOT IN (?, ?) LIMIT 1",
      [sourceId, externalId, oldMeterId, newMeterId],
    );
    if (taken.length > 0) throw new BadRequestException(`"${externalId}" is already mapped to another CCB meter at source ${sourceId}: a replacement never takes an identifier another meter holds.`);
  }

  // 1 + 2: close the old identifiers, one task per source
  for (const alias of open) {
    const closeOn = alias.valid_from && replacementDate < alias.valid_from ? alias.valid_from : replacementDate;
    await m.query('UPDATE meter_external_ids SET valid_to = ? WHERE id = ? AND valid_to IS NULL', [closeOn, alias.id]);
    result.closed.push({ sourceId: Number(alias.source_id), externalId: alias.external_id, mappingId: Number(alias.id) });
    await audit.record(
      {
        moduleName: AUDIT_MODULE.READING_SOURCE,
        entityId: Number(alias.source_id),
        action: READING_SOURCE_AUDIT_ACTION.ALIAS_CLOSE,
        newValue: { externalId: alias.external_id, subMeterId: oldMeterId, validTo: closeOn, reason: `meter replaced by sub meter ${newMeterId} on ${replacementDate}` },
        performedBy: actorId,
      },
      m,
    );
    const inserted = await m.query(
      `INSERT IGNORE INTO meter_replacement_mappings (source_id, old_sub_meter_id, new_sub_meter_id, old_external_id, closed_mapping_id, replacement_date, status, created_by_id)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      [alias.source_id, oldMeterId, newMeterId, alias.external_id, alias.id, replacementDate, actorId ?? null],
    );
    const rows: Array<{ id: number }> = await m.query(
      'SELECT id FROM meter_replacement_mappings WHERE source_id = ? AND old_sub_meter_id = ? AND new_sub_meter_id = ? AND replacement_date = ?',
      [alias.source_id, oldMeterId, newMeterId, replacementDate],
    );
    void inserted;
    result.pending.push({ sourceId: Number(alias.source_id), oldExternalId: alias.external_id, replacementMappingId: Number(rows[0]?.id) });
  }

  // 3: the new meter's identifiers — given now, or already open at the source
  const mapNewMeter = async (sourceId: number, externalId: string, method: string): Promise<number> => {
    const inserted = await m.query(
      `INSERT INTO meter_external_ids (source_id, sub_meter_id, external_id, status, method, valid_from, valid_to, verified_at, verified_by, note, created_by)
       VALUES (?, ?, ?, 'verified', ?, ?, NULL, NOW(6), ?, ?, ?)`,
      [sourceId, newMeterId, externalId, method, replacementDate, actorId ?? null, `Replaces sub meter ${oldMeterId} on ${replacementDate}`, actorId ?? null],
    ).catch((err: unknown) => {
      if (err instanceof Error && /duplicate entry/i.test(err.message)) {
        throw new BadRequestException(`"${externalId}" already has a mapping at source ${sourceId} that starts on ${replacementDate}. Map the new device from the replacement's pending list instead.`);
      }
      throw err;
    });
    return Number(inserted.insertId);
  };

  for (const pending of [...result.pending]) {
    const givenId = supplied.get(pending.sourceId);
    let mappingId: number | null = null;
    let externalId: string | null = null;
    if (givenId) {
      mappingId = await mapNewMeter(pending.sourceId, givenId, 'replacement');
      externalId = givenId;
      supplied.delete(pending.sourceId);
    } else {
      const existing: Array<{ id: number; external_id: string }> = await m.query(
        "SELECT id, external_id FROM meter_external_ids WHERE sub_meter_id = ? AND source_id = ? AND status = 'verified' AND valid_to IS NULL LIMIT 1",
        [newMeterId, pending.sourceId],
      );
      if (existing[0]) {
        mappingId = Number(existing[0].id);
        externalId = existing[0].external_id;
      }
    }
    if (mappingId !== null && externalId !== null) {
      await m.query("UPDATE meter_replacement_mappings SET status = 'mapped', new_external_id = ?, new_mapping_id = ?, resolved_by_id = ?, resolved_at = NOW(6) WHERE id = ?", [
        externalId,
        mappingId,
        actorId ?? null,
        pending.replacementMappingId,
      ]);
      result.mapped.push({ sourceId: pending.sourceId, externalId, mappingId });
      result.pending.splice(result.pending.indexOf(pending), 1);
      await audit.record(
        { moduleName: AUDIT_MODULE.READING_SOURCE, entityId: pending.sourceId, action: READING_SOURCE_AUDIT_ACTION.REPLACEMENT_MAP, newValue: { externalId, subMeterId: newMeterId, validFrom: replacementDate, replacesSubMeterId: oldMeterId }, performedBy: actorId },
        m,
      );
    }
  }

  // identifiers given for sources where the old meter had none: still mapped (the person said so), no task needed
  for (const [sourceId, externalId] of supplied) {
    const mappingId = await mapNewMeter(sourceId, externalId, 'replacement');
    result.mapped.push({ sourceId, externalId, mappingId });
    await audit.record(
      { moduleName: AUDIT_MODULE.READING_SOURCE, entityId: sourceId, action: READING_SOURCE_AUDIT_ACTION.REPLACEMENT_MAP, newValue: { externalId, subMeterId: newMeterId, validFrom: replacementDate, replacesSubMeterId: oldMeterId }, performedBy: actorId },
      m,
    );
  }
  return result;
}
