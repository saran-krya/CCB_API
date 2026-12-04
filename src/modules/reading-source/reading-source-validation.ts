import { isValidTimeZone } from '../reading-ingestion/mapping/date-parser';
import { MappingConfig } from '../reading-ingestion/mapping/mapping.types';
import { validateMapping } from '../reading-ingestion/mapping/mapping-validator';
import { AllowlistEntry, ExpectationConfig, RetryPolicy, ScheduleType } from '../reading-ingestion/reading-source.constants';
import { isValidSchedule } from '../reading-ingestion/source-health';
import { validateAllowlist } from './adapters/network-guard';
import { ConfigIssue, ReadingSourceAdapter } from './adapters/reading-source-adapter.interface';
import { isConnectionIssue } from './reading-source-connection';

/** Everything an administrator can set on a source, as it will be stored. */
export interface SourceFields {
  name: string;
  description: string | null;
  config: Record<string, unknown>;
  mapping: Record<string, unknown> | null;
  scheduleType: ScheduleType;
  scheduleValue: string | null;
  timezone: string;
  retryPolicy: RetryPolicy | null;
  breakerThreshold: number;
  networkAllowlist: AllowlistEntry[] | null;
  expectation: ExpectationConfig | null;
  retentionDays: number | null;
}

const SCHEDULES_BY_MODE: Record<string, ScheduleType[]> = {
  pull: [ScheduleType.MANUAL, ScheduleType.INTERVAL, ScheduleType.CRON],
  push: [ScheduleType.PUSH],
  stream: [ScheduleType.STREAM],
};

/** All the checks a source definition must pass before it is saved (and, again, before it is enabled). Returns every problem, with the setting it belongs to. */
export function validateSourceFields(
  adapter: ReadingSourceAdapter,
  fields: SourceFields,
  auth: Record<string, unknown>,
  /** `deferConnection`: the connection (address, credentials) is not entered yet — a business administrator registers a source whose connection the platform administrator completes later. Its issues are left out; every other check still applies. A source is never ENABLED with a deferred connection. */
  options: { isLegacy: boolean; requireMapping: boolean; deferConnection?: boolean },
): { issues: ConfigIssue[]; mapping: MappingConfig | null } {
  const issues: ConfigIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  if (!fields.name || !fields.name.trim() || fields.name.length > 120) add('name', 'A name of at most 120 characters is required.');
  if (!isValidTimeZone(fields.timezone)) add('timezone', 'The time zone must be an IANA name such as Asia/Dubai.');

  const allowed = SCHEDULES_BY_MODE[adapter.mode];
  if (!allowed.includes(fields.scheduleType)) add('scheduleType', `A ${adapter.mode} source uses ${allowed.join(' or ')}.`);
  else if (!isValidSchedule(fields.scheduleType, fields.scheduleValue, fields.timezone)) {
    add('scheduleValue', fields.scheduleType === ScheduleType.INTERVAL ? 'The interval must be a whole number of minutes from 1 to 10080.' : 'The schedule must be a valid 5-field cron expression.');
  }

  let mapping: MappingConfig | null = null;
  if (fields.mapping) {
    const checked = validateMapping(fields.mapping, { allowPassthrough: options.isLegacy });
    for (const issue of checked.issues) add(`mapping${issue.path.slice(1)}`, issue.message);
    if (checked.ok && checked.config) {
      mapping = checked.config;
      if (!adapter.describe().supportedFormats.includes(mapping.format)) add('mapping.format', `A ${adapter.key} source cannot carry ${mapping.format}: use ${adapter.describe().supportedFormats.join(', ')}.`);
    }
  } else if (options.requireMapping) {
    add('mapping', 'A mapping is required before the source can run.');
  }

  const descriptor = adapter.describe();
  for (const issue of adapter.validateConfig(fields.config, auth, mapping)) {
    if (options.deferConnection && isConnectionIssue(issue.path, descriptor)) continue;
    add(issue.path.startsWith('auth.') ? issue.path : `config.${issue.path}`, issue.message);
  }

  // retries belong to a source that is pulled; a pushed or streamed one has no run to retry (a policy stored on one by an older form is not checked, nor used)
  const policy = adapter.mode === 'pull' ? fields.retryPolicy : null;
  if (policy) {
    const { maxAttempts, baseDelayMs, maxDelayMs } = policy;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) add('retryPolicy.maxAttempts', 'Attempts must be 1-10.');
    if (!Number.isInteger(baseDelayMs) || baseDelayMs < 100 || baseDelayMs > 60_000) add('retryPolicy.baseDelayMs', 'The base delay must be 100-60000 ms.');
    if (!Number.isInteger(maxDelayMs) || maxDelayMs < baseDelayMs || maxDelayMs > 600_000) add('retryPolicy.maxDelayMs', 'The longest delay must be at least the base delay and at most 600000 ms.');
  }
  if (!Number.isInteger(fields.breakerThreshold) || fields.breakerThreshold < 1 || fields.breakerThreshold > 50) add('breakerThreshold', 'The circuit-breaker threshold must be 1-50 failed runs.');

  for (const message of validateAllowlist(fields.networkAllowlist)) add('networkAllowlist', message);

  const e = fields.expectation;
  if (e) {
    if (!['none', 'file_per_dtu', 'all_mapped_meters'].includes(e.type)) add('expectation.type', 'The expectation must be none, file_per_dtu or all_mapped_meters.');
    if (e.type === 'file_per_dtu' && !options.isLegacy) add('expectation.type', 'One file per DTU is the legacy SFTP rule; use all_mapped_meters for this source.');
    if (e.cutoffTime !== undefined && !/^([01]\d|2[0-3]):[0-5]\d$/.test(e.cutoffTime)) add('expectation.cutoffTime', 'The cut-off must be HH:mm.');
    for (const key of ['communityIds', 'propertyIds'] as const) {
      const ids = e[key];
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || ids.some((n) => !Number.isInteger(n) || n < 1))) add(`expectation.${key}`, 'Must be a list of ids.');
    }
    if (e.staleAfterHours !== undefined && (!Number.isInteger(e.staleAfterHours) || e.staleAfterHours < 1 || e.staleAfterHours > 8760)) add('expectation.staleAfterHours', 'Must be 1-8760 hours.');
  }

  if (fields.retentionDays !== null && (!Number.isInteger(fields.retentionDays) || fields.retentionDays < 1 || fields.retentionDays > 3650)) add('retentionDays', 'Retention must be 1-3650 days, or empty to keep raw payloads forever.');
  return { issues, mapping };
}
