import { Logger } from '@nestjs/common';
import { EMAIL_EVENT } from '../email-template/email-events';
import { WorkflowSlaSchedulerService } from './workflow-sla-scheduler.service';

/**
 * The two approval notices (overdue, escalated) are e-mail EVENTS now. Who is told is unchanged — the holders of the level's role who could act on the
 * item, filtered through the notification policy — and a notice is still never queued for later. Each approver gets it in their own language.
 */
describe('WorkflowSlaSchedulerService — approval notices are e-mail events', () => {
  let userRoleService: { getUsersByRoleId: jest.Mock; holdsAdministratorRole: jest.Mock };
  let notificationPolicy: { allowedRecipients: jest.Mock; resolveRegional: jest.Mock };
  let users: { find: jest.Mock };
  let dispatch: { sendForEvent: jest.Mock };
  let service: WorkflowSlaSchedulerService;
  let error: jest.SpyInstance;

  const step = (levelOrder: number, overrides: Record<string, unknown> = {}) => ({
    id: 10 + levelOrder,
    instanceId: 1,
    levelOrder,
    roleId: 9,
    slaDueAt: new Date('2026-11-24T10:00:00Z'),
    instance: { workflowType: 'TARIFF', businessObjectId: 55, submittedById: 99 },
    ...overrides,
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'debug').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    userRoleService = {
      getUsersByRoleId: jest.fn().mockResolvedValue([{ userId: 5 }, { userId: 6 }, { userId: 99 }]),
      holdsAdministratorRole: jest.fn().mockResolvedValue(false),
    };
    notificationPolicy = {
      allowedRecipients: jest.fn(async (_category: string, _channel: string, ids: number[]) => ids.filter((id) => id === 5)),
      resolveRegional: jest.fn(async () => new Map([[5, { timeZone: 'Asia/Dubai', dateFormat: null }]])),
    };
    users = { find: jest.fn().mockResolvedValue([{ id: 5, email: 'approver@example.com', preferredLanguageCode: 'ar' }]) };
    dispatch = { sendForEvent: jest.fn().mockResolvedValue({ sent: true, eventCode: 'X' }) };
    service = new WorkflowSlaSchedulerService({} as never, {} as never, {} as never, users as never, userRoleService as never, dispatch as never, notificationPolicy as never, {} as never, {} as never);
  });
  afterEach(() => jest.restoreAllMocks());

  const notifyBreach = (s: unknown) => (service as unknown as { notifyBreach: (s: unknown) => Promise<void> }).notifyBreach(s);
  const notifyEscalation = (a: unknown, b: unknown) => (service as unknown as { notifyEscalation: (a: unknown, b: unknown) => Promise<void> }).notifyEscalation(a, b);

  it('overdue: the WORKFLOW_SLA_BREACHED event to each approver the policy allows, in their language, with the level counted from 1', async () => {
    await notifyBreach(step(1));

    // the submitter (99) can never approve their own item, and approver 6 switched e-mail notices off: only approver 5 is mailed
    expect(notificationPolicy.allowedRecipients).toHaveBeenCalledWith('approvals', 'email', [5, 6]);
    expect(dispatch.sendForEvent).toHaveBeenCalledTimes(1);
    expect(dispatch.sendForEvent).toHaveBeenCalledWith(
      EMAIL_EVENT.WORKFLOW_SLA_BREACHED,
      { to: 'approver@example.com', locale: 'ar', userId: 5 },
      { workflowTypeLabel: 'Tariff', businessObjectId: 55, levelNumber: 2, slaDueTime: expect.stringMatching(/2026|24|Nov|نوف/) },
      { policyChecked: true },
    );
  });

  it('escalated: the WORKFLOW_ESCALATED event to the NEXT level\'s approvers, from-level and to-level counted from 1', async () => {
    await notifyEscalation(step(1), step(2, { roleId: 9 }));
    expect(dispatch.sendForEvent).toHaveBeenCalledWith(
      EMAIL_EVENT.WORKFLOW_ESCALATED,
      { to: 'approver@example.com', locale: 'ar', userId: 5 },
      { workflowTypeLabel: 'Tariff', businessObjectId: 55, fromLevel: 2, toLevel: 3, newSlaDueTime: expect.any(String) },
      { policyChecked: true },
    );
  });

  it('writes the deadline in the approver\'s own time zone and date layout', async () => {
    await notifyBreach(step(0));
    const dubai = dispatch.sendForEvent.mock.calls[0][2].slaDueTime as string;
    notificationPolicy.resolveRegional.mockResolvedValue(new Map([[5, { timeZone: 'America/New_York', dateFormat: null }]]));
    dispatch.sendForEvent.mockClear();
    await notifyBreach(step(0));
    expect(dispatch.sendForEvent.mock.calls[0][2].slaDueTime).not.toBe(dubai);
  });

  it('nobody is told when nobody could act on the item, or nobody holds the role, or the policy allows nobody', async () => {
    userRoleService.holdsAdministratorRole.mockResolvedValue(true);
    await notifyBreach(step(1));
    userRoleService.holdsAdministratorRole.mockResolvedValue(false);
    userRoleService.getUsersByRoleId.mockResolvedValue([]);
    await notifyBreach(step(1));
    userRoleService.getUsersByRoleId.mockResolvedValue([{ userId: 5 }]);
    notificationPolicy.allowedRecipients.mockResolvedValue([]);
    await notifyBreach(step(1));
    expect(dispatch.sendForEvent).not.toHaveBeenCalled();
  });

  it('a notice that failed is logged and the others still go; a deliberate skip is not an error', async () => {
    notificationPolicy.allowedRecipients.mockImplementation(async (_c: string, _ch: string, ids: number[]) => ids);
    userRoleService.getUsersByRoleId.mockResolvedValue([{ userId: 5 }, { userId: 6 }]);
    users.find.mockResolvedValue([
      { id: 5, email: 'a@example.com', preferredLanguageCode: 'en' },
      { id: 6, email: 'b@example.com', preferredLanguageCode: null },
    ]);
    dispatch.sendForEvent.mockResolvedValueOnce({ sent: false, error: 'EAUTH', eventCode: 'X' }).mockResolvedValueOnce({ sent: false, skipped: 'disabled', eventCode: 'X' });
    await notifyBreach(step(1));
    expect(dispatch.sendForEvent).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toContain('user 5');
  });

  it('only the e-mail address and the language are read from the user — nothing else about an approver is fetched', async () => {
    await notifyBreach(step(1));
    expect(users.find).toHaveBeenCalledWith(expect.objectContaining({ select: ['id', 'email', 'preferredLanguageCode'] }));
  });
});
