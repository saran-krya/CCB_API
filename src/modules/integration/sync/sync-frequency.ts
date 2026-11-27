import { CronTime } from 'cron';

/**
 * What `IntegrationSource.syncFrequency` may hold besides a cron expression. They are the values `computeNextScheduledSync` (sync-orchestrator.service.ts) recognises:
 *  - `manual` / `webhook` — no schedule (a person starts the sync / the external system pushes to the webhook endpoint);
 *  - `every_15_minutes` / `hourly` / `daily` — fixed intervals after the last run.
 * An empty value is "no schedule" too.
 */
export const SYNC_FREQUENCY_KEYWORDS = ['manual', 'webhook', 'every_15_minutes', 'hourly', 'daily'] as const;

/**
 * Whether `syncFrequency` is something the scheduler can act on, so a value that would SILENTLY mean "no schedule" is refused when it is saved instead of being stored.
 *
 * It parses a cron expression with the very same `CronTime` that `computeNextScheduledSync` uses, and asks it for the next run — so "valid" here means "the scheduler computes a next
 * execution time for it". That also refuses an expression that parses but can never fire (`0 0 31 2 *`, 31 February): `getNextDateFrom` throws for it after searching 8 years.
 *
 * The value is checked exactly as stored — no trimming and no case folding for the keywords (`Hourly` and ` hourly` are not keywords: the scheduler would read them as a cron expression
 * and find none). A cron expression may have surrounding space; `CronTime` trims it itself.
 */
export function isValidSyncFrequency(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value === '' || (SYNC_FREQUENCY_KEYWORDS as readonly string[]).includes(value)) return true;
  try {
    new CronTime(value).getNextDateFrom(new Date());
    return true;
  } catch {
    return false;
  }
}
