import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { PausedReason, ScheduleType, SourceHealth } from '../reading-ingestion/reading-source.constants';
import { IntegrationAlert, IntegrationAlertOrigin, IntegrationAlertSeverity, IntegrationAlertStatus, IntegrationAlertType } from './entities/integration-alert.entity';
import { IntegrationMonitorSweepService } from './integration-monitor-sweep.service';
import { RaiseAlertInput, RaiseOutcome } from './integration-alert.service';

const NOW = new Date('2026-11-29T10:00:00Z');
const HOUR = 3_600_000;

const readingSource = (over: Partial<ReadingSource> = {}): ReadingSource =>
  ({
    id: 3,
    code: 'emicool',
    name: 'Emicool REST',
    adapterKey: 'rest_pull',
    enabled: true,
    paused: false,
    pausedReason: null,
    scheduleType: ScheduleType.INTERVAL,
    scheduleValue: '60',
    timezone: 'Asia/Dubai',
    retryPolicy: null,
    breakerThreshold: 5,
    expectation: null,
    healthStatus: SourceHealth.HEALTHY,
    lastAttemptAt: new Date(NOW.getTime() - 10 * 60_000),
    lastSuccessAt: new Date(NOW.getTime() - 10 * 60_000),
    lastFailureAt: null,
    lastError: null,
    lastMessageAt: null,
    consecutiveFailures: 0,
    nextRunAt: null,
    ...over,
  }) as ReadingSource;

const integrationSource = (over: Partial<IntegrationSource> = {}): IntegrationSource =>
  ({ id: 9, code: 'tasleem', name: 'Tasleem', providerKey: 'generic_rest_api', enabled: true, syncFrequency: 'hourly', nextScheduledSyncAt: new Date(NOW.getTime() + HOUR), consecutiveFailures: 0, lastFailureAt: null, lastError: null, lastSyncedAt: null, ...over }) as IntegrationSource;

const alertRow = (over: Partial<IntegrationAlert> = {}): IntegrationAlert =>
  ({ id: 1, alertType: IntegrationAlertType.SOURCE_FAILED, severity: IntegrationAlertSeverity.HIGH, origin: IntegrationAlertOrigin.READING_SOURCE, sourceId: 3, status: IntegrationAlertStatus.OPEN, notifiedAt: null, ...over }) as IntegrationAlert;

function build(opts: { sources?: ReadingSource[]; integrations?: IntegrationSource[]; rows?: Array<Record<string, unknown>[]>; queryFails?: boolean } = {}) {
  const readingRepo = { find: jest.fn(async () => opts.sources ?? []), findOne: jest.fn(async () => ({ id: 3, name: 'Emicool REST' })) };
  const integrationRepo = { find: jest.fn(async () => opts.integrations ?? []) };
  const dataSource = {
    query: jest.fn(async () => {
      if (opts.queryFails) throw new Error('boom');
      return [];
    }),
  };
  const alerts = {
    dedupeKeyOf: jest.fn((i: RaiseAlertInput) => `${i.type}:${i.origin === IntegrationAlertOrigin.READING_SOURCE ? 'reading' : 'integration'}:${i.sourceId ?? 0}`),
    raise: jest.fn(async (input: RaiseAlertInput): Promise<RaiseOutcome> => ({ alert: alertRow({ alertType: input.type, severity: input.severity, sourceId: input.sourceId }), created: true, escalated: false })),
    autoResolveCleared: jest.fn(async () => 0),
    claimNotification: jest.fn(async () => true),
    claimEscalationNotification: jest.fn(async () => true),
  };
  const notifier = { notify: jest.fn(async (list: unknown[]) => ({ eligible: 2, allowed: 2, sent: list.length * 2, failed: 0 })) };
  const exceptions = { syncAll: jest.fn(async () => ({ at: NOW, categories: {} })) };
  const service = new IntegrationMonitorSweepService(readingRepo as never, integrationRepo as never, dataSource as never, alerts as never, notifier as never, exceptions as never);
  return { service, alerts, notifier, exceptions, dataSource };
}

describe('IntegrationMonitorSweepService — which conditions raise an alert', () => {
  const { service } = build();
  const types = (list: RaiseAlertInput[]) => list.map((c) => `${c.type}/${c.severity}`);

  it('a source that refused its credentials is CRITICAL and not retried; one that stopped after repeated failures is CRITICAL too', () => {
    expect(types(service.sourceConditions(readingSource({ paused: true, pausedReason: PausedReason.AUTH_FAILURE, consecutiveFailures: 1 }), NOW))).toEqual(['auth_failed/critical']);
    expect(types(service.sourceConditions(readingSource({ paused: true, pausedReason: PausedReason.CIRCUIT_BREAKER, consecutiveFailures: 5, lastError: 'ETIMEDOUT' }), NOW))).toEqual(['circuit_open/critical']);
  });

  it('a source paused by a person is not a problem; a healthy one raises nothing; one failure is left to the runner\'s own retries', () => {
    expect(service.sourceConditions(readingSource({ paused: true, pausedReason: PausedReason.MANUAL }), NOW)).toEqual([]);
    expect(service.sourceConditions(readingSource(), NOW)).toEqual([]);
    expect(service.sourceConditions(readingSource({ consecutiveFailures: 1, lastError: 'ETIMEDOUT' }), NOW)).toEqual([]);
  });

  it('repeated failures are MEDIUM, and HIGH from half the failures the circuit breaker allows', () => {
    expect(types(service.sourceConditions(readingSource({ consecutiveFailures: 2, breakerThreshold: 5, lastError: 'x' }), NOW))).toEqual(['source_failed/medium']);
    expect(types(service.sourceConditions(readingSource({ consecutiveFailures: 3, breakerThreshold: 5, lastError: 'x' }), NOW))).toEqual(['source_failed/high']);
  });

  it('a source that went quiet for longer than its schedule allows is HIGH (stale), judged from the clock now', () => {
    const quiet = readingSource({ lastSuccessAt: new Date(NOW.getTime() - 30 * HOUR), lastAttemptAt: new Date(NOW.getTime() - 30 * HOUR), expectation: { type: 'all_mapped_meters', staleAfterHours: 24 } });
    expect(types(service.sourceConditions(quiet, NOW))).toEqual(['source_stale/high']);
    expect(service.sourceConditions(readingSource({ lastSuccessAt: new Date(NOW.getTime() - 2 * HOUR), expectation: { type: 'all_mapped_meters', staleAfterHours: 24 } }), NOW)).toEqual([]);
  });

  it('never puts a credential or a payload into an alert: names, counts and a clipped error only', () => {
    const [alert] = service.sourceConditions(readingSource({ consecutiveFailures: 4, lastError: `${'e'.repeat(900)}` }), NOW);
    expect(JSON.stringify(alert)).not.toMatch(/auth|secret|password|token/i);
    expect(String(alert.details?.lastError).length).toBeLessThanOrEqual(300);
  });

  it('a provider synchronization that keeps failing: MEDIUM, HIGH from three in a row', () => {
    expect(service.syncConditions(integrationSource(), NOW)).toEqual([]);
    expect(types(service.syncConditions(integrationSource({ consecutiveFailures: 1, lastError: 'HTTP 500' }), NOW))).toEqual(['sync_failed/medium']);
    expect(types(service.syncConditions(integrationSource({ consecutiveFailures: 3, lastError: 'HTTP 500' }), NOW))).toEqual(['sync_failed/high']);
  });

  it('a scheduled source whose schedule was STOPPED (credentials refused) is CRITICAL; a manual source with failures is only a failing synchronization', () => {
    const stopped = integrationSource({ consecutiveFailures: 1, nextScheduledSyncAt: null, lastError: 'The provider refused the credentials.' });
    expect(types(service.syncConditions(stopped, NOW))).toEqual(['auth_failed/critical']);
    expect(types(service.syncConditions(integrationSource({ syncFrequency: 'manual', consecutiveFailures: 1, nextScheduledSyncAt: null }), NOW))).toEqual(['sync_failed/medium']);
  });
});

describe('IntegrationMonitorSweepService.sweep', () => {
  it('opens an alert for each live condition, closes what cleared, e-mails the new critical alert once and refreshes the exception queue', async () => {
    const { service, alerts, notifier, exceptions } = build({ sources: [readingSource({ paused: true, pausedReason: PausedReason.AUTH_FAILURE })] });
    const result = await service.sweep(NOW);
    expect(result).toMatchObject({ opened: 1, refreshed: 0, complete: true, emails: { alerts: 1, sent: 2, failed: 0 } });
    expect(alerts.raise).toHaveBeenCalledTimes(1);
    expect(alerts.autoResolveCleared).toHaveBeenCalledWith(new Set(['auth_failed:reading:3']), NOW);
    expect(alerts.claimNotification).toHaveBeenCalledWith(1, NOW);
    expect(notifier.notify).toHaveBeenCalledWith([expect.objectContaining({ alertType: 'auth_failed' })]);
    expect(exceptions.syncAll).toHaveBeenCalledTimes(1);
  });

  it('closes NOTHING when a check could not be read — a sweep that cannot see everything never declares a problem gone', async () => {
    const { service, alerts } = build({ sources: [readingSource()], queryFails: true });
    const result = await service.sweep(NOW);
    expect(result?.complete).toBe(false);
    expect(alerts.autoResolveCleared).not.toHaveBeenCalled();
  });

  it('does not e-mail a LOW alert, an acknowledged one, or an alert that is merely refreshed inside its reminder window', async () => {
    const { service, alerts, notifier } = build({ sources: [readingSource({ consecutiveFailures: 2, lastError: 'x' })] });
    alerts.raise.mockResolvedValueOnce({ alert: alertRow({ severity: IntegrationAlertSeverity.LOW }), created: true, escalated: false });
    expect((await service.sweep(NOW))?.emails.alerts).toBe(0);

    alerts.raise.mockResolvedValueOnce({ alert: alertRow({ status: IntegrationAlertStatus.ACKNOWLEDGED }), created: false, escalated: true });
    expect((await service.sweep(NOW))?.emails.alerts).toBe(0);

    alerts.raise.mockResolvedValueOnce({ alert: alertRow({ severity: IntegrationAlertSeverity.HIGH, notifiedAt: new Date(NOW.getTime() - 2 * HOUR) }), created: false, escalated: false });
    expect((await service.sweep(NOW))?.emails.alerts).toBe(0); // HIGH is reminded after 24 h
    expect(notifier.notify).toHaveBeenLastCalledWith([]);
  });

  it('e-mails an alert that got worse at once, and reminds a CRITICAL one that stayed open past 4 hours', async () => {
    const { service, alerts } = build({ sources: [readingSource({ consecutiveFailures: 3, lastError: 'x' })] });
    alerts.raise.mockResolvedValueOnce({ alert: alertRow({ severity: IntegrationAlertSeverity.HIGH }), created: false, escalated: true });
    expect((await service.sweep(NOW))?.emails.alerts).toBe(1);
    expect(alerts.claimEscalationNotification).toHaveBeenCalled();

    alerts.raise.mockResolvedValueOnce({ alert: alertRow({ severity: IntegrationAlertSeverity.CRITICAL, notifiedAt: new Date(NOW.getTime() - 5 * HOUR) }), created: false, escalated: false });
    expect((await service.sweep(NOW))?.emails.alerts).toBe(1);
    expect(alerts.claimNotification).toHaveBeenLastCalledWith(1, NOW, new Date(NOW.getTime() - 4 * HOUR));
  });

  it('does not start a second sweep while one is running in this process', async () => {
    const { service, exceptions } = build({ sources: [] });
    let release: () => void = () => undefined;
    exceptions.syncAll.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ at: NOW, categories: {} }))));
    const first = service.sweep(NOW);
    await new Promise((resolve) => setImmediate(resolve));
    expect(await service.sweep(NOW)).toBeNull();
    release();
    expect(await first).not.toBeNull();
  });
});
