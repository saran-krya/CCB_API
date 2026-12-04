import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { IntegrationAlert, IntegrationAlertOrigin, IntegrationAlertSeverity, IntegrationAlertStatus, IntegrationAlertType } from './entities/integration-alert.entity';
import { IntegrationAlertService, RaiseAlertInput } from './integration-alert.service';

const NOW = new Date('2026-11-29T10:00:00Z');

const input = (over: Partial<RaiseAlertInput> = {}): RaiseAlertInput => ({
  type: IntegrationAlertType.SOURCE_FAILED,
  origin: IntegrationAlertOrigin.READING_SOURCE,
  sourceId: 7,
  severity: IntegrationAlertSeverity.MEDIUM,
  title: 'Reading source failing',
  message: 'It failed.',
  ...over,
});

const row = (over: Partial<IntegrationAlert> = {}): IntegrationAlert =>
  ({
    id: 1,
    alertType: IntegrationAlertType.SOURCE_FAILED,
    severity: IntegrationAlertSeverity.MEDIUM,
    origin: IntegrationAlertOrigin.READING_SOURCE,
    sourceId: 7,
    dedupeKey: 'source_failed:reading:7',
    openMarker: 1,
    title: 'Reading source failing',
    message: 'It failed.',
    details: null,
    status: IntegrationAlertStatus.OPEN,
    firstSeenAt: new Date('2026-11-29T09:00:00Z'),
    lastSeenAt: new Date('2026-11-29T09:55:00Z'),
    occurrences: 3,
    notifiedAt: null,
    notifyCount: 0,
    acknowledgedById: null,
    acknowledgedAt: null,
    acknowledgementNote: null,
    resolvedById: null,
    resolvedAt: null,
    resolutionNote: null,
    autoResolved: false,
    ...over,
  }) as IntegrationAlert;

function build(stored: IntegrationAlert[] = []) {
  const table = [...stored];
  const qb: Record<string, jest.Mock> = {};
  for (const name of ['update', 'set', 'where', 'andWhere']) qb[name] = jest.fn().mockReturnValue(qb);
  qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
  const alerts = {
    findOne: jest.fn(async ({ where }: { where: Partial<IntegrationAlert> }) => table.find((a) => Object.entries(where).every(([k, v]) => (a as never)[k] === v)) ?? null),
    find: jest.fn(async (_options?: unknown) => table),
    create: jest.fn((value: Partial<IntegrationAlert>) => value as IntegrationAlert),
    save: jest.fn(async (value: IntegrationAlert) => ({ ...value, id: value.id ?? 99 })),
    createQueryBuilder: jest.fn(() => qb),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const service = new IntegrationAlertService(alerts as never, audit as never);
  return { service, alerts, audit, qb, table };
}

describe('IntegrationAlertService.raise', () => {
  it('opens a new alert for a condition nobody has raised yet — open, marked live, counted once', async () => {
    const { service, alerts } = build();
    const out = await service.raise(input(), NOW);
    expect(out.created).toBe(true);
    expect(out.escalated).toBe(false);
    expect(alerts.save).toHaveBeenCalledWith(expect.objectContaining({ dedupeKey: 'source_failed:reading:7', openMarker: 1, status: 'open', occurrences: 1, notifiedAt: null, firstSeenAt: NOW }));
  });

  it('refreshes the alert that is already open instead of opening a second one', async () => {
    const existing = row();
    const { service, alerts } = build([existing]);
    const out = await service.raise(input({ message: 'It failed again.' }), NOW);
    expect(out.created).toBe(false);
    expect(alerts.create).not.toHaveBeenCalled();
    expect(alerts.save).toHaveBeenCalledWith(expect.objectContaining({ id: 1, occurrences: 4, lastSeenAt: NOW, message: 'It failed again.' }));
  });

  it('a higher severity is an escalation; an acknowledged alert is opened again and says so in the audit trail', async () => {
    const { service, audit } = build([row({ status: IntegrationAlertStatus.ACKNOWLEDGED, acknowledgedById: 4, acknowledgedAt: NOW, acknowledgementNote: 'on it' })]);
    const out = await service.raise(input({ severity: IntegrationAlertSeverity.HIGH }), NOW);
    expect(out.escalated).toBe(true);
    expect(out.alert).toMatchObject({ severity: 'high', status: 'open', acknowledgedById: null, acknowledgementNote: null });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'ALERT_REOPEN' }));
  });

  it('a lower or equal severity is not an escalation (an acknowledgement stands)', async () => {
    const { service, audit } = build([row({ severity: IntegrationAlertSeverity.HIGH, status: IntegrationAlertStatus.ACKNOWLEDGED })]);
    const out = await service.raise(input({ severity: IntegrationAlertSeverity.MEDIUM }), NOW);
    expect(out.escalated).toBe(false);
    expect(out.alert.status).toBe('acknowledged');
    expect(out.alert.severity).toBe('medium');
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('loses a race gracefully: the unique key rejects the second insert and the winner\'s row is refreshed', async () => {
    const winner = row({ id: 5 });
    const { service, alerts } = build();
    let first = true;
    alerts.findOne.mockImplementation(async () => {
      if (first) {
        first = false;
        return null;
      }
      return winner;
    });
    alerts.save.mockImplementationOnce(async () => {
      throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY', errno: 1062 });
    });
    const out = await service.raise(input(), NOW);
    expect(out.created).toBe(false);
    expect(out.alert.id).toBe(5);
  });

  it('keeps a long title and message inside the column sizes', async () => {
    const { service, alerts } = build();
    await service.raise(input({ title: 'T'.repeat(400), message: 'M'.repeat(3000) }), NOW);
    const saved = alerts.save.mock.calls[0][0] as IntegrationAlert;
    expect(saved.title.length).toBeLessThanOrEqual(160);
    expect(saved.message.length).toBeLessThanOrEqual(1000);
  });

  it('builds the dedupe key from type, origin and source (a system-wide alert uses source 0)', () => {
    const { service } = build();
    expect(service.dedupeKeyOf({ type: IntegrationAlertType.AUTH_FAILED, origin: IntegrationAlertOrigin.INTEGRATION_SOURCE, sourceId: 3 })).toBe('auth_failed:integration:3');
    expect(service.dedupeKeyOf({ type: IntegrationAlertType.OPEN_CONFLICTS, origin: IntegrationAlertOrigin.SYSTEM, sourceId: null })).toBe('open_conflicts:system:0');
  });
});

describe('IntegrationAlertService — people and the sweep closing alerts', () => {
  it('acknowledging is allowed once; a resolved or already acknowledged alert answers 409; the audit trail records who', async () => {
    const { service, audit } = build([row({ id: 1 }), row({ id: 2, status: IntegrationAlertStatus.ACKNOWLEDGED }), row({ id: 3, status: IntegrationAlertStatus.RESOLVED, openMarker: null })]);
    const saved = await service.acknowledge(1, ' on it ', 42);
    expect(saved).toMatchObject({ status: 'acknowledged', acknowledgedById: 42, acknowledgementNote: 'on it' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'ALERT_ACKNOWLEDGE', entityId: 1, performedBy: 42 }));
    await expect(service.acknowledge(2, undefined, 42)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.acknowledge(3, undefined, 42)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.acknowledge(404, undefined, 42)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('resolving needs a note, releases the open marker (so a recurrence opens a new alert) and is audited', async () => {
    const { service, audit } = build([row({ id: 1 })]);
    await expect(service.resolve(1, 'ok', 42)).rejects.toBeInstanceOf(BadRequestException);
    const saved = await service.resolve(1, 'the sender was restarted', 42);
    expect(saved).toMatchObject({ status: 'resolved', openMarker: null, resolvedById: 42, autoResolved: false });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'ALERT_RESOLVE', entityId: 1 }));
  });

  it('closes only the sweep-owned alerts whose condition no longer holds — a conversion-change alert is only ever closed by a person', async () => {
    const { service, alerts, qb } = build([row({ id: 1, dedupeKey: 'source_failed:reading:7' }), row({ id: 2, dedupeKey: 'source_failed:reading:8' })]);
    const closed = await service.autoResolveCleared(new Set(['source_failed:reading:7']), NOW);
    expect(closed).toBe(1);
    const filter = alerts.find.mock.calls[0][0] as { where: { alertType: unknown } };
    expect(JSON.stringify(filter.where.alertType)).not.toContain('conversion_changed');
    expect(qb.set).toHaveBeenCalledWith(expect.objectContaining({ status: 'resolved', openMarker: null, autoResolved: true }));
    expect(qb.where).toHaveBeenCalledWith('id IN (:...ids)', { ids: [2] });
  });

  it('closes nothing when every condition still holds', async () => {
    const { service, qb } = build([row({ id: 1 })]);
    expect(await service.autoResolveCleared(new Set(['source_failed:reading:7']), NOW)).toBe(0);
    expect(qb.execute).not.toHaveBeenCalled();
  });

  it('claims an e-mail for exactly one caller (a conditional update decides)', async () => {
    const { service, qb } = build();
    expect(await service.claimNotification(1, NOW)).toBe(true);
    expect(qb.andWhere).toHaveBeenCalledWith('notified_at IS NULL');
    qb.execute.mockResolvedValueOnce({ affected: 0 });
    expect(await service.claimNotification(1, NOW)).toBe(false);
    await service.claimNotification(1, NOW, new Date('2026-11-29T05:00:00Z'));
    expect(qb.andWhere).toHaveBeenCalledWith('(notified_at IS NULL OR notified_at < :olderThan)', expect.any(Object));
  });
});
