import { IntegrationAlertSeverity, IntegrationAlertType } from './entities/integration-alert.entity';
import { ExceptionCategory } from './entities/integration-exception.entity';

/** Higher = more serious. */
export const SEVERITY_RANK: Readonly<Record<IntegrationAlertSeverity, number>> = {
  [IntegrationAlertSeverity.LOW]: 1,
  [IntegrationAlertSeverity.MEDIUM]: 2,
  [IntegrationAlertSeverity.HIGH]: 3,
  [IntegrationAlertSeverity.CRITICAL]: 4,
};

/** The wording of a severity in an e-mail (English; the alert text itself is English too). */
export const SEVERITY_LABEL: Readonly<Record<IntegrationAlertSeverity, string>> = {
  [IntegrationAlertSeverity.LOW]: 'Low',
  [IntegrationAlertSeverity.MEDIUM]: 'Medium',
  [IntegrationAlertSeverity.HIGH]: 'High',
  [IntegrationAlertSeverity.CRITICAL]: 'Critical',
};

/** An alert is e-mailed when it opens at or above this severity (a LOW one is in-app only). */
export const NOTIFY_MIN_SEVERITY = IntegrationAlertSeverity.MEDIUM;

/** While an alert is still OPEN (nobody acknowledged it) it is e-mailed again after this many hours, by severity. Acknowledging stops the reminders. */
export const REMINDER_AFTER_HOURS: Readonly<Partial<Record<IntegrationAlertSeverity, number>>> = {
  [IntegrationAlertSeverity.CRITICAL]: 4,
  [IntegrationAlertSeverity.HIGH]: 24,
};

/** The thresholds of the state-based sweep. */
export const MONITOR_THRESHOLDS = {
  /** A pulled source needs this many failed runs in a row before "failing" becomes an alert (the runner already retries inside one run). */
  FAILING_MIN_CONSECUTIVE_FAILURES: 2,
  /** A conflict has to wait this long before it becomes an alert (the reviewer has had a working day). */
  CONFLICT_WAITING_HOURS: 24,
  /** From this many open conflicts / missing days / failed batches on one source the alert is HIGH instead of MEDIUM. */
  HIGH_COUNT: 10,
  /** An alert about a failed batch is HIGH once the oldest one has waited this long. */
  FAILED_BATCH_HIGH_AFTER_HOURS: 24,
  /** An integration (master-data) source needs this many failed syncs in a row before it is HIGH. */
  SYNC_HIGH_CONSECUTIVE_FAILURES: 3,
} as const;

/** The alert types the sweep owns: it opens them when the condition holds and closes them when it clears. A CONVERSION_CHANGED alert is raised by the change itself and only a person closes it. */
export const SWEEP_ALERT_TYPES: readonly IntegrationAlertType[] = [
  IntegrationAlertType.SOURCE_FAILED,
  IntegrationAlertType.SOURCE_STALE,
  IntegrationAlertType.CIRCUIT_OPEN,
  IntegrationAlertType.AUTH_FAILED,
  IntegrationAlertType.FAILED_BATCHES,
  IntegrationAlertType.OPEN_CONFLICTS,
  IntegrationAlertType.MISSING_READINGS,
  IntegrationAlertType.SYNC_FAILED,
];

/** What a person is asked to do about each category of exception, and the screen that does it — a route that exists in the web application (the web application opens it, adding the context of the record: it never
 *  parses these). Meter events and meter assignments are worked on the Meter Lifecycle screen. */
export const EXCEPTION_GUIDE: Readonly<Record<ExceptionCategory, { action: string; route: string }>> = {
  [ExceptionCategory.MAPPING_ERROR]: { action: 'Choose the CCB meter this provider meter is, or reject it', route: '/business/integrations/meter-reading-sources/meter-master' },
  [ExceptionCategory.ORPHAN_READING]: { action: 'Map the meter or fix its assignment, then reprocess the reading', route: '/business/meter-readings/exceptions' },
  [ExceptionCategory.VALIDATION_FAILURE]: { action: 'Review the reading and approve, correct or reject it', route: '/business/meter-readings/daily/readings-list' },
  [ExceptionCategory.DUPLICATE_CONFLICT]: { action: 'Decide which value is right: keep the stored reading or use the incoming one', route: '/business/meter-readings/exceptions' },
  [ExceptionCategory.MISSING_READING]: { action: 'Get the reading from the meter or source, or waive the day with a reason', route: '/business/meter-readings/exceptions' },
  [ExceptionCategory.FAILED_BATCH]: { action: 'Fix what made the batch fail, then run it again', route: '/business/meter-readings/deliveries' },
  [ExceptionCategory.REPLACEMENT_MAPPING]: { action: "Map the new device's identifier at the source, or say the source needs none", route: '/business/integrations/meter-reading-sources/meter-master' },
  [ExceptionCategory.POST_BILLING_READING]: { action: 'Approve or reject the reading, then raise a credit or debit note if the bill was wrong', route: '/business/meter-readings/daily/readings-list' },
  [ExceptionCategory.METER_EVENT]: { action: 'Verify (or reject) the proposed reset, roll-over or baseline correction — a second person must decide', route: '/business/meters/lifecycle' },
  [ExceptionCategory.METER_ASSIGNMENT]: { action: 'Retired: a synchronization never assigns meters. Assign the meter in Meter Lifecycle', route: '/business/meters/lifecycle' },
};

/** How serious each category is unless the record says otherwise (a reading's own risk level overrides it). */
export const EXCEPTION_DEFAULT_SEVERITY: Readonly<Record<ExceptionCategory, 'critical' | 'high' | 'medium' | 'low'>> = {
  [ExceptionCategory.MAPPING_ERROR]: 'medium',
  [ExceptionCategory.ORPHAN_READING]: 'medium',
  [ExceptionCategory.VALIDATION_FAILURE]: 'medium',
  [ExceptionCategory.DUPLICATE_CONFLICT]: 'medium',
  [ExceptionCategory.MISSING_READING]: 'medium',
  [ExceptionCategory.FAILED_BATCH]: 'high',
  [ExceptionCategory.REPLACEMENT_MAPPING]: 'high',
  [ExceptionCategory.POST_BILLING_READING]: 'high',
  [ExceptionCategory.METER_EVENT]: 'medium',
  [ExceptionCategory.METER_ASSIGNMENT]: 'medium',
};

/** The most rows one category feeds into the queue in one pass (the underlying tables stay the truth; a category with more waiting shows `truncated`). */
export const EXCEPTION_SYNC_LIMIT = 2000;

/** The queue is refreshed from the underlying tables when it is read and the last refresh is older than this. */
export const EXCEPTION_STALE_AFTER_MS = 60_000;

export const MONITOR_MESSAGE = {
  ALERT_NOT_FOUND: 'Alert not found',
  ALERT_ALREADY_ACKNOWLEDGED: 'This alert has already been acknowledged.',
  ALERT_ALREADY_RESOLVED: 'This alert has already been resolved.',
  EXCEPTION_NOT_FOUND: 'Exception not found',
  EXCEPTION_CLOSED: 'This exception is already closed.',
  EXCEPTION_NOT_CLOSED: 'Only a resolved or dismissed exception can be reopened.',
  NOTE_TOO_SHORT: 'Give a note of at least 5 characters.',
  REASON_TOO_SHORT: 'Give a reason of at least 10 characters.',
} as const;

/** The dedupe key of an alert: one live alert per condition. `origin` is `reading` or `integration`; a system-wide alert uses source 0. */
export const alertDedupeKey = (type: IntegrationAlertType, origin: 'reading' | 'integration' | 'system', sourceId: number | null): string => `${type}:${origin}:${sourceId ?? 0}`;
