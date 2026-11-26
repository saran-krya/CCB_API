import { Logger } from '@nestjs/common';
import { EMAIL_EVENT } from '../email-template/email-events';
import { INVITATION_AUDIT_ACTION, INVITATION_PRINCIPAL } from './account-invitation.constants';
import { AccountInvitationService, invitationEventCode } from './account-invitation.service';

/**
 * The invitation flows name an e-mail EVENT and hand over the values; which template that event sends — and in which language — is the event's
 * assignment (EmailDispatchService). Their business behaviour (what is recorded on the invitation, what is audited, that a failure is reported and
 * never thrown) is unchanged.
 */
describe('invitation e-mails go through e-mail events', () => {
  describe('invitationEventCode — which event an invitation send is', () => {
    it.each([
      [{ deposit: false, isNew: true, staff: true }, EMAIL_EVENT.STAFF_INVITED],
      [{ deposit: false, isNew: true, staff: false }, EMAIL_EVENT.CUSTOMER_INVITED],
      [{ deposit: true, isNew: true, staff: false }, EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED],
      [{ deposit: false, isNew: false, staff: true }, EMAIL_EVENT.INVITATION_RESENT],
      [{ deposit: false, isNew: false, staff: false }, EMAIL_EVENT.INVITATION_RESENT],
      // a customer whose Security Deposit is still due gets the deposit message again on a re-send
      [{ deposit: true, isNew: false, staff: false }, EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED],
    ])('%j -> %s', (options, expected) => {
      expect(invitationEventCode(options)).toBe(expected);
    });
  });

  describe('delivery', () => {
    let invitationsQb: { update: jest.Mock; set: jest.Mock; where: jest.Mock; execute: jest.Mock };
    let dispatch: { sendForEvent: jest.Mock };
    let audit: { record: jest.Mock };
    let service: AccountInvitationService;
    let warn: jest.SpyInstance;

    const invitation = { id: 3, email: 'sara@example.com', principalType: INVITATION_PRINCIPAL.CUSTOMER, principalId: 12, expiresAt: new Date('2026-11-25T10:00:00Z'), createdBy: 42 };
    const account = { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', locale: 'ar' as const, awaitingSetup: true };
    const base = { url: 'https://portal.example.test' };

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      invitationsQb = { update: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({}) };
      dispatch = { sendForEvent: jest.fn().mockResolvedValue({ sent: true, eventCode: 'X' }) };
      audit = { record: jest.fn().mockResolvedValue(undefined) };
      const config = { get: jest.fn(() => 'https://portal.example.test') };
      service = new AccountInvitationService(
        { createQueryBuilder: jest.fn(() => invitationsQb) } as never,
        {} as never,
        {} as never,
        config as never,
        {} as never, // mail (only isConfigured() uses it)
        { getCompanyName: jest.fn().mockResolvedValue('Acme') } as never,
        dispatch as never,
        audit as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
      jest.spyOn(service as never, 'inviterName' as never).mockResolvedValue('Admin' as never);
    });
    afterEach(() => jest.restoreAllMocks());

    const deliver = (eventCode: string, extraValues?: Record<string, string>) =>
      (service as unknown as { deliver: (...args: unknown[]) => Promise<{ sent: boolean; error?: string }> }).deliver(invitation, 'rawtoken', account, { eventCode, invitedBy: 'Admin', extraValues, base });

    it('sends the invitation event to the invitee in the invitee\'s language, with the single-use link and the values of the message', async () => {
      const result = await deliver(EMAIL_EVENT.CUSTOMER_INVITED);
      expect(result).toEqual({ sent: true });
      expect(dispatch.sendForEvent).toHaveBeenCalledTimes(1);
      expect(dispatch.sendForEvent).toHaveBeenCalledWith(
        EMAIL_EVENT.CUSTOMER_INVITED,
        { to: 'sara@example.com', locale: 'ar' },
        { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', invitedBy: 'Admin', invitationLink: 'https://portal.example.test/accept-invitation?token=rawtoken', expiryTime: expect.stringContaining('UTC') },
      );
    });

    it('hands over the deposit values for the deposit invitation', async () => {
      await deliver(EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED, { customerReference: 'CUS-1', depositAmount: 'AED 1,000.00' });
      expect(dispatch.sendForEvent.mock.calls[0][2]).toMatchObject({ customerReference: 'CUS-1', depositAmount: 'AED 1,000.00' });
    });

    it('counts a message that really went out and clears the stored reason', async () => {
      await deliver(EMAIL_EVENT.STAFF_INVITED);
      expect(invitationsQb.set).toHaveBeenCalledWith(expect.objectContaining({ lastSendError: null, sentCount: expect.any(Function) }));
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('reports a failed delivery instead of throwing: stores the reason with any link or token removed, and audits it', async () => {
      dispatch.sendForEvent.mockResolvedValue({ sent: false, error: `550 rejected https://portal.example.test/accept-invitation?token=${'a'.repeat(64)} for sara@example.com`, eventCode: 'X' });
      const result = await deliver(EMAIL_EVENT.STAFF_INVITED);
      expect(result.sent).toBe(false);
      expect(result.error).not.toContain('https://');
      expect(result.error).not.toContain('a'.repeat(64));
      expect(invitationsQb.set).toHaveBeenCalledWith(expect.objectContaining({ lastSendError: expect.any(String) }));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: INVITATION_AUDIT_ACTION.SEND_FAILED, entityId: 3 }));
      expect(warn).toHaveBeenCalled();
    });

    it('reports the missing portal address without sending anything', async () => {
      const result = await (service as unknown as { deliver: (...args: unknown[]) => Promise<{ sent: boolean; error?: string }> }).deliver(invitation, 'rawtoken', account, {
        eventCode: EMAIL_EVENT.STAFF_INVITED,
        invitedBy: 'Admin',
        base: { error: 'The web address for invitation links is not configured' },
      });
      expect(result).toMatchObject({ sent: false, error: expect.stringContaining('not configured') });
      expect(dispatch.sendForEvent).not.toHaveBeenCalled();
    });

    it('an exception from the dispatch is caught like any delivery failure', async () => {
      dispatch.sendForEvent.mockRejectedValue(new Error('boom'));
      expect(await deliver(EMAIL_EVENT.STAFF_INVITED)).toMatchObject({ sent: false, error: 'boom' });
    });

    it('"Account activated" is the ACCOUNT_ACTIVATED event, to the invitee, with the sign-in link', async () => {
      await (service as unknown as { notifyActivated: (...args: unknown[]) => Promise<void> }).notifyActivated(invitation, account);
      expect(dispatch.sendForEvent).toHaveBeenCalledWith(
        EMAIL_EVENT.ACCOUNT_ACTIVATED,
        { to: 'sara@example.com', locale: 'ar' },
        { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', invitedBy: 'Admin', signInLink: 'https://portal.example.test/login' },
      );
    });

    it('a failure to send the activation confirmation never throws (the account is active regardless)', async () => {
      dispatch.sendForEvent.mockRejectedValue(new Error('smtp down'));
      await expect((service as unknown as { notifyActivated: (...args: unknown[]) => Promise<void> }).notifyActivated(invitation, account)).resolves.toBeUndefined();
    });

    describe('"Invitation expired"', () => {
      const notifyExpired = () => (service as unknown as { notifyExpired: (...args: unknown[]) => Promise<void> }).notifyExpired(invitation);

      beforeEach(() => {
        jest.spyOn(service as never, 'loadAccount' as never).mockResolvedValue(account as never);
      });

      it('is the INVITATION_EXPIRED event, once, and the time of the notice is recorded only when it was sent', async () => {
        await notifyExpired();
        expect(dispatch.sendForEvent).toHaveBeenCalledWith(
          EMAIL_EVENT.INVITATION_EXPIRED,
          { to: 'sara@example.com', locale: 'ar' },
          { firstName: 'Sara', lastName: 'Ahmed', email: 'sara@example.com', invitedBy: 'Admin' },
        );
        expect(invitationsQb.set).toHaveBeenCalledWith({ expiredNotifiedAt: expect.any(Function) });

        invitationsQb.set.mockClear();
        dispatch.sendForEvent.mockResolvedValue({ sent: false, skipped: 'disabled', eventCode: 'INVITATION_EXPIRED' });
        await notifyExpired();
        expect(invitationsQb.set).not.toHaveBeenCalled();
      });

      it('is not sent when the account is gone or was set up another way meanwhile', async () => {
        jest.spyOn(service as never, 'loadAccount' as never).mockResolvedValue({ ...account, awaitingSetup: false } as never);
        await notifyExpired();
        jest.spyOn(service as never, 'loadAccount' as never).mockResolvedValue({ ...account, email: 'someone.else@example.com' } as never);
        await notifyExpired();
        expect(dispatch.sendForEvent).not.toHaveBeenCalled();
      });
    });
  });
});
