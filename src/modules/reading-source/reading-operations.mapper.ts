import { SourceHealth } from '../reading-ingestion/reading-source.constants';
import { ReadingSourceView } from './reading-source.service';

/** What one source looks like to a BUSINESS user of "Meter Reading Operations": its name, type and how it is doing — never its address, credentials, mapping,
 *  allow-list or the technical text of an error (a connection error names hosts and ports). */
export interface BusinessSourceSummary {
  id: number;
  code: string;
  name: string;
  type: string | null;
  /** The adapter key behind `type` (a stable value to filter a list by; `type` is its display label). */
  adapterKey: string;
  mode: string | null;
  isLegacy: boolean;
  enabled: boolean;
  paused: boolean;
  health: SourceHealth;
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  lastMessageAt: Date | null;
  consecutiveFailures: number;
  nextRunAt: Date | null;
  lastRun: { status: string; startedAt: Date; finishedAt: Date | null; batchesReceived: number; readingsInserted: number } | null;
  last24h: { batches: number; failed: number; readingsInserted: number };
  openConflicts: number;
}

type OverviewRow = ReadingSourceView & { lastRun: Record<string, unknown> | null; last24h: { batches: number; failed: number; readingsInserted: number }; openConflicts: number };

export function toBusinessSourceSummary(row: OverviewRow): BusinessSourceSummary {
  const run = row.lastRun;
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.adapterLabel,
    adapterKey: row.adapterKey,
    mode: row.mode,
    isLegacy: row.isLegacy,
    enabled: row.enabled,
    paused: row.paused,
    health: row.health.status,
    lastAttemptAt: row.health.lastAttemptAt,
    lastSuccessAt: row.health.lastSuccessAt,
    lastMessageAt: row.health.lastMessageAt,
    consecutiveFailures: row.health.consecutiveFailures,
    nextRunAt: row.health.nextRunAt,
    lastRun: run
      ? {
          status: String(run.status),
          startedAt: run.startedAt as Date,
          finishedAt: (run.finishedAt as Date | null) ?? null,
          batchesReceived: Number(run.batchesReceived ?? 0),
          readingsInserted: Number(run.readingsInserted ?? 0),
        }
      : null,
    last24h: row.last24h,
    openConflicts: row.openConflicts,
  };
}
