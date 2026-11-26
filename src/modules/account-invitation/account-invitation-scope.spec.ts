import { ForbiddenException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { EMAIL_EVENT, EMAIL_EVENT_OWNER, EMAIL_EVENTS, findEmailEvent } from '../email-template/email-events';
import { SYSTEM_TEMPLATE_KEY } from '../email-template/email-template.constants';
import { INVITATION_KIND, INVITATION_MESSAGE, INVITATION_PRINCIPAL } from './account-invitation.constants';
import { AccountInvitationService, invitationEventCode } from './account-invitation.service';

/**
 * WHOSE an invitation is, and who may see and manage it (docs/PLATFORM_RBAC.md, "Invitations"):
 *   - platform administrators' invitations and the initial business administrator's are the PLATFORM's; the business's internal users' and its customers' are the BUSINESS's;
 *   - a platform administrator lists the first two (the second only when it is the super administrator), a business caller lists the last two, and neither sees the other's;
 *   - the initial business administrator's invitation is managed by a super administrator ALONE, whatever Users permissions anybody else holds;
 *   - the e-mail model is the agreed one: every staff invitation is the platform-owned STAFF_INVITED event on the one staff template, and no invitation event or template exists per kind.
 * Written to be RUN LATER, by the people who will verify the implementation — nothing here was executed when it was written.
 */

const principal = (roleNames: string[], extra: Partial<AuthenticatedUser> = {}): AuthenticatedUser => ({
  sub: 7,
  email: 'someone@example.com',
  roleId: 1,
  roleName: roleNames[0],
  roleIds: [1],
  roleNames,
  type: 'staff',
  ...extra,
});
const superAdmin = principal(['SUPER_ADMIN']);
const platformAuditor = principal(['Platform Auditor'], { platformScope: true });
const businessAdmin = principal(['BUSINESS_ADMIN']);

const listQuery = { page: 1, limit: 10 } as never;

/** A query builder that records its conditions and answers like an empty table. */
function fakeQueryBuilder(rawRows: Array<{ id: number }> = []) {
  const qb: Record<string, jest.Mock> = {};
  for (const method of ['select', 'addSelect', 'where', 'andWhere', 'groupBy', 'orderBy', 'addOrderBy', 'skip', 'take']) qb[method] = jest.fn().mockReturnValue(qb);
  qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  qb.getRawMany = jest.fn().mockResolvedValue(rawRows);
  // "is this staff invitation a handover of the platform?" (an invitation issued by a platform administrator to a BUSINESS_ADMIN holder): none, unless a test says otherwise
  qb.getRawOne = jest.fn().mockResolvedValue(null);
  return qb;
}

function build(options: { codes: string[]; initialAdminId?: number | null; platformInvitationIds?: number[]; invitation?: { id: number; principalType: string; principalId: number } }) {
  const used: string[] = [];
  // Any dependency other than the ones stubbed below fails the test if it is called at all.
  const untouchable = new Proxy(
    {},
    {
      get: (_target, property) => () => {
        used.push(String(property));
        throw new Error(`unexpected use of a dependency: ${String(property)}`);
      },
    },
  );
  const invitationsQb = fakeQueryBuilder((options.platformInvitationIds ?? []).map((id) => ({ id })));
  const initialQb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue({ id: options.initialAdminId === undefined ? 4 : options.initialAdminId }),
  };
  const invitations = { createQueryBuilder: jest.fn(() => invitationsQb), findOne: jest.fn().mockResolvedValue(options.invitation ?? null) };
  const userRows = { createQueryBuilder: jest.fn(() => initialQb) };
  const iam = { getActionCodesGrantedByPoliciesForRoles: jest.fn().mockResolvedValue(new Set(options.codes)) };
  const rbacScope = { systemRoleIds: jest.fn().mockResolvedValue(new Set([1, 2])) };
  const service = new AccountInvitationService(
    invitations as never,
    userRows as never,
    untouchable as never, // data source
    untouchable as never, // config
    untouchable as never, // mail
    untouchable as never, // templates
    untouchable as never, // dispatch
    untouchable as never, // audit
    untouchable as never, // users
    untouchable as never, // user roles
    untouchable as never, // customers
    iam as never,
    rbacScope as never,
  );
  return { service, used, qb: invitationsQb, initialQb };
}

const conditionsOf = (qb: Record<string, jest.Mock>): string => qb.andWhere.mock.calls.map((call) => String(call[0])).join('\n');

describe('AccountInvitationService.list — each scope sees its own invitations only', () => {
  it('a SUPER_ADMIN sees the platform administrators\' invitations AND the initial business administrator\'s — never the business\'s other staff or customers', async () => {
    const t = build({ codes: [ACTION_CODES.PLATFORM_ADMIN_VIEW] });
    await t.service.list(listQuery, superAdmin);

    expect(t.qb.where.mock.calls[0][1]).toEqual({ allowed: [INVITATION_PRINCIPAL.STAFF] });
    const sql = conditionsOf(t.qb);
    // the platform administrators' accounts (the owner's own included, for a super administrator) OR the handover invitations of the platform (a BUSINESS_ADMIN holder the platform invited)
    expect(sql).toContain('OR (i.principal_type = :handoverStaffType');
    expect(t.qb.andWhere.mock.calls[0][1]).toMatchObject({ handoverStaffType: INVITATION_PRINCIPAL.STAFF });
  });

  it('another platform role (a Platform Auditor with PLATFORM_ADMIN_VIEW) sees the platform administrators\' invitations only — the handover is the super administrator\'s', async () => {
    const t = build({ codes: [ACTION_CODES.PLATFORM_ADMIN_VIEW] });
    await t.service.list(listQuery, platformAuditor);

    expect(conditionsOf(t.qb)).not.toContain(':handoverStaffType'); // no handover invitation: it is the super administrator's alone
    expect(t.qb.where.mock.calls[0][1]).toEqual({ allowed: [INVITATION_PRINCIPAL.STAFF] });
  });

  it('a platform principal without PLATFORM_ADMIN_VIEW is refused before anything is read — the business codes it could never hold do not open the list', async () => {
    const t = build({ codes: [ACTION_CODES.VIEW_USER, ACTION_CODES.VIEW_CUSTOMER] });
    await expect(t.service.list(listQuery, platformAuditor)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW));
    expect(t.used).toEqual([]);
    expect(t.qb.where).not.toHaveBeenCalled();
  });

  it('a BUSINESS caller sees business invitations only: never a platform account\'s, and never the initial business administrator\'s', async () => {
    const t = build({ codes: [ACTION_CODES.VIEW_USER, ACTION_CODES.VIEW_CUSTOMER] });
    await t.service.list(listQuery, businessAdmin);

    expect(t.qb.where.mock.calls[0][1]).toEqual({ allowed: [INVITATION_PRINCIPAL.STAFF, INVITATION_PRINCIPAL.CUSTOMER] });
    const sql = conditionsOf(t.qb);
    // staff rows only when the account holds no platform role AND the invitation is not a handover of the platform; customer rows are the business's as they are
    expect(sql).toContain('i.principal_type <> :staffType OR (NOT EXISTS');
    expect(sql).toContain('AND NOT (i.principal_type = :handoverStaffType');
    expect(sql).not.toContain('OR (i.principal_type = :handoverStaffType');
  });

  it('the kind filter only narrows — the scope predicate is still applied beside it', async () => {
    const t = build({ codes: [ACTION_CODES.VIEW_USER] });
    await t.service.list({ page: 1, limit: 10, kind: INVITATION_KIND.PLATFORM_ADMINISTRATOR } as never, businessAdmin);

    const sql = conditionsOf(t.qb);
    expect(sql).toContain('NOT EXISTS'); // the business caller's visibility rule
    expect(sql).toContain('i.principal_type = :kindStaffType AND EXISTS'); // the requested kind, on top of it
  });

  it('keeps the permission check first: a business caller without VIEW_USER / VIEW_CUSTOMER is refused before any lookup', async () => {
    const t = build({ codes: [ACTION_CODES.EDIT_USER] });
    await expect(t.service.list(listQuery, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW));
    expect(t.used).toEqual([]);
    expect(t.qb.where).not.toHaveBeenCalled();
  });
});

describe('AccountInvitationService.kindsFor — whose each invitation is', () => {
  const kindsOf = (t: ReturnType<typeof build>, rows: Array<{ id: number; principalType: string; principalId: number }>) =>
    (t.service as unknown as { kindsFor(rows: unknown[]): Promise<Map<number, string>> }).kindsFor(rows);

  it('tells platform administrators, the initial business administrator, business users and customers apart', async () => {
    const t = build({ codes: [], initialAdminId: 4, platformInvitationIds: [1] });
    const kinds = await kindsOf(t, [
      { id: 1, principalType: 'staff', principalId: 2 },
      { id: 2, principalType: 'staff', principalId: 4 },
      { id: 3, principalType: 'staff', principalId: 8 },
      { id: 10, principalType: 'customer', principalId: 4 },
    ]);

    expect(kinds.get(1)).toBe(INVITATION_KIND.PLATFORM_ADMINISTRATOR);
    expect(kinds.get(2)).toBe(INVITATION_KIND.INITIAL_BUSINESS_ADMIN);
    expect(kinds.get(3)).toBe(INVITATION_KIND.BUSINESS_USER);
    expect(kinds.get(10)).toBe(INVITATION_KIND.CUSTOMER); // a customer id is a different id space: customer #4 is not "the initial administrator"
  });

  it('a platform role wins over everything else — an account that also holds BUSINESS_ADMIN is the platform\'s until its roles are sorted out', async () => {
    const t = build({ codes: [], initialAdminId: 4, platformInvitationIds: [5] });
    const kinds = await kindsOf(t, [{ id: 5, principalType: 'staff', principalId: 4 }]);
    expect(kinds.get(5)).toBe(INVITATION_KIND.PLATFORM_ADMINISTRATOR);
  });

  it('with no business administrator at all, nobody is "the initial one"', async () => {
    const t = build({ codes: [], initialAdminId: null });
    const kinds = await kindsOf(t, [{ id: 3, principalType: 'staff', principalId: 4 }]);
    expect(kinds.get(3)).toBe(INVITATION_KIND.BUSINESS_USER);
  });
});

describe('holdsSystemScopeRoleSql — the one predicate every scope decision is made with', () => {
  const sqlFor = (ids: number[]) =>
    (build({ codes: [] }).service as unknown as { holdsSystemScopeRoleSql(column: string, ids: number[]): { sql: string; params: Record<string, unknown> } }).holdsSystemScopeRoleSql('i.principal_id', ids);

  it('matches the scope registry\'s platform roles by id when there are some', () => {
    const { sql, params } = sqlFor([3, 9]);
    expect(sql).toContain('r_platform.id IN (:...scopePlatformRoleIds)');
    expect(params).toEqual({ scopePlatformRoleIds: [3, 9] });
  });

  it('falls back to the EXACT names of the two predefined platform roles, SUPER_ADMIN and SYSTEM_ADMIN (BINARY), when there is no registry — never a case- or accent-insensitive match', () => {
    const { sql, params } = sqlFor([]);
    expect(sql).toContain('BINARY r_platform.role_name IN (:...scopePlatformRoleNames)');
    expect(params).toEqual({ scopePlatformRoleNames: ['SUPER_ADMIN', 'SYSTEM_ADMIN'] });
  });
});

describe('the initial business administrator\'s invitation belongs to the platform', () => {
  const staffInvitation = { id: 5, principalType: INVITATION_PRINCIPAL.STAFF, principalId: 9 };
  const businessUserCodes = [ACTION_CODES.EDIT_USER, ACTION_CODES.RESET_USER_PASSWORD];

  it('a business administrator cannot re-send it, whatever Users permissions it holds', async () => {
    const t = build({ codes: businessUserCodes, initialAdminId: 9, invitation: staffInvitation });
    await expect(t.service.resend(5, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.PLATFORM_ADMIN_ONLY));
    expect(t.used).toEqual([]); // the account rules were never reached
  });

  it('a business administrator cannot cancel it either', async () => {
    const t = build({ codes: businessUserCodes, initialAdminId: 9, invitation: staffInvitation });
    await expect(t.service.cancel(5, businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.PLATFORM_ADMIN_ONLY));
    expect(t.used).toEqual([]);
  });

  it('a super administrator is let past the ownership rule (the invitation work itself comes next)', async () => {
    const t = build({ codes: [ACTION_CODES.PLATFORM_ADMIN_EDIT, ACTION_CODES.PLATFORM_ADMIN_RESET_PASSWORD], initialAdminId: 9, invitation: staffInvitation });
    // past the gate it runs into the first dependency the test does not provide — anything but a refusal proves the gate let it through
    await expect(t.service.resend(5, superAdmin)).rejects.not.toBeInstanceOf(ForbiddenException);
  });

  it('every OTHER staff invitation is the account\'s own business: it goes on to UserRoleService\'s rules (the business administrator manages its internal users)', async () => {
    const t = build({ codes: businessUserCodes, initialAdminId: 4, invitation: staffInvitation });
    await expect(t.service.resend(5, businessAdmin)).rejects.toThrow(/unexpected use of a dependency/);
    expect(t.used).toEqual(['assertActorMayModifyUser']);
  });
});

describe('businessSummary — a platform administrator\'s numbers-only window onto the business\'s invitations', () => {
  it('is refused to a business caller before anything is read', async () => {
    const t = build({ codes: [ACTION_CODES.VIEW_USER, ACTION_CODES.PLATFORM_ADMIN_VIEW] });
    await expect(t.service.businessSummary(businessAdmin)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW));
    expect(t.used).toEqual([]);
    expect(t.qb.select).not.toHaveBeenCalled();
  });

  it('is refused to a platform role without PLATFORM_ADMIN_VIEW', async () => {
    const t = build({ codes: [] });
    await expect(t.service.businessSummary(platformAuditor)).rejects.toThrow(new ForbiddenException(INVITATION_MESSAGE.MAY_NOT_VIEW));
  });

  it('counts by status — and holds no name, address, id or delivery text', async () => {
    const t = build({ codes: [ACTION_CODES.PLATFORM_ADMIN_VIEW] });
    t.qb.getRawMany.mockResolvedValue([
      { status: 'PENDING', total: '3', notDelivered: '1' },
      { status: 'ACCEPTED', total: '12', notDelivered: '0' },
      { status: 'EXPIRED', total: '1', notDelivered: '1' },
    ]);
    const summary = await t.service.businessSummary(superAdmin);

    expect(summary).toEqual({ pending: 3, accepted: 12, expired: 1, cancelled: 0, notDelivered: 2 });
    expect(Object.keys(summary).sort()).toEqual(['accepted', 'cancelled', 'expired', 'notDelivered', 'pending']);
  });
});

describe('the mail server is the platform\'s — a business caller never reads its own words', () => {
  const smtpError = '535 5.7.3 Authentication unsuccessful for smtp-relay.internal.example:587 (user svc-ccb)';
  const viewOf = (error: string | null) => ({ lastSendError: error });
  const forViewer = (view: { lastSendError: string | null }, who: AuthenticatedUser) =>
    (build({ codes: [] }).service as unknown as { forViewer(view: unknown, principal: AuthenticatedUser): { lastSendError: string | null } }).forViewer(view, who);

  it('replaces the delivery error with one fixed sentence for a business caller', () => {
    expect(forViewer(viewOf(smtpError), businessAdmin).lastSendError).toBe(INVITATION_MESSAGE.DELIVERY_FAILED_FOR_BUSINESS);
    expect(INVITATION_MESSAGE.DELIVERY_FAILED_FOR_BUSINESS).not.toMatch(/smtp|host|port|password|credential/i);
  });

  it('shows it unchanged to a platform administrator, super or not', () => {
    expect(forViewer(viewOf(smtpError), superAdmin).lastSendError).toBe(smtpError);
    expect(forViewer(viewOf(smtpError), platformAuditor).lastSendError).toBe(smtpError);
  });

  it('leaves an invitation that did not fail alone', () => {
    expect(forViewer(viewOf(null), businessAdmin).lastSendError).toBeNull();
  });

  it('masks the delivery of a send result too, for a business caller only', () => {
    const issueResultFor = (who: AuthenticatedUser) =>
      (build({ codes: [] }).service as unknown as { issueResultFor(result: unknown, principal: AuthenticatedUser): { invitation: { lastSendError: string | null }; delivery: { sent: boolean; error?: string } } }).issueResultFor(
        { invitation: viewOf(smtpError), delivery: { sent: false, error: smtpError } },
        who,
      );
    expect(issueResultFor(businessAdmin)).toEqual({
      invitation: { lastSendError: INVITATION_MESSAGE.DELIVERY_FAILED_FOR_BUSINESS },
      delivery: { sent: false, error: INVITATION_MESSAGE.DELIVERY_FAILED_FOR_BUSINESS },
    });
    expect(issueResultFor(superAdmin).delivery.error).toBe(smtpError);
  });
});

// The agreed e-mail model, pinned: invitations reuse the EXISTING events and templates; ownership of the staff invitation stays with the platform. The one thing the event architecture cannot do — give
// the three kinds of staff invitation different wording — is documented in docs/EMAIL_ARCHITECTURE.md ("Invitations — ownership and its one limit").
describe('invitation e-mails — the agreed ownership model', () => {
  it.each([EMAIL_EVENT.STAFF_INVITED, EMAIL_EVENT.INVITATION_RESENT, EMAIL_EVENT.INVITATION_EXPIRED, EMAIL_EVENT.ACCOUNT_ACTIVATED])('%s is owned by the PLATFORM', (code) => {
    expect(findEmailEvent(code)?.owner).toBe(EMAIL_EVENT_OWNER.PLATFORM);
  });

  it.each([EMAIL_EVENT.CUSTOMER_INVITED, EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED])('%s (a customer\'s) is owned by the BUSINESS', (code) => {
    expect(findEmailEvent(code)?.owner).toBe(EMAIL_EVENT_OWNER.BUSINESS);
  });

  it('every staff invitation — a platform administrator, the initial business administrator, an internal user — is the SAME event on the SAME default template', () => {
    // invitationEventCode takes no kind: the account's scope never reaches the e-mail layer.
    expect(invitationEventCode({ deposit: false, isNew: true, staff: true })).toBe(EMAIL_EVENT.STAFF_INVITED);
    expect(findEmailEvent(EMAIL_EVENT.STAFF_INVITED)?.defaultTemplateKey).toBe(SYSTEM_TEMPLATE_KEY.STAFF_INVITATION);
  });

  it('adds no invitation event: the set is the one the model was agreed on', () => {
    const invitationEvents = EMAIL_EVENTS.filter((event) => /invit/i.test(event.code)).map((event) => event.code);
    expect([...invitationEvents].sort()).toEqual([EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED, EMAIL_EVENT.CUSTOMER_INVITED, EMAIL_EVENT.INVITATION_EXPIRED, EMAIL_EVENT.INVITATION_RESENT, EMAIL_EVENT.STAFF_INVITED].sort());
  });
});
