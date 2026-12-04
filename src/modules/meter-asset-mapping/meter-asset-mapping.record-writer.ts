import { ConflictException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { MappingStatus } from './meter-asset-mapping.constants';

/**
 * The record changed under the writer: somebody decided it (approved, rejected, resolved it, an import settled it) between the moment the writer read it and the moment it wrote it. It is an
 * HttpException (409) so the person who clicked is told, and it aborts the transaction it is thrown in — an assignment the writer had made for the record is rolled back with it.
 */
export class MappingChangedError extends ConflictException {
  constructor() {
    super('This mapping was changed by someone else while it was being processed. Nothing was written; open it again and look at its current state.');
  }
}

/** The relations of the entity — never part of a write (the scalar columns beside them carry the ids). */
const RELATION_PROPERTIES = ['import', 'meterSource', 'masterDataSource', 'masterMeter', 'property', 'subMeter', 'unit', 'decidedBy'] as const;

/**
 * Writes a mapping record the way a decision has to be written: a NEW record is inserted (its unique key — one record per provider row — is the guard against a second writer), and an EXISTING one is
 * updated only if its status is still what the writer read (compare-and-set). Without it, a writer holding an old copy would save that copy over a decision made meanwhile — a mapping that a person had
 * just approved set back to "open", a refusal undone — because an ordinary save writes the whole row it holds. Any other change in the meantime (a reference resolved twice) is harmless: the last write
 * wins, and both are in the audit trail.
 *
 * `expected` is the status the writer READ (null for a record that does not exist yet).
 */
export async function saveRecordIfStatus(manager: EntityManager, record: MeterMappingRecord, expected: MappingStatus | null): Promise<void> {
  const repository = manager.getRepository(MeterMappingRecord);
  if (record.id === undefined || expected === null) {
    await repository.save(record);
    return;
  }
  const columns: Record<string, unknown> = { ...record };
  for (const key of ['id', 'createdAt', 'updatedAt', ...RELATION_PROPERTIES]) delete columns[key];
  const result = await repository.update({ id: record.id, status: expected }, columns);
  if (result.affected !== 1) throw new MappingChangedError();
}
