import { EMAIL_EVENT, findEmailEvent } from './email-events';
import { UsableTemplate, resolveTemplateChain } from './email-template-resolution';

// STAFF_INVITED: default template STAFF_INVITATION; supplies firstName, lastName, email, invitedBy, invitationLink, expiryTime (+ the branding's two).
const event = findEmailEvent(EMAIL_EVENT.STAFF_INVITED)!;

const template = (key: string, locale: string, overrides: Partial<UsableTemplate> = {}): UsableTemplate => ({
  key,
  locale,
  subject: 'Hello {{firstName}}',
  bodyHtml: '<p>{{invitationLink}}</p>',
  bodyText: null,
  source: 'stored',
  ...overrides,
});

const lookupOf =
  (...templates: UsableTemplate[]) =>
  (key: string, locale: string): UsableTemplate | null =>
    templates.find((entry) => entry.key === key && entry.locale === locale) ?? null;

describe('resolveTemplateChain — which template an event sends', () => {
  it('1. the assigned template in the recipient\'s language comes first', async () => {
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'ar', lookupOf(template('MY_INVITE', 'ar'), template('MY_INVITE', 'en'), template('STAFF_INVITATION', 'ar')));
    expect(result).toMatchObject({ ok: true, assigned: true, fellBack: false });
    expect(result.ok && result.template).toMatchObject({ key: 'MY_INVITE', locale: 'ar' });
  });

  it('2. the assigned template in English when it has no version in the recipient\'s language', async () => {
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'ar', lookupOf(template('MY_INVITE', 'en'), template('STAFF_INVITATION', 'ar')));
    expect(result).toMatchObject({ ok: true, assigned: true, fellBack: true });
    expect(result.ok && result.template).toMatchObject({ key: 'MY_INVITE', locale: 'en' });
    expect(result.ok && result.skipped).toEqual(['MY_INVITE (ar): no active template']);
  });

  it('3. the event\'s default template in the recipient\'s language when the assigned template is not usable in either language', async () => {
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'ar', lookupOf(template('STAFF_INVITATION', 'ar', { source: 'shipped' }), template('STAFF_INVITATION', 'en', { source: 'shipped' })));
    expect(result).toMatchObject({ ok: true, assigned: false, fellBack: true });
    expect(result.ok && result.template).toMatchObject({ key: 'STAFF_INVITATION', locale: 'ar' });
  });

  it('4. the event\'s default template in English as the last resort', async () => {
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'ar', lookupOf(template('STAFF_INVITATION', 'en', { source: 'shipped' })));
    expect(result.ok && result.template).toMatchObject({ key: 'STAFF_INVITATION', locale: 'en' });
    expect(result.ok && result.fellBack).toBe(true);
  });

  it('5. fails clearly when nothing usable exists, and never reaches for an unrelated template', async () => {
    const lookup = jest.fn(lookupOf(template('SOMETHING_ELSE', 'en'), template('SOMETHING_ELSE', 'ar')));
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'ar', lookup);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain('STAFF_INVITED');
    expect(!result.ok && result.error).toContain('MY_INVITE (ar)');
    expect(!result.ok && result.error).toContain('STAFF_INVITATION (en)');
    const asked = lookup.mock.calls.map(([key, locale]) => `${key}/${locale}`);
    expect(asked).toEqual(['MY_INVITE/ar', 'MY_INVITE/en', 'STAFF_INVITATION/ar', 'STAFF_INVITATION/en']);
  });

  it('asks in exactly that order, once each — an English recipient is not asked twice, and an assigned default is not asked again as the default', async () => {
    const lookup = jest.fn(lookupOf());
    await resolveTemplateChain(event, 'MY_INVITE', 'en', lookup);
    expect(lookup.mock.calls.map(([key, locale]) => `${key}/${locale}`)).toEqual(['MY_INVITE/en', 'STAFF_INVITATION/en']);

    lookup.mockClear();
    await resolveTemplateChain(event, 'STAFF_INVITATION', 'ar', lookup);
    expect(lookup.mock.calls.map(([key, locale]) => `${key}/${locale}`)).toEqual(['STAFF_INVITATION/ar', 'STAFF_INVITATION/en']);
  });

  it('passes over a template that uses a value the event does not supply (it would go out with a blank) and says why', async () => {
    const incompatible = template('MY_INVITE', 'ar', { bodyHtml: '<a href="{{recoveryLink}}">reset</a>' });
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'ar', lookupOf(incompatible, template('STAFF_INVITATION', 'ar', { source: 'shipped' })));
    expect(result).toMatchObject({ ok: true, assigned: false, fellBack: true });
    expect(result.ok && result.skipped[0]).toContain('{{recoveryLink}}');
  });

  it('the branding\'s own values are always allowed, and a plain-text version is checked too', async () => {
    const withBranding = template('MY_INVITE', 'en', { subject: 'Welcome to {{companyName}}', bodyHtml: '<td bgcolor="{{buttonColor}}">{{invitationLink}}</td>' });
    expect((await resolveTemplateChain(event, 'MY_INVITE', 'en', lookupOf(withBranding))).ok).toBe(true);
    const badText = template('MY_INVITE', 'en', { bodyText: 'Pay {{depositAmount}}' });
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'en', lookupOf(badText, template('STAFF_INVITATION', 'en', { source: 'shipped' })));
    expect(result.ok && result.template.key).toBe('STAFF_INVITATION');
  });

  it('uses the event\'s default when nothing is assigned (a null key)', async () => {
    const result = await resolveTemplateChain(event, null, 'en', lookupOf(template('STAFF_INVITATION', 'en', { source: 'shipped' })));
    expect(result).toMatchObject({ ok: true, assigned: false, fellBack: false });
  });

  it('accepts an asynchronous lookup (the real one reads the database)', async () => {
    const result = await resolveTemplateChain(event, 'MY_INVITE', 'en', async (key, locale) => (key === 'MY_INVITE' && locale === 'en' ? template(key, locale) : null));
    expect(result.ok && result.template.key).toBe('MY_INVITE');
  });
});
