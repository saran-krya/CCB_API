/** Shared vocabulary of the source-independent reading ingestion: sources, runs, batches, conflicts. */

export const LEGACY_SFTP_SOURCE_CODE = 'legacy-sftp';
/** What the original environment-configured SFTP ingestion is called (also for the readings that predate source registration). */
export const LEGACY_SFTP_SOURCE_NAME = 'SFTP (legacy)';

export enum ScheduleType {
  /** Only runs when an administrator starts it. */
  MANUAL = 'manual',
  /** Every `scheduleValue` minutes. */
  INTERVAL = 'interval',
  /** A 5-field cron expression in `scheduleValue`, evaluated in the source's time zone. */
  CRON = 'cron',
  /** The source pushes (webhook): nothing is polled. */
  PUSH = 'push',
  /** A long-lived subscription run by the separate worker process (MQTT). */
  STREAM = 'stream',
}

export enum PausedReason {
  MANUAL = 'manual',
  /** The source refused our credentials. Never retried automatically (it can lock the account): an administrator tests the connection and resumes. */
  AUTH_FAILURE = 'auth_failure',
  /** Too many failed runs in a row. */
  CIRCUIT_BREAKER = 'circuit_breaker',
}

export enum SourceHealth {
  /** Never ran yet. */
  IDLE = 'idle',
  HEALTHY = 'healthy',
  /** The last run failed, but the circuit is still closed. */
  DEGRADED = 'degraded',
  /** The last success is older than the expected delivery cadence says it should be. */
  STALE = 'stale',
  /** The circuit breaker opened. */
  DOWN = 'down',
  NEEDS_ATTENTION = 'needs_attention',
  PAUSED = 'paused',
  DISABLED = 'disabled',
}

export enum RunTrigger {
  SCHEDULED = 'scheduled',
  MANUAL = 'manual',
  PUSH = 'push',
  STREAM = 'stream',
}

export enum RunStatus {
  RUNNING = 'running',
  SUCCEEDED = 'succeeded',
  PARTIALLY_FAILED = 'partially_failed',
  FAILED = 'failed',
  /** The source could not be reached at all (nothing was fetched). */
  UNREACHABLE = 'unreachable',
  AUTH_FAILED = 'auth_failed',
  /** Another run of this source held the lock. */
  BUSY = 'busy',
}

export enum BatchStatus {
  RECEIVED = 'received',
  PROCESSED = 'processed',
  /** Processed, but some rows were rejected or conflicted. */
  PARTIAL = 'partial',
  FAILED = 'failed',
}

export enum ConflictStatus {
  OPEN = 'open',
  /** Reviewed: the stored reading stays. */
  KEPT_EXISTING = 'kept_existing',
  /** Reviewed: the stored reading was corrected to the incoming value (through the normal correction path, audited). */
  USED_INCOMING = 'used_incoming',
}

export const ADAPTER_KEYS = { SFTP: 'sftp', REST_PULL: 'rest_pull', WEBHOOK: 'webhook', MQTT: 'mqtt' } as const;

/** How a failure is treated by the runner. */
export type ErrorKind = 'transient' | 'auth' | 'permanent' | 'config';

export interface RetryPolicy {
  /** Attempts inside ONE run for a transient failure (the first try included). */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 30_000 };
export const DEFAULT_BREAKER_THRESHOLD = 5;

/** One host an administrator approved for a source although it sits on a private / LAN address. Exact host (or IP) only — never a pattern. */
export interface AllowlistEntry {
  host: string;
  port?: number;
  note?: string;
  approvedBy?: number | null;
  approvedAt?: string;
}

export interface ExpectationConfig {
  /** `none`: no expectation. `file_per_dtu`: one file per registered DTU (the SFTP rule). `all_mapped_meters`: every active mapped meter should report each day. */
  type: 'none' | 'file_per_dtu' | 'all_mapped_meters';
  /** `HH:mm` in the source's zone after which a missing delivery counts as missing. */
  cutoffTime?: string;
  /** Limit `all_mapped_meters` to these communities / properties (empty = every meter). */
  communityIds?: number[];
  propertyIds?: number[];
  /** Hours without a successful delivery after which the source is called stale (default: derived from the schedule). */
  staleAfterHours?: number;
}
