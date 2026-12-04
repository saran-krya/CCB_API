import { INVITATION_WEB_PATH } from '../account-invitation/account-invitation.constants';
import { findDefaultTemplate } from './default-templates';
import { EmailBranding } from './email-branding';
import {
  ACTIVE_EMAIL_EVENTS,
  BRANDING_PLACEHOLDERS,
  EMAIL_EVENT,
  EMAIL_EVENT_CODE_PATTERN,
  EMAIL_EVENTS,
  EmailSampleContext,
  findEmailEvent,
  generalSampleValues,
  sampleValuesFor,
  supportedPlaceholders,
  unsupportedPlaceholders,
} from './email-events';
import { EMAIL_LOCALES, RECOVERY_WEB_PATH, SYSTEM_TEMPLATE_KEYS, TEMPLATE_PLACEHOLDER_NAMES } from './email-template.constants';
import { describeDuration } from './mail-text.util';
import { renderEmail } from './template-renderer';

const BRANDING: EmailBranding = { companyName: 'Acme', logoUrl: null, headerColor: '#1F2937', buttonColor: '#185FA5', footerText: null };
const context = (locale: 'en' | 'ar'): EmailSampleContext => ({ locale, portalBaseUrl: 'https://portal.example.test', now: new Date('2026-11-24T10:00:00Z') });

describe('the e-mail event catalogue', () => {
  const MANDATORY = [
    EMAIL_EVENT.STAFF_INVITED,
    EMAIL_EVENT.CUSTOMER_INVITED,
    EMAIL_EVENT.CUSTOMER_DEPOSIT_INVITED,
    EMAIL_EVENT.INVITATION_RESENT,
    EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED,
    EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK,
    EMAIL_EVENT.CUSTOMER_DEPOSIT_PAYMENT_LINK,
  ];

  it('lists every event code once, and every code in EMAIL_EVENT is defined', () => {
    const codes = EMAIL_EVENTS.map((event) => event.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect([...codes].sort()).toEqual(Object.values(EMAIL_EVENT).sort());
    for (const code of codes) expect(code).toMatch(EMAIL_EVENT_CODE_PATTERN);
    expect(findEmailEvent('NOT_AN_EVENT')).toBeUndefined();
  });

  it('has the twelve events that send today and the eleven reserved contracts', () => {
    expect(ACTIVE_EMAIL_EVENTS).toHaveLength(12);
    const reserved = EMAIL_EVENTS.filter((event) => event.reserved).map((event) => event.code).sort();
    expect(reserved).toEqual(
      [
        EMAIL_EVENT.REGISTRATION_SUBMITTED,
        EMAIL_EVENT.REGISTRATION_REJECTED,
        EMAIL_EVENT.BILL_GENERATED,
        EMAIL_EVENT.PAYMENT_RECEIPT,
        EMAIL_EVENT.SERVICE_AGREEMENT_ACTIVATED,
        EMAIL_EVENT.SERVICE_AGREEMENT_SUSPENDED,
        EMAIL_EVENT.SERVICE_AGREEMENT_TERMINATED,
        EMAIL_EVENT.METER_READING_ANOMALY,
        EMAIL_EVENT.MISSING_DTU,
        EMAIL_EVENT.FIELD_INSPECTION_REQUESTED,
        EMAIL_EVENT.APPROVAL_REQUESTED,
      ].sort(),
    );
  });

  it('a reserved event has no built-in template, is never mandatory and still carries a contract', () => {
    for (const event of EMAIL_EVENTS.filter((entry) => entry.reserved)) {
      expect(event.defaultTemplateKey).toBeNull();
      expect(event.mandatory).toBe(false);
      expect(event.variables.length).toBeGreaterThan(0);
      expect(event.description).toMatch(/Reserved/);
    }
  });

  it('the invitations, password recovery and the customer activation links are mandatory; the notices are not', () => {
    expect(EMAIL_EVENTS.filter((event) => event.mandatory).map((event) => event.code).sort()).toEqual([...MANDATORY].sort());
  });

  it('only the staff notices (the workflow notices and the integration alert) ask the notification policy (customer and transactional mail never does)', () => {
    const withPolicy = EMAIL_EVENTS.filter((event) => event.notificationPolicy && !event.reserved).map((event) => event.code);
    expect(withPolicy.sort()).toEqual([EMAIL_EVENT.INTEGRATION_ALERT, EMAIL_EVENT.WORKFLOW_ESCALATED, EMAIL_EVENT.WORKFLOW_SLA_BREACHED].sort());
    for (const event of EMAIL_EVENTS.filter((entry) => entry.notificationPolicy)) expect(event.notificationPolicy?.channel).toBe('email');
  });

  it('keeps the send-log label of every flow exactly as it was before the catalogue existed', () => {
    const purposes = Object.fromEntries(ACTIVE_EMAIL_EVENTS.map((event) => [event.code, event.mailPurpose]));
    expect(purposes).toEqual({
      STAFF_INVITED: 'account invitation',
      CUSTOMER_INVITED: 'account invitation',
      CUSTOMER_DEPOSIT_INVITED: 'account invitation',
      INVITATION_RESENT: 'account invitation',
      INVITATION_EXPIRED: 'invitation expired',
      ACCOUNT_ACTIVATED: 'account activated',
      PASSWORD_RECOVERY_REQUESTED: 'password recovery',
      CUSTOMER_ACTIVATION_LINK: 'customer activation',
      CUSTOMER_DEPOSIT_PAYMENT_LINK: 'customer security deposit',
      WORKFLOW_SLA_BREACHED: 'workflow SLA breach',
      WORKFLOW_ESCALATED: 'workflow escalation',
      INTEGRATION_ALERT: 'integration alert',
    });
  });

  describe('initial identity mappings', () => {
    it('every active event defaults to a built-in template that exists in both languages', () => {
      for (const event of ACTIVE_EMAIL_EVENTS) {
        expect(event.defaultTemplateKey).not.toBeNull();
        expect(SYSTEM_TEMPLATE_KEYS.has(event.defaultTemplateKey as string)).toBe(true);
        for (const locale of EMAIL_LOCALES) expect(findDefaultTemplate(event.defaultTemplateKey as string, locale)).toBeDefined();
      }
    });

    it('the staged migration seeds exactly the catalogue defaults (so applying it changes no e-mail)', () => {
      // The migration is staged in src/migrations-pending until it is approved; once moved it lives in src/migrations — either way it is found here.
      let loaded: { AddEmailEventBindings1799100000000: { INITIAL_BINDINGS: ReadonlyArray<readonly [string, string]> } } | undefined;
      for (const folder of ['migrations-pending', 'migrations']) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          loaded = require(`../../${folder}/1799100000000-AddEmailEventBindings`);
          break;
        } catch {
          // try the other folder
        }
      }
      expect(loaded).toBeDefined();
      const seeded = Object.fromEntries(loaded!.AddEmailEventBindings1799100000000.INITIAL_BINDINGS);
      // The seed is a frozen copy of the events that sent when the migration was written. An event added since is not in it: it needs no row,
      // because a missing assignment means the event's built-in template and EmailEventBindingService.ensureBindings writes the row at start.
      const ADDED_AFTER_THE_MIGRATION: string[] = [EMAIL_EVENT.INTEGRATION_ALERT];
      expect(seeded).toEqual(Object.fromEntries(ACTIVE_EMAIL_EVENTS.filter((event) => !ADDED_AFTER_THE_MIGRATION.includes(event.code)).map((event) => [event.code, event.defaultTemplateKey])));
    });
  });

  describe('variable contracts', () => {
    it('every variable of an active event is a supported placeholder, with a description and a sample in both languages', () => {
      for (const event of ACTIVE_EMAIL_EVENTS) {
        for (const variable of event.variables) {
          expect(TEMPLATE_PLACEHOLDER_NAMES.has(variable.name)).toBe(true);
          expect(variable.description.length).toBeGreaterThan(0);
          for (const locale of EMAIL_LOCALES) expect(variable.sample(context(locale)).length).toBeGreaterThan(0);
        }
        expect(new Set(event.variables.map((variable) => variable.name)).size).toBe(event.variables.length);
      }
    });

    it('every supported placeholder is supplied by at least one active event or by the branding', () => {
      const supplied = new Set<string>(BRANDING_PLACEHOLDERS);
      for (const event of ACTIVE_EMAIL_EVENTS) for (const variable of event.variables) supplied.add(variable.name);
      for (const name of TEMPLATE_PLACEHOLDER_NAMES) expect(supplied.has(name)).toBe(true);
    });

    it("a template written for an event may use the event's own variables and the branding's, nothing else", () => {
      const recovery = findEmailEvent(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED)!;
      expect(supportedPlaceholders(recovery).has('recoveryLink')).toBe(true);
      expect(supportedPlaceholders(recovery).has('companyName')).toBe(true);
      expect(unsupportedPlaceholders(recovery, 'Hi {{firstName}}', '<a href="{{invitationLink}}">{{ signInLink }}</a> {{recoveryLink}} {{invitationLink}}', null)).toEqual([
        'invitationLink',
        'signInLink',
      ]);
      expect(unsupportedPlaceholders(recovery, null, undefined, '')).toEqual([]);
    });

    it("every active event's default template (both languages) uses only what the event supplies and contains every required value", () => {
      for (const event of ACTIVE_EMAIL_EVENTS) {
        for (const locale of EMAIL_LOCALES) {
          const template = findDefaultTemplate(event.defaultTemplateKey as string, locale)!;
          expect(unsupportedPlaceholders(event, template.subject, template.bodyHtml)).toEqual([]);
          for (const variable of event.variables.filter((entry) => entry.required)) {
            expect(`${template.subject}\n${template.bodyHtml}`).toContain(`{{${variable.name}}}`);
          }
        }
      }
    });

    it("renders every active event's default template from the event's own samples with nothing left over — in both languages", () => {
      for (const event of ACTIVE_EMAIL_EVENTS) {
        for (const locale of EMAIL_LOCALES) {
          const template = findDefaultTemplate(event.defaultTemplateKey as string, locale)!;
          const rendered = renderEmail(template, sampleValuesFor(event, context(locale)), { locale, branding: BRANDING });
          expect(`${rendered.subject}\n${rendered.html}\n${rendered.text}`).not.toContain('{{');
          expect(rendered.subject.length).toBeGreaterThan(0);
          if (locale === 'ar') expect(rendered.html).toContain('dir="rtl"');
        }
      }
    });
  });

  describe('sample values', () => {
    it('Password Recovery has a recovery link sample (the preview and the test e-mail no longer show an empty link)', () => {
      const recovery = findEmailEvent(EMAIL_EVENT.PASSWORD_RECOVERY_REQUESTED)!;
      for (const locale of EMAIL_LOCALES) {
        const values = sampleValuesFor(recovery, context(locale));
        expect(values.recoveryLink).toBe(`https://portal.example.test${RECOVERY_WEB_PATH}?token=SAMPLE-LINK-THAT-DOES-NOT-WORK`);
        const template = findDefaultTemplate('PASSWORD_RECOVERY', locale)!;
        const rendered = renderEmail(template, values, { locale, branding: BRANDING });
        expect(rendered.html).toContain(`href="https://portal.example.test${RECOVERY_WEB_PATH}?token=SAMPLE-LINK-THAT-DOES-NOT-WORK"`);
        expect(rendered.html).not.toContain('href=""');
        expect(rendered.text).toContain('SAMPLE-LINK-THAT-DOES-NOT-WORK');
      }
    });

    it('uses sample links that do not work, on the portal address given', () => {
      const staff = sampleValuesFor(findEmailEvent(EMAIL_EVENT.STAFF_INVITED)!, context('en'));
      expect(staff.invitationLink).toBe(`https://portal.example.test${INVITATION_WEB_PATH.ACCEPT}?token=SAMPLE-LINK-THAT-DOES-NOT-WORK`);
      expect(staff.firstName).toBe('Sara');
      expect(sampleValuesFor(findEmailEvent(EMAIL_EVENT.STAFF_INVITED)!, context('ar')).firstName).toBe('سارة');
    });

    it('has a sample of every placeholder for a preview that is not tied to an event, and none for the branding-owned ones', () => {
      const values = generalSampleValues(context('en'));
      for (const name of TEMPLATE_PLACEHOLDER_NAMES) {
        if (BRANDING_PLACEHOLDERS.has(name)) expect(values).not.toHaveProperty(name);
        else expect(values[name]).toBeTruthy();
      }
      expect(values.recoveryLink).toContain('/reset-password?token=');
    });

    it('writes the legacy activation lifetime like the e-mail always did ("in 48 hours") and in Arabic for an Arabic recipient', () => {
      expect(describeDuration('48h', 'en')).toBe('in 48 hours');
      expect(describeDuration('1h', 'en')).toBe('in 1 hour');
      expect(describeDuration('2d', 'en')).toBe('in 2 days');
      expect(describeDuration('30m', 'en')).toBe('in 30 minutes');
      expect(describeDuration('48h', 'ar')).toBe('خلال 48 ساعة');
      expect(describeDuration('soon', 'en')).toBe('in soon');
      const activation = findEmailEvent(EMAIL_EVENT.CUSTOMER_ACTIVATION_LINK)!;
      expect(sampleValuesFor(activation, context('en')).expiryTime).toBe('in 48 hours');
    });
  });
});
