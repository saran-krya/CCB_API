import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { IntegrationSource } from '../entities/integration-source.entity';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncFailedRecord } from '../entities/sync-failed-record.entity';

export interface FailureInput {
  sourceId: number;
  entityType: MappedEntityType;
  externalId: string;
  externalUpdatedAt: Date | null;
  message: string;
  retryable: boolean;
  executionId: number | null;
  /** Why, when the failure is a reference to the record's parent in the same source (`parent_not_synced`, `parent_ambiguous`, `parent_gone`, `missing_reference`): structure for the screens. Absent for every other failure. */
  failureKind?: string | null;
  parentEntityType?: string | null;
  parentExternalId?: string | null;
}

/**
 * The retry queue (see `SyncFailedRecord`): which external records are NOT in CCB because processing them failed. The engine records a failure here, clears it when the record is later processed, and asks it
 * where an incremental fetch must start so that no failed record is ever stepped past.
 */
@Injectable()
export class SyncFailedRecordService {
  constructor(@InjectRepository(SyncFailedRecord) private readonly failed: Repository<SyncFailedRecord>) {}

  /** One row per (source, entity type, external id): a record that keeps failing is one row with a growing attempt count. */
  async recordFailure(input: FailureInput): Promise<void> {
    const now = new Date();
    const existing = await this.failed.findOne({ where: { source: { id: input.sourceId }, entityType: input.entityType, externalId: input.externalId } });
    if (existing) {
      existing.attempts += 1;
      existing.errorMessage = input.message.slice(0, 500);
      existing.retryable = input.retryable;
      existing.lastFailedAt = now;
      existing.lastExecutionId = input.executionId;
      // the reason as of THIS failure: a record that failed for its parent and now fails for another reason is no longer waiting for one
      existing.failureKind = input.failureKind ?? null;
      existing.parentEntityType = input.parentEntityType ?? null;
      existing.parentExternalId = input.parentExternalId ? input.parentExternalId.slice(0, 150) : null;
      // The record's change time can move forward while it keeps failing; the OLDEST one is what an incremental fetch must reach back to, so keep the earliest known.
      if (input.externalUpdatedAt && (!existing.externalUpdatedAt || input.externalUpdatedAt < existing.externalUpdatedAt)) existing.externalUpdatedAt = input.externalUpdatedAt;
      await this.failed.save(existing);
      return;
    }
    await this.failed.save(
      this.failed.create({
        source: { id: input.sourceId } as IntegrationSource,
        entityType: input.entityType,
        externalId: input.externalId,
        externalUpdatedAt: input.externalUpdatedAt,
        errorMessage: input.message.slice(0, 500),
        retryable: input.retryable,
        attempts: 1,
        firstFailedAt: now,
        lastFailedAt: now,
        lastExecutionId: input.executionId,
        failureKind: input.failureKind ?? null,
        parentEntityType: input.parentEntityType ?? null,
        parentExternalId: input.parentExternalId ? input.parentExternalId.slice(0, 150) : null,
      }),
    );
  }

  /** The record is in CCB now (created, updated, adopted, unchanged): it is no longer failed. */
  async clear(sourceId: number, entityType: MappedEntityType, externalId: string): Promise<void> {
    await this.failed
      .createQueryBuilder()
      .delete()
      .from(SyncFailedRecord)
      .where('source_id = :sourceId AND entity_type = :entityType AND external_id = :externalId', { sourceId, entityType, externalId })
      .execute();
  }

  /**
   * Where an incremental fetch of `entityType` must start so that no failed record is stepped past: the earliest change time among the source's RETRYABLE failures for it. `fullFetchNeeded` when a failed
   * record has no change time at all (the source never said when it changed, so no point in time can bound it): the entity is then read in full.
   */
  async retryFloor(sourceId: number, entityType: MappedEntityType): Promise<{ since: Date | null; fullFetchNeeded: boolean }> {
    const rows = await this.failed
      .createQueryBuilder('f')
      .select('MIN(f.externalUpdatedAt)', 'since')
      .addSelect('SUM(CASE WHEN f.externalUpdatedAt IS NULL THEN 1 ELSE 0 END)', 'withoutTime')
      .addSelect('COUNT(*)', 'total')
      .where('f.source = :sourceId AND f.entityType = :entityType AND f.retryable = 1', { sourceId, entityType })
      .getRawOne<{ since: Date | string | null; withoutTime: string | null; total: string }>();
    if (!rows || Number(rows.total) === 0) return { since: null, fullFetchNeeded: false };
    return { since: rows.since ? new Date(rows.since) : null, fullFetchNeeded: Number(rows.withoutTime ?? 0) > 0 };
  }

  /** The failed records of a source, newest failure first. */
  async list(sourceId: number, options: { entityType?: MappedEntityType; retryable?: boolean; limit?: number } = {}): Promise<SyncFailedRecord[]> {
    const qb = this.failed.createQueryBuilder('f').where('f.source = :sourceId', { sourceId }).orderBy('f.lastFailedAt', 'DESC').take(Math.min(options.limit ?? 200, 500));
    if (options.entityType) qb.andWhere('f.entityType = :entityType', { entityType: options.entityType });
    if (options.retryable !== undefined) qb.andWhere('f.retryable = :retryable', { retryable: options.retryable ? 1 : 0 });
    return qb.getMany();
  }

  async countBySource(sourceId: number): Promise<{ total: number; retryable: number }> {
    const row = await this.failed
      .createQueryBuilder('f')
      .select('COUNT(*)', 'total')
      .addSelect('SUM(CASE WHEN f.retryable = 1 THEN 1 ELSE 0 END)', 'retryable')
      .where('f.source = :sourceId', { sourceId })
      .getRawOne<{ total: string; retryable: string | null }>();
    return { total: Number(row?.total ?? 0), retryable: Number(row?.retryable ?? 0) };
  }

  /** An administrator accepts that a record will not be synchronized (its data or the mapping cannot be fixed): it leaves the queue. */
  async dismiss(sourceId: number, id: number): Promise<SyncFailedRecord> {
    const row = await this.failed.findOne({ where: { id, source: { id: sourceId } } });
    if (!row) throw new NotFoundException('Failed record not found');
    await this.failed.delete({ id });
    return row;
  }
}
