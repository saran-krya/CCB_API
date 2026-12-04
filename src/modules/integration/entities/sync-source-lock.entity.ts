import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * Phase 2's real, atomic "one sync running per source" guard — see `SyncOrchestratorService.claimSourceLock`/
 * `releaseSourceLock`. An earlier version relied on a plain `findOne` for a RUNNING `SyncExecution` row
 * followed by a separate `save()` of a new one: a non-atomic check-then-insert that two genuinely concurrent
 * `runSync` calls (two admin clicks, a manual trigger racing the scheduler's own tick, or two horizontally-
 * scaled instances both finding the same source due at the same minute) could both pass, each going on to
 * create real, duplicate CCB business-entity rows for the same external records before either one's
 * `EntitySourceMapping` insert (the only thing with a DB-level uniqueness guarantee) ever ran.
 *
 * `sourceId` is the primary key (not a separate auto-increment id): at most one row can ever exist per
 * source, by construction, and claiming the lock is a single `INSERT` whose success or
 * `ER_DUP_ENTRY` failure IS the atomic decision — no separate read-then-write.
 *
 * A run that is alive keeps `heartbeatAt` fresh; a lock whose heartbeat has stopped is abandoned (the process that held it died) and may be taken over — after minutes, not after the hour a fixed
 * `lockedAt` age needed. The takeover marks the execution that was running as failed ("interrupted"), so it never stays "running" for ever.
 */
@Entity('sync_source_locks')
export class SyncSourceLock {
  @PrimaryColumn({ name: 'source_id' })
  sourceId!: number;

  /** When this lock was claimed (or last reclaimed from a stale holder). */
  @Column({ name: 'locked_at', type: 'datetime', precision: 6 })
  lockedAt!: Date;

  /** The last moment the holder said it was still working. NULL on a lock written before heartbeats existed: `lockedAt` then stands in for it. */
  @Column({ name: 'heartbeat_at', type: 'datetime', precision: 6, nullable: true })
  heartbeatAt!: Date | null;

  /** The execution that holds the lock, once it exists (set right after the execution row is created). */
  @Column({ name: 'execution_id', type: 'int', nullable: true })
  executionId!: number | null;

  /** Which process holds it (host and process id), for the diagnosis of a stuck lock. */
  @Column({ name: 'owner', type: 'varchar', length: 80, nullable: true })
  owner!: string | null;
}
