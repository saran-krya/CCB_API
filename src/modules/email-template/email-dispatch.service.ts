import { Injectable, Logger, Optional } from '@nestjs/common';
import { MailService } from '../../mail/mail.service';
import { TaskRunKind } from '../../task-run-log/entities/task-run.enums';
import { TaskRunLogService } from '../../task-run-log/task-run-log.service';
import { NotificationPolicyService } from '../settings/notification-policy.service';
import { EmailEventBindingService } from './email-event-binding.service';
import {
  EMAIL_DELIVERY_OUTCOME,
  EMAIL_EVENT_MESSAGE,
  EMAIL_SKIP_REASON,
  EmailDeliveryOutcome,
  EmailSkipReason,
} from './email-event.constants';
import { BRANDING_PLACEHOLDERS, EmailEventDefinition, findEmailEvent } from './email-events';
import { TemplateResolution, resolveTemplateChain } from './email-template-resolution';
import { EmailTemplateService } from './email-template.service';
import { emailLocaleOf, maskEmailAddress } from './mail-text.util';

export interface EmailRecipient {
  /** The address the message goes to. */
  to: string;
  /** The recipient's language: `en`, `ar`, or a stored preference such as `Arabic` / `ar-AE`. Anything else is English. */
  locale?: string | null;
  /** A staff recipient's user id. When the event has a notification policy, the policy is asked about this user. */
  userId?: number;
}

export type EmailVariableValue = string | number | null | undefined;

export interface SendForEventOptions {
  /** The caller has already asked the notification policy for this recipient (it filters a whole batch up front), so it is not asked again. */
  policyChecked?: boolean;
}

export interface EmailDispatchResult {
  /** True only when the mail server accepted the message. */
  sent: boolean;
  /** Why it was not sent, when it failed (the mail server's own reason, a missing value, no usable template…). Never a link or a token. */
  error?: string;
  /** Set when nothing was sent ON PURPOSE (the event is switched off, a notification preference says no, the event is reserved). Not a failure. */
  skipped?: EmailSkipReason;
  eventCode: string;
  /** The key of the template the message was rendered from. */
  templateKey?: string;
  /** The language of that template (it may be English for an Arabic recipient when the assigned template has no Arabic version). */
  locale?: string;
}

/** What `prepareVariables` makes of the values a sender handed over. */
export interface PreparedVariables {
  /** Only the values of the event's contract, as text. Nothing else a caller passed ever reaches a template. */
  values: Record<string, string>;
  /** Required values that are missing or blank: the e-mail is not sent. */
  missingRequired: string[];
  /** Optional values that were not supplied at all: logged, and the message goes out with nothing in their place. */
  missingOptional: string[];
  /** Names the caller passed that the event does not know (and the branding does not own). Dropped. */
  ignored: string[];
}

/**
 * Checks the supplied values against an event's contract. A value is "missing" when it is undefined, null or — for a required value — blank. An
 * optional value that is present but empty (a customer with no last name) is accepted quietly: it was supplied, there was just nothing to say.
 */
export function prepareVariables(event: EmailEventDefinition, supplied: Readonly<Record<string, EmailVariableValue>>): PreparedVariables {
  const values: Record<string, string> = {};
  const missingRequired: string[] = [];
  const missingOptional: string[] = [];
  const known = new Set<string>(BRANDING_PLACEHOLDERS);

  for (const variable of event.variables) {
    known.add(variable.name);
    const raw = supplied[variable.name];
    const text = raw === undefined || raw === null ? undefined : String(raw);
    if (text !== undefined) values[variable.name] = text;
    if (variable.required) {
      if (text === undefined || text.trim() === '') missingRequired.push(variable.name);
    } else if (text === undefined) {
      missingOptional.push(variable.name);
    }
  }
  const ignored = Object.keys(supplied).filter((name) => !known.has(name));
  return { values, missingRequired, missingOptional, ignored };
}

const domainOf = (address: string | undefined): string | undefined => {
  if (!address) return undefined;
  const at = address.indexOf('@');
  return at === -1 ? undefined : address.slice(at + 1);
};

/**
 * The one way a business event sends an e-mail: `sendForEvent(eventCode, recipient, variables)`. A service names the event and hands over the
 * values; it never names a template. This service:
 *
 *   1. finds the event in the catalogue (an unknown event, and a reserved one, send nothing);
 *   2. checks the values against the event's contract — a required value that is missing stops the e-mail (recorded as failed), an optional one
 *      that is missing is logged and renders as nothing;
 *   3. reads the event's assignment: an optional event that is switched off is skipped (recorded with the reason); a mandatory event is always sent;
 *   4. for a staff notification, asks the notification policy (system switch + the recipient's own preference) — customer and transactional mail
 *      has no policy and can never be blocked by one;
 *   5. picks the template in the recipient's language: the assigned one, then the assigned one in English, then the event's built-in default in
 *      the recipient's language, then in English — and fails clearly when none is usable (resolveTemplateChain);
 *   6. renders it with the e-mail branding and sends it through the existing MailService.send, which records the attempt in the task run log with
 *      the event code, the template key and the outcome. Attempts that never reach MailService (a failure before sending, a skip) are recorded here.
 *
 * It never throws: every outcome comes back as a result, so a caller inside a business transaction's aftermath can record it without a
 * try/catch (exactly the contract MailService.send has).
 */
@Injectable()
export class EmailDispatchService {
  private readonly logger = new Logger(EmailDispatchService.name);

  constructor(
    private readonly templates: EmailTemplateService,
    private readonly bindings: EmailEventBindingService,
    private readonly mail: MailService,
    private readonly taskRunLog: TaskRunLogService,
    /** Present wherever the settings module is: it answers "may this staff notification be sent to this user?". */
    @Optional() private readonly policy?: NotificationPolicyService,
  ) {}

  async sendForEvent(
    eventCode: string,
    recipient: EmailRecipient,
    variables: Readonly<Record<string, EmailVariableValue>>,
    options: SendForEventOptions = {},
  ): Promise<EmailDispatchResult> {
    try {
      return await this.dispatch(eventCode, recipient, variables, options);
    } catch (error) {
      // Nothing above is supposed to throw; if something unforeseen does, the business flow still gets an answer instead of an exception.
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`E-mail event ${eventCode} failed unexpectedly: ${message}`);
      return { sent: false, error: message, eventCode };
    }
  }

  private async dispatch(
    eventCode: string,
    recipient: EmailRecipient,
    variables: Readonly<Record<string, EmailVariableValue>>,
    options: SendForEventOptions,
  ): Promise<EmailDispatchResult> {
    const event = findEmailEvent(eventCode);
    if (!event) {
      this.logger.error(`Unknown e-mail event "${eventCode}": nothing was sent`);
      return { sent: false, error: EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT, eventCode };
    }
    const to = recipient.to?.trim();
    const masked = to ? maskEmailAddress(to) : '(no address)';

    if (event.reserved) {
      this.logger.warn(`E-mail event ${event.code} is reserved (no business trigger yet): nothing was sent to ${masked}`);
      await this.recordWithoutSend(event, to, EMAIL_DELIVERY_OUTCOME.SKIPPED, 'Reserved event: it has no business trigger yet');
      return { sent: false, skipped: EMAIL_SKIP_REASON.RESERVED, eventCode: event.code };
    }

    const prepared = prepareVariables(event, variables);
    if (prepared.ignored.length > 0) this.logger.debug(`E-mail event ${event.code}: the values ${prepared.ignored.join(', ')} are not part of its contract and were ignored`);
    if (prepared.missingOptional.length > 0) {
      this.logger.warn(`E-mail event ${event.code} to ${masked}: optional value(s) not supplied, so they are blank in the message: ${prepared.missingOptional.join(', ')}`);
    }

    if (!to || !to.includes('@')) return this.fail(event, to, 'The recipient has no e-mail address');
    if (prepared.missingRequired.length > 0) {
      return this.fail(event, to, `Required value(s) missing for ${event.code}: ${prepared.missingRequired.join(', ')}`);
    }

    const binding = await this.bindings.getEffective(event.code);
    if (!binding.isEnabled) {
      this.logger.log(`E-mail event ${event.code} is switched off: nothing was sent to ${masked}`);
      await this.recordWithoutSend(event, to, EMAIL_DELIVERY_OUTCOME.SKIPPED, 'Skipped: the event is switched off', binding.templateKey ?? undefined);
      return { sent: false, skipped: EMAIL_SKIP_REASON.DISABLED, eventCode: event.code, templateKey: binding.templateKey ?? undefined };
    }

    if (event.notificationPolicy && recipient.userId !== undefined && !options.policyChecked && this.policy) {
      const allowed = await this.policy.allowedRecipients(event.notificationPolicy.category, event.notificationPolicy.channel, [recipient.userId]);
      if (!allowed.includes(recipient.userId)) {
        this.logger.debug(`E-mail event ${event.code}: not sent to ${masked} — e-mail notifications are switched off for the system or in their own preferences`);
        await this.recordWithoutSend(event, to, EMAIL_DELIVERY_OUTCOME.SKIPPED, 'Skipped: e-mail notifications are switched off for the system or by the recipient', binding.templateKey ?? undefined);
        return { sent: false, skipped: EMAIL_SKIP_REASON.POLICY, eventCode: event.code, templateKey: binding.templateKey ?? undefined };
      }
    }

    const locale = emailLocaleOf(recipient.locale);
    const resolution = await this.resolveTemplate(event, binding.templateKey, locale);
    if (!resolution.ok) {
      this.logger.error(`E-mail event ${event.code} to ${masked}: ${resolution.error}`);
      return this.fail(event, to, resolution.error, binding.templateKey ?? undefined);
    }
    if (resolution.fellBack) {
      this.logger.warn(
        `E-mail event ${event.code} to ${masked}: sent ${resolution.template.key} (${resolution.template.locale}) after passing over: ${resolution.skipped.join('; ')}`,
      );
    }

    const rendered = await this.templates.renderUsable(resolution.template, prepared.values);
    const result = await this.mail.send({
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      purpose: event.mailPurpose,
      eventCode: event.code,
      templateKey: resolution.template.key,
    });
    return { sent: result.sent, error: result.error, eventCode: event.code, templateKey: resolution.template.key, locale: resolution.template.locale };
  }

  /** Chooses the template of an event in a language (assigned → assigned in English → default → default in English). */
  resolveTemplate(event: EmailEventDefinition, assignedKey: string | null, locale: string): Promise<TemplateResolution> {
    return resolveTemplateChain(event, assignedKey, locale, (key, language) => this.templates.findUsable(key, language));
  }

  private async fail(event: EmailEventDefinition, to: string | undefined, error: string, templateKey?: string): Promise<EmailDispatchResult> {
    await this.recordWithoutSend(event, to, EMAIL_DELIVERY_OUTCOME.FAILED, error, templateKey);
    return { sent: false, error, eventCode: event.code, templateKey };
  }

  /** Writes the task-run-log row of an attempt that never reached MailService (a failure before sending, or a deliberate skip). */
  private async recordWithoutSend(
    event: EmailEventDefinition,
    to: string | undefined,
    outcome: EmailDeliveryOutcome,
    summary: string,
    templateKey?: string,
  ): Promise<void> {
    try {
      await this.taskRunLog.record(`email:${event.mailPurpose}`, async () => outcome, {
        kind: TaskRunKind.EMAIL,
        recipientDomain: domainOf(to),
        eventCode: event.code,
        templateKey,
        summarize: () => summary,
        isFailure: () => outcome === EMAIL_DELIVERY_OUTCOME.FAILED,
        outcome: () => outcome,
      });
    } catch (error) {
      this.logger.error(`The e-mail attempt of ${event.code} could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
