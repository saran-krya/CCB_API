import { ServiceUnavailableException } from '@nestjs/common';
import { DEFAULT_EMAIL_TEMPLATES } from './default-templates';
import { ACTIVE_EMAIL_EVENTS, EMAIL_EVENT_OWNER } from './email-events';
import { EMAIL_TEMPLATE_SCOPE_MESSAGE, EmailTemplateScopeService, builtInTemplateScopes } from './email-template-scope.service';
import { SYSTEM_TEMPLATE_KEY } from './email-template.constants';

describe('builtInTemplateScopes — the only evidence there is: the events that send a template', () => {
  const scopes = builtInTemplateScopes();

  it('the templates of the System events (invitations, activation, password recovery) are SYSTEM; the customer and workflow ones BUSINESS', () => {
    for (const key of [SYSTEM_TEMPLATE_KEY.STAFF_INVITATION, SYSTEM_TEMPLATE_KEY.INVITATION_RESENT, SYSTEM_TEMPLATE_KEY.INVITATION_EXPIRED, SYSTEM_TEMPLATE_KEY.ACCOUNT_ACTIVATED, SYSTEM_TEMPLATE_KEY.PASSWORD_RECOVERY]) {
      expect({ [key]: scopes.get(key) }).toEqual({ [key]: 'SYSTEM' });
    }
    for (const key of [SYSTEM_TEMPLATE_KEY.CUSTOMER_INVITATION, SYSTEM_TEMPLATE_KEY.CUSTOMER_DEPOSIT_INVITATION, SYSTEM_TEMPLATE_KEY.CUSTOMER_ACTIVATION, SYSTEM_TEMPLATE_KEY.CUSTOMER_SECURITY_DEPOSIT, SYSTEM_TEMPLATE_KEY.WORKFLOW_SLA_BREACH, SYSTEM_TEMPLATE_KEY.WORKFLOW_ESCALATION]) {
      expect({ [key]: scopes.get(key) }).toEqual({ [key]: 'BUSINESS' });
    }
  });

  it('every shipped built-in template key is classified — none is left to a guess — and only SYSTEM or BUSINESS is ever produced (no PLATFORM)', () => {
    for (const template of DEFAULT_EMAIL_TEMPLATES) expect({ [template.key]: scopes.has(template.key) }).toEqual({ [template.key]: true });
    expect([...new Set(scopes.values())].sort()).toEqual(['BUSINESS', 'SYSTEM']);
  });

  it('agrees with the event owners: a key a System event defaults to is never Business', () => {
    for (const event of ACTIVE_EMAIL_EVENTS.filter((candidate) => candidate.owner === EMAIL_EVENT_OWNER.PLATFORM && candidate.defaultTemplateKey)) {
      expect(scopes.get(event.defaultTemplateKey as string)).toBe('SYSTEM');
    }
  });
});

describe('EmailTemplateScopeService', () => {
  function build(columnExists: boolean, rows: Array<{ k: string; s: string | null }> = []) {
    const query = jest.fn(async (sql: string) => {
      if (/information_schema/.test(sql)) return columnExists ? [{ 1: 1 }] : [];
      if (/^SELECT DISTINCT/.test(sql)) return rows;
      return { affectedRows: 2 };
    });
    return { service: new EmailTemplateScopeService({ query } as never), query };
  }

  it('before the migration: nothing is stored, a read returns nothing, and a stamp is a 503 naming the migration — no write is attempted', async () => {
    const { service, query } = build(false);
    expect(await service.isInstalled()).toBe(false);
    expect((await service.storedScopes()).size).toBe(0);
    await expect(service.assign('NOTE', 'BUSINESS')).rejects.toThrow(new ServiceUnavailableException(EMAIL_TEMPLATE_SCOPE_MESSAGE.NOT_INSTALLED));
    expect(EMAIL_TEMPLATE_SCOPE_MESSAGE.NOT_INSTALLED).toContain('1799400000000-AddEmailTemplateScope');
    expect(await service.backfillBuiltIns()).toBe(0);
    expect(query.mock.calls.some(([sql]) => /^(UPDATE|INSERT)/.test(String(sql)))).toBe(false);
  });

  it('asks the database again only after a pause while the column is missing (it may be applied while the API runs), and never again once it is there', async () => {
    const { service, query } = build(true);
    expect(await service.isInstalled()).toBe(true);
    expect(await service.isInstalled()).toBe(true);
    expect(query.mock.calls.filter(([sql]) => /information_schema/.test(String(sql)))).toHaveLength(1);
  });

  it('after the migration: reads the stamped scopes, ignoring anything that is not SYSTEM or BUSINESS, and a key whose rows disagree is the System\'s', async () => {
    const { service } = build(true, [
      { k: 'A', s: 'BUSINESS' },
      { k: 'B', s: 'SYSTEM' },
      { k: 'C', s: 'PLATFORM' },
      { k: 'D', s: 'BUSINESS' },
      { k: 'D', s: 'SYSTEM' },
    ]);
    const scopes = await service.storedScopes();
    expect([...scopes.entries()].sort()).toEqual([['A', 'BUSINESS'], ['B', 'SYSTEM'], ['D', 'SYSTEM']]);
  });

  it('a stamp never overwrites a scope that is set, and only touches the key it is given', async () => {
    const { service, query } = build(true);
    await service.assign('NOTE', 'SYSTEM');
    const [sql, params] = query.mock.calls.find(([text]) => /^UPDATE/.test(String(text))) as unknown as [string, unknown[]];
    expect(sql).toMatch(/WHERE template_key = \? AND scope IS NULL/);
    expect(sql).toMatch(/updated_at = updated_at/); // classifying is not editing: the last-edited time does not move
    expect(params).toEqual(['SYSTEM', 'NOTE']);
  });

  it('the boot-time backfill stamps every built-in key from its events, only where no scope is set yet', async () => {
    const { service, query } = build(true);
    const stamped = await service.backfillBuiltIns();
    const updates = query.mock.calls.filter(([sql]) => /^UPDATE/.test(String(sql)));
    expect(updates).toHaveLength(builtInTemplateScopes().size);
    for (const [sql] of updates) expect(String(sql)).toMatch(/AND scope IS NULL/);
    expect(stamped).toBe(2 * builtInTemplateScopes().size);
  });
});
