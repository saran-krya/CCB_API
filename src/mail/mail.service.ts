import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { MailMessage, MailTemplate, MailTemplateResult } from './mail.interfaces';
import { ENV_KEY } from '../common/constants/env.constants';
import { TaskRunLogService } from '../task-run-log/task-run-log.service';
import { TaskRunKind } from '../task-run-log/entities/task-run.enums';
import { EffectiveSmtpConfig, SmtpConfigService } from './smtp-config.service';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: nodemailer.Transporter | null = null;
  /** The SMTP connection/credentials check for the current transporter: started by the first send, shared by every send after it,
   *  cleared on any failure (see verifyOnce). */
  private verification: Promise<void> | null = null;

  // `config` (ConfigService) is kept ONLY for `isConfigured()` below, unchanged from before this feature —
  // its one caller (account-invitation.service.ts's `capability()`) is a synchronous, env-only check that is
  // out of this feature's scope to touch. Every other read (building the transporter, resolving the "from"
  // address) goes through `smtpConfig` (SmtpConfigService) instead: DB override where a SUPER_ADMIN set one
  // via Platform Settings, the same environment variables as before otherwise — see its own doc comment for
  // the exact fallback contract. `fromAddress` is no longer computed once here: it can now change at runtime
  // (a DB override), so it is resolved fresh from the effective config on every send instead.
  constructor(
    private readonly config: ConfigService,
    private readonly taskRunLog: TaskRunLogService,
    private readonly smtpConfig: SmtpConfigService,
  ) {}

  /**
   * Whether the SMTP settings a send needs are all present (the same four getTransporter requires). It reads configuration only — it never
   * opens a connection — so it says "this server could try to send", not "the mail server is reachable". Used by the invitation screens to tell
   * an administrator, before they invite anyone, that no e-mail can go out until SMTP is configured.
   */
  isConfigured(): boolean {
    const required = [
      this.config.get<string>('SMTP_HOST'),
      this.config.get<string>('SMTP_PORT'),
      this.config.get<string>(ENV_KEY.SMTP_USER),
      this.config.get<string>('SMTP_PASSWORD'),
    ];
    return required.every((value) => typeof value === 'string' && value.trim().length > 0);
  }

  /**
   * Built lazily (not in the constructor) so a missing/invalid SMTP config fails the first send
   * attempt with a clear, logged error instead of crashing the whole app at boot — SMTP delivery is
   * a best-effort side effect of approval/deposit flows, never something that should stop the API
   * from starting. Logs config as loaded (host/port/user/from — never the password) exactly once,
   * the first time a transporter is actually needed. Takes the already-resolved effective config
   * (`smtpConfig.getEffectiveConfig()`, awaited by the caller) rather than reading it itself, so this
   * stays a cheap, synchronous cache check on every send after the first.
   */
  private getTransporter(effective: EffectiveSmtpConfig): nodemailer.Transporter {
    if (this.transporter) return this.transporter;

    const host = effective.host?.trim();
    const port = effective.port;
    const user = effective.user?.trim();
    const password = effective.password;

    if (!host || !port || !user || !password) {
      throw new Error(
        'SMTP is not configured — set SMTP_HOST, SMTP_PORT, SMTP_USER and SMTP_PASSWORD in the environment, or configure them in Platform Settings.',
      );
    }

    this.logger.log(
      `[SMTP] Configuration loaded — host=${host} port=${port} user=${maskEmail(user)} from=${maskEmail(effective.from)}`,
    );

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass: password },
    });

    return this.transporter;
  }

  /**
   * Clears the cached transporter and connection check so the NEXT send rebuilds both from the current
   * effective config instead of reusing stale host/port/credentials. Called by the Platform Settings SMTP
   * controller right after a config update is saved, so a changed setting takes effect immediately — without
   * this, a running instance would keep using whatever config it first built a transporter from until it was
   * restarted. Safe to call even when no transporter has been built yet.
   */
  invalidateTransporter(): void {
    this.transporter = null;
    this.verification = null;
  }

  /**
   * Low-level send — every email type in the app funnels through here, so SMTP wiring, the from
   * address, and error handling/logging live in exactly one place. Never throws: a delivery failure
   * is logged and reported back via the return value instead, so a caller (typically an event
   * listener running after a DB transaction has already committed) can record the failure for retry
   * without that failure ever propagating back into request/transaction handling.
   *
   * Logs each checkpoint a support engineer needs to tell "never tried", "auth/connection rejected"
   * and "server accepted the message" apart, without ever printing SMTP_PASSWORD or the recipient's
   * full address. Office 365 in particular can authenticate successfully and still reject the send
   * itself (e.g. SendAsDenied when SMTP_USER isn't permitted to send as SMTP_FROM) — that failure
   * surfaces from sendMail, not verify(), so it is reported here with the server's own response
   * text/code rather than a generic message.
   *
   * This funnel carries customer and account mail (activation links, the security-deposit link) as well as staff notices, so NO
   * preference or switch is applied here: a notification setting must never be able to stop a customer from activating their
   * account. A staff notification asks NotificationPolicyService whether it may be sent BEFORE it calls in.
   *
   * The SMTP connection and credentials are verified once per transporter rather than before every message (verifyOnce).
   */
  async send(message: MailMessage): Promise<{ sent: boolean; error?: string }> {
    const taskName = `email:${message.purpose ?? 'unspecified'}`;
    return this.taskRunLog.record(taskName, () => this.sendInternal(message), {
      kind: TaskRunKind.EMAIL,
      recipientDomain: domainOf(message.to),
      summarize: (result) => (result.sent ? null : result.error ?? 'send failed'),
      isFailure: (result) => !result.sent,
    });
  }

  private async sendInternal(message: MailMessage): Promise<{ sent: boolean; error?: string }> {
    const maskedTo = maskEmail(message.to);
    this.logger.log(`[SMTP] Attempting to send ${message.purpose ?? 'email'} to: ${maskedTo}`);

    let effective: EffectiveSmtpConfig;
    try {
      effective = await this.smtpConfig.getEffectiveConfig();
    } catch (err) {
      // Config could not even be resolved (e.g. a stored password override that no longer decrypts) —
      // reported the same way a missing config is, never thrown out of send().
      const error = err instanceof Error ? err.message : String(err);
      this.logger.error('[SMTP] Email sending failed');
      this.logger.error(`[SMTP] Error: ${error}`);
      return { sent: false, error };
    }

    let transporter: nodemailer.Transporter;
    try {
      transporter = this.getTransporter(effective);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.logger.error('[SMTP] Email sending failed');
      this.logger.error(`[SMTP] Error: ${error}`);
      return { sent: false, error };
    }

    try {
      await this.verifyOnce(transporter);
    } catch (err) {
      const error = describeSmtpError(err);
      this.logger.error('[SMTP] Email sending failed');
      this.logger.error(`[SMTP] Error: ${error}`);
      return { sent: false, error };
    }

    try {
      const info = await transporter.sendMail({
        from: effective.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
      // "Sent" means the mail server ACCEPTED the message for its recipient. nodemailer resolves even when the server refused some
      // recipient (it lists them in `rejected`), so the answer is read, never assumed: a message nobody accepted — or that any recipient
      // refused — is reported as not sent, and every caller that records "sent" (customer activation, and any e-mail flow added later) stays truthful.
      const rejectedCount = Array.isArray(info.rejected) ? info.rejected.length : 0;
      const acceptedCount = Array.isArray(info.accepted) ? info.accepted.length : null;
      if (rejectedCount > 0 || acceptedCount === 0) {
        const error = `The mail server did not accept the message for its recipient (accepted: ${acceptedCount ?? 'unknown'}, rejected: ${rejectedCount})`;
        this.logger.error('[SMTP] Email sending failed');
        this.logger.error(`[SMTP] Error: ${error}`);
        return { sent: false, error };
      }
      this.logger.log(`[SMTP] Email sent successfully - messageId: ${info.messageId}`);
      return { sent: true };
    } catch (err) {
      // The connection or credentials this transporter was verified with may no longer hold: check them again before the next message.
      this.verification = null;
      const error = describeSmtpError(err);
      this.logger.error('[SMTP] Email sending failed');
      this.logger.error(`[SMTP] Error: ${error}`);
      return { sent: false, error };
    }
  }

  /**
   * Checks the SMTP connection and credentials ONCE per transporter instead of before every message: the first send starts the
   * check, concurrent and later sends share its result, and any failure — of the check itself, or of a later sendMail — clears
   * it so the next message checks again (a rejected login or an unreachable server is reported as such, never hidden behind a
   * stale "verified"). Failure behaviour is unchanged: a failed check means nothing is sent and the error is returned.
   */
  private verifyOnce(transporter: nodemailer.Transporter): Promise<void> {
    if (!this.verification) {
      this.verification = transporter.verify().then(
        () => {
          this.logger.log('[SMTP] SMTP connection/auth successful');
        },
        (err: unknown) => {
          this.verification = null;
          throw err;
        },
      );
    }
    return this.verification;
  }

  /** Renders a template with its variables, then sends it — the one call site most callers need. */
  async sendTemplate<TVariables>(
    to: string,
    template: MailTemplate<TVariables>,
    variables: TVariables,
  ): Promise<{ sent: boolean; error?: string }> {
    const rendered: MailTemplateResult = template(variables);
    return this.send({ to, ...rendered });
  }
}

/** The domain portion of a recipient address, for `task_run_logs.recipient_domain` — see TaskRunLog's own
 *  doc comment on why that persisted, API-queryable table deliberately carries less than this file's own
 *  masked-address log line (`maskEmail` below). `undefined` (not stored) for a malformed address with no
 *  '@'. */
function domainOf(email: string): string | undefined {
  const at = email.indexOf('@');
  return at === -1 ? undefined : email.slice(at + 1);
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const maskedLocal = local.length <= 2 ? '*'.repeat(local.length) : `${local[0]}${'*'.repeat(local.length - 2)}${local[local.length - 1]}`;
  return `${maskedLocal}@${domain}`;
}

/**
 * Nodemailer/SMTP errors carry the server's own response text (`response`), SMTP status code
 * (`responseCode`) and a short error class (`code`, e.g. 'EAUTH') alongside `message` — none of
 * which ever include SMTP_PASSWORD or any credential. Surfacing them verbatim is what lets a
 * failure like Office 365's SendAsDenied (auth succeeds, then the send itself is rejected because
 * SMTP_USER isn't permitted to send as SMTP_FROM) be diagnosed from the log instead of collapsing
 * into a generic "failed to send".
 */
function describeSmtpError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { message?: string; code?: string; responseCode?: number; response?: string };
    const parts = [e.message].filter(Boolean) as string[];
    if (e.code) parts.push(`code=${e.code}`);
    if (e.responseCode) parts.push(`responseCode=${e.responseCode}`);
    if (e.response) parts.push(`response=${e.response}`);
    if (parts.length) return parts.join(' | ');
  }
  return err instanceof Error ? err.message : String(err);
}
