import { EMAIL_EVENT } from '../email-template/email-events';
import { CustomerService } from './customer.service';

/**
 * The customer's direct activation link (used when the invitation system does not handle that customer) is an e-mail EVENT, written in the
 * customer's language, instead of a message built in code. Its triggers, its recipient, the single-use token handling and the audit row are as they
 * were; the invitation path (CUSTOMER_INVITATION_ISSUER) still takes precedence for a customer who is waiting to be set up.
 */
describe('CustomerService.issueActivationEmail — the direct activation link is an e-mail event', () => {
  const customer = (overrides: Record<string, unknown> = {}) => ({
    id: 12,
    email: 'sara@example.com',
    fullName: 'Sara Ahmed',
    businessCode: 'CUS-0012',
    preferredLanguage: 'English',
    ...overrides,
  });

  let customers: { findOne: jest.Mock };
  let tokens: { update: jest.Mock; save: jest.Mock; create: jest.Mock };
  let audit: { record: jest.Mock };
  let dispatch: { sendForEvent: jest.Mock };
  let moduleRef: { get: jest.Mock };
  let config: { get: jest.Mock };
  let service: CustomerService;

  beforeEach(() => {
    customers = { findOne: jest.fn().mockResolvedValue(customer()) };
    tokens = { update: jest.fn().mockResolvedValue({}), save: jest.fn().mockResolvedValue({}), create: jest.fn((value) => value) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    dispatch = { sendForEvent: jest.fn().mockResolvedValue({ sent: true, eventCode: 'X', templateKey: 'CUSTOMER_ACTIVATION' }) };
    moduleRef = { get: jest.fn(() => { throw new Error('no invitation module'); }) };
    config = { get: jest.fn((key: string, fallback?: string) => ({ CUSTOMER_PORTAL_URL: 'https://customer.example.test/', ACTIVATION_TOKEN_EXPIRY: '48h' })[key] ?? fallback) };
    service = new CustomerService(customers as never, tokens as never, {} as never, {} as never, audit as never, {} as never, dispatch as never, config as never, moduleRef as never);
  });

  it('no Security Deposit: the CUSTOMER_ACTIVATION_LINK event, to the customer, with the activation link and "in 48 hours"', async () => {
    const result = await service.issueActivationEmail(12);

    expect(result).toMatchObject({ sent: true });
    expect(dispatch.sendForEvent).toHaveBeenCalledTimes(1);
    expect(dispatch.sendForEvent).toHaveBeenCalledWith(
      EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK,
      { to: 'sara@example.com', locale: 'English' },
      { customerName: 'Sara Ahmed', customerReference: 'CUS-0012', activationLink: expect.stringMatching(/^https:\/\/customer\.example\.test\/activate\?token=[0-9a-f]{20,}$/), expiryTime: 'in 48 hours' },
    );
  });

  it('with a Security Deposit: the CUSTOMER_DEPOSIT_PAYMENT_LINK event, with the amount written as before', async () => {
    await service.issueActivationEmail(12, 1000);
    const amount = `AED ${(1000).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    expect(dispatch.sendForEvent).toHaveBeenCalledWith(
      EMAIL_EVENT.CUSTOMER_DEPOSIT_PAYMENT_LINK,
      { to: 'sara@example.com', locale: 'English' },
      expect.objectContaining({ customerReference: 'CUS-0012', depositAmount: amount, activationLink: expect.stringContaining('/activate?token=') }),
    );
  });

  it('an Arabic-speaking customer gets the event in Arabic, with the lifetime written in Arabic', async () => {
    customers.findOne.mockResolvedValue(customer({ preferredLanguage: 'Arabic' }));
    await service.issueActivationEmail(12);
    expect(dispatch.sendForEvent).toHaveBeenCalledWith(EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK, { to: 'sara@example.com', locale: 'Arabic' }, expect.objectContaining({ expiryTime: 'خلال 48 ساعة' }));
  });

  it('falls back to "Customer #id" when the customer has no business code yet', async () => {
    customers.findOne.mockResolvedValue(customer({ businessCode: null }));
    await service.issueActivationEmail(12);
    expect(dispatch.sendForEvent.mock.calls[0][2].customerReference).toBe('Customer #12');
  });

  it('withdraws every earlier unused link, stores the new one (only its hash), and audits the send', async () => {
    dispatch.sendForEvent.mockResolvedValue({ sent: false, error: 'EAUTH', eventCode: 'X' });
    const result = await service.issueActivationEmail(12, 1000);
    expect(result).toMatchObject({ sent: false, error: 'EAUTH' });
    expect(tokens.update).toHaveBeenCalledTimes(1);
    expect(tokens.save).toHaveBeenCalledWith(expect.objectContaining({ tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entityId: 12, action: 'ACTIVATION_EMAIL_SENT', newValue: { sent: false, depositRequired: true } }));
  });

  it('a customer without an address is reported, and nothing is sent or stored', async () => {
    customers.findOne.mockResolvedValue(customer({ email: null }));
    expect(await service.issueActivationEmail(12)).toEqual({ sent: false, error: 'Customer has no email address on file' });
    expect(dispatch.sendForEvent).not.toHaveBeenCalled();
    expect(tokens.save).not.toHaveBeenCalled();
  });

  it('when the invitation system handles the customer, the invitation is issued and the direct link is NOT also sent (no duplicate e-mail)', async () => {
    const issuer = { canIssueForCustomer: jest.fn().mockResolvedValue(true), issueForCustomer: jest.fn().mockResolvedValue({ sent: true }) };
    moduleRef.get.mockReturnValue(issuer);
    const result = await service.issueActivationEmail(12, 500, 7);
    expect(result).toEqual({ sent: true });
    expect(issuer.issueForCustomer).toHaveBeenCalledWith(12, { actorId: 7, deposit: { customerReference: 'CUS-0012', amountLabel: expect.stringContaining('AED') } });
    expect(dispatch.sendForEvent).not.toHaveBeenCalled();
  });

  it('a customer the invitation system does not handle (overdue, or already has a password) gets the direct link exactly as before', async () => {
    const issuer = { canIssueForCustomer: jest.fn().mockResolvedValue(false), issueForCustomer: jest.fn() };
    moduleRef.get.mockReturnValue(issuer);
    await service.issueActivationEmail(12);
    expect(issuer.issueForCustomer).not.toHaveBeenCalled();
    expect(dispatch.sendForEvent).toHaveBeenCalledWith(EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK, expect.anything(), expect.anything());
  });
});
