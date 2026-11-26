import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { MailService } from '../../mail/mail.service';
import { TaskRunKind } from '../../task-run-log/entities/task-run.enums';
import { TaskRunLog } from '../../task-run-log/entities/task-run-log.entity';
import { User } from '../user/entities/user.entity';
import { UserService } from '../user/user.service';
import { EmailEventBindingService, EmailEventHistoryEntry } from './email-event-binding.service';
import { EmailDispatchService } from './email-dispatch.service';
import {
  EMAIL_DELIVERY_OUTCOME,
  EMAIL_EVENT_AUDIT_ACTION,
  EMAIL_EVENT_AUDIT_MODULE,
  EMAIL_EVENT_MESSAGE,
  EMAIL_EVENT_STATS_WINDOW_HOURS,
} from './email-event.constants';
import { EMAIL_EVENTS, EmailEventDefinition, EmailEventOwner, findEmailEvent, sampleValuesFor, supportedPlaceholders, unsupportedPlaceholders } from './email-events';
import { UsableTemplate, resolveTemplateChain } from './email-template-resolution';
import { EMAIL_LOCALES, EMAIL_TEMPLATE_MESSAGE, isRtlLocale } from './email-template.constants';
import { EmailTemplateService } from './email-template.service';
import { findDefaultTemplate } from './default-templates';
import { EmailTemplate } from './entities/email-template.entity';
import { maskEmailAddress } from './mail-text.util';
import { EmailEventPreviewDto } from './dto/email-event.dto';

export interface EmailEventVariableView {
  name: string;
  required: boolean;
  description: string;
  /** What a preview or a test e-mail puts in its place, in each language. */
  sample: { en: string; ar: string };
}

export interface CompatibleTemplateView {
  key: string;
  /** The English name of the template (or the first language's, when there is no English one). */
  name: string;
  isSystem: boolean;
  locales: Array<{ locale: string; isActive: boolean }>;
}

/** What the event would send in one language right now, were it fired. */
export interface EmailEventLanguageResolution {
  locale: string;
  /** The key of the template that would be used, or null when none is usable. */
  templateKey: string | null;
  /** `custom`: an active stored template. `shipped`: the built-in words. `none`: nothing usable. */
  source: 'custom' | 'shipped' | 'none';
  /** True when the assigned template could not be used in this language and something else (English, or the event's default) would be. */
  fellBack: boolean;
  /** The language of the template that would be used (English for an Arabic recipient when the assigned template has no Arabic version). */
  usedLocale: string | null;
}

export interface EmailEventView {
  code: string;
  /** Who administers this event: PLATFORM (system / authentication / account / security mail: the platform administrator) or BUSINESS (customer, billing, workflow and operations mail: the business administrator). */
  owner: EmailEventOwner;
  module: string;
  label: string;
  description: string;
  audience: string;
  mandatory: boolean;
  reserved: boolean;
  notificationCategory: string | null;
  defaultTemplateKey: string | null;
  variables: EmailEventVariableView[];
  /** Null for a reserved event: nothing can be assigned to it. */
  assignment: {
    templateKey: string | null;
    templateName: string | null;
    isEnabled: boolean;
    /** True while the event sends its built-in template. */
    isDefault: boolean;
    /** False when no row is stored yet (the built-in default is in effect). */
    persisted: boolean;
    /** What each language would send now. A `fellBack` or `none` entry is the "no active assignment" warning. */
    resolution: EmailEventLanguageResolution[];
    updatedAt: Date | null;
    updatedBy: { id: number; name: string | null } | null;
  } | null;
  compatibleTemplates: CompatibleTemplateView[];
  /** Attempts of the last EMAIL_EVENT_STATS_WINDOW_HOURS hours (test e-mails are not counted). */
  stats: { sent: number; failed: number; skipped: number };
}

export interface EmailEventListView {
  /** False until migration 1799100000000 has been applied: events then send their built-in template and nothing can be assigned yet. */
  assignmentsAvailable: boolean;
  /** False when the task run log has no event columns yet (the same migration): the counts below are then all zero. */
  statsAvailable: boolean;
  statsWindowHours: number;
  events: EmailEventView[];
}

export interface EmailEventPreview {
  subject: string;
  html: string;
  text: string;
  /** The language of the template that was rendered. */
  locale: string;
  requestedLocale: string;
  direction: 'ltr' | 'rtl';
  templateKey: string;
  /** True when the template shown is the assigned one (false: the event's default took over). */
  assigned: boolean;
  /** True when something earlier in the order was passed over (see `skipped`). */
  fellBack: boolean;
  skipped: string[];
}

/**
 * What the Event Assignments screen reads and the three actions it offers besides changing an assignment: the catalogue joined with the
 * assignments, the templates each event can use, what each language would send now, the last day's counts, and a preview and a test e-mail
 * written from the event's own sample values. Nothing here exposes a recipient address: the counts come from the task run log, which keeps
 * only the domain of an address, and a test e-mail goes to the signed-in administrator's own address only.
 */
@Injectable()
export class EmailEventAdminService {
  private readonly logger = new Logger(EmailEventAdminService.name);

  constructor(
    @InjectRepository(EmailTemplate) private readonly templateRows: Repository<EmailTemplate>,
    @InjectRepository(TaskRunLog) private readonly taskRuns: Repository<TaskRunLog>,
    private readonly bindings: EmailEventBindingService,
    private readonly dispatch: EmailDispatchService,
    private readonly templates: EmailTemplateService,
    private readonly users: UserService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  async list(): Promise<EmailEventListView> {
    const [effective, rows, assignmentsAvailable, statsResult] = await Promise.all([
      this.bindings.getAllEffective(),
      this.templateRows.find(),
      this.bindings.isAvailable(),
      this.statsByEvent(),
    ]);

    const byKeyLocale = new Map(rows.map((row) => [`${row.key}|${row.locale}`, row]));
    const lookup = (key: string, locale: string): UsableTemplate | null => {
      const stored = byKeyLocale.get(`${key}|${locale}`);
      if (stored?.isActive) return { key, locale: stored.locale, subject: stored.subject, bodyHtml: stored.bodyHtml, bodyText: stored.bodyText, source: 'stored' };
      const shipped = findDefaultTemplate(key, locale);
      return shipped ? { key, locale: shipped.locale, subject: shipped.subject, bodyHtml: shipped.bodyHtml, bodyText: null, source: 'shipped' } : null;
    };

    const byKey = new Map<string, EmailTemplate[]>();
    for (const row of rows) byKey.set(row.key, [...(byKey.get(row.key) ?? []), row]);

    const updaterIds = [...new Set(effective.map((entry) => entry.updatedBy).filter((id): id is number => typeof id === 'number'))];
    const updaters = updaterIds.length > 0 ? await this.dataSource.getRepository(User).find({ where: { id: In(updaterIds) }, withDeleted: true, select: { id: true, firstName: true, lastName: true } }) : [];
    const nameOf = new Map(updaters.map((user) => [user.id, [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || null]));

    const sampleContext = (locale: 'en' | 'ar') => this.templates.sampleContext(locale);
    const events: EmailEventView[] = [];

    for (const event of EMAIL_EVENTS) {
      const binding = effective.find((entry) => entry.eventCode === event.code);
      let assignment: EmailEventView['assignment'] = null;

      if (!event.reserved && binding) {
        const resolution: EmailEventLanguageResolution[] = [];
        for (const locale of EMAIL_LOCALES) {
          const resolved = await resolveTemplateChain(event, binding.templateKey, locale, lookup);
          resolution.push(
            resolved.ok
              ? {
                  locale,
                  templateKey: resolved.template.key,
                  source: resolved.template.source === 'stored' ? 'custom' : 'shipped',
                  fellBack: resolved.fellBack,
                  usedLocale: resolved.template.locale,
                }
              : { locale, templateKey: null, source: 'none', fellBack: true, usedLocale: null },
          );
        }
        const assignedRows = binding.templateKey ? (byKey.get(binding.templateKey) ?? []) : [];
        assignment = {
          templateKey: binding.templateKey,
          templateName: assignedRows.find((row) => row.locale === 'en')?.name ?? assignedRows[0]?.name ?? null,
          isEnabled: binding.isEnabled,
          isDefault: binding.templateKey === event.defaultTemplateKey,
          persisted: binding.persisted,
          resolution,
          updatedAt: binding.updatedAt,
          updatedBy: binding.updatedBy === null ? null : { id: binding.updatedBy, name: nameOf.get(binding.updatedBy) ?? null },
        };
      }

      events.push({
        code: event.code,
        owner: event.owner,
        module: event.module,
        label: event.label,
        description: event.description,
        audience: event.audience,
        mandatory: event.mandatory,
        reserved: event.reserved,
        notificationCategory: event.notificationPolicy?.category ?? null,
        defaultTemplateKey: event.defaultTemplateKey,
        variables: event.variables.map((variable) => ({
          name: variable.name,
          required: variable.required,
          description: variable.description,
          sample: { en: variable.sample(sampleContext('en')), ar: variable.sample(sampleContext('ar')) },
        })),
        assignment,
        compatibleTemplates: event.reserved ? [] : this.compatibleTemplates(event, byKey),
        stats: statsResult.counts.get(event.code) ?? { sent: 0, failed: 0, skipped: 0 },
      });
    }

    return { assignmentsAvailable, statsAvailable: statsResult.available, statsWindowHours: EMAIL_EVENT_STATS_WINDOW_HOURS, events };
  }

  async get(code: string): Promise<EmailEventView> {
    const view = (await this.list()).events.find((event) => event.code === code);
    if (!view) throw new NotFoundException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    return view;
  }

  /** The templates (by key) whose every language uses only what the event supplies. A key with one incompatible language is not offered at all. */
  private compatibleTemplates(event: EmailEventDefinition, byKey: Map<string, EmailTemplate[]>): CompatibleTemplateView[] {
    const compatible: CompatibleTemplateView[] = [];
    for (const [key, rows] of byKey) {
      if (rows.some((row) => unsupportedPlaceholders(event, row.subject, row.bodyHtml, row.bodyText).length > 0)) continue;
      compatible.push({
        key,
        name: rows.find((row) => row.locale === 'en')?.name ?? rows[0].name,
        isSystem: rows.some((row) => row.isSystem),
        locales: [...rows].sort((a, b) => a.locale.localeCompare(b.locale)).map((row) => ({ locale: row.locale, isActive: row.isActive })),
      });
    }
    // Built-in templates first (the event's own default at the very top), then custom ones, each group by key.
    return compatible.sort((a, b) => Number(b.key === event.defaultTemplateKey) - Number(a.key === event.defaultTemplateKey) || Number(b.isSystem) - Number(a.isSystem) || a.key.localeCompare(b.key));
  }

  /** Attempts of one window per event and outcome, from the task run log. Unavailable (all zero) while the log has no event columns. */
  private async statsByEvent(): Promise<{ available: boolean; counts: Map<string, { sent: number; failed: number; skipped: number }> }> {
    const counts = new Map<string, { sent: number; failed: number; skipped: number }>();
    try {
      const since = new Date(Date.now() - EMAIL_EVENT_STATS_WINDOW_HOURS * 60 * 60 * 1000);
      const rows = await this.taskRuns
        .createQueryBuilder('t')
        .select('t.eventCode', 'eventCode')
        .addSelect('t.outcome', 'outcome')
        .addSelect('COUNT(*)', 'count')
        .where('t.kind = :kind', { kind: TaskRunKind.EMAIL })
        .andWhere('t.eventCode IS NOT NULL')
        .andWhere('t.startedAt >= :since', { since })
        .groupBy('t.eventCode')
        .addGroupBy('t.outcome')
        .getRawMany<{ eventCode: string; outcome: string | null; count: string }>();
      for (const row of rows) {
        const entry = counts.get(row.eventCode) ?? { sent: 0, failed: 0, skipped: 0 };
        const count = Number(row.count);
        if (row.outcome === EMAIL_DELIVERY_OUTCOME.SENT) entry.sent += count;
        else if (row.outcome === EMAIL_DELIVERY_OUTCOME.FAILED) entry.failed += count;
        else if (row.outcome === EMAIL_DELIVERY_OUTCOME.SKIPPED) entry.skipped += count;
        counts.set(row.eventCode, entry);
      }
      return { available: true, counts };
    } catch (error) {
      this.logger.warn(`The e-mail counts could not be read (the task run log has no event columns yet?): ${error instanceof Error ? error.message : String(error)}`);
      return { available: false, counts };
    }
  }

  history(code: string): Promise<EmailEventHistoryEntry[]> {
    return this.bindings.history(code);
  }

  // ── Preview and test e-mail ───────────────────────────────────────────────────────────────────

  /** Renders what an event would send in a language — the assigned template, or `templateKey` to try one before assigning it — from the event's own samples. */
  async preview(code: string, dto: EmailEventPreviewDto): Promise<EmailEventPreview> {
    const { resolution, rendered } = await this.render(code, dto);
    return {
      ...rendered,
      locale: resolution.template.locale,
      requestedLocale: dto.locale,
      direction: isRtlLocale(resolution.template.locale) ? 'rtl' : 'ltr',
      templateKey: resolution.template.key,
      assigned: resolution.assigned,
      fellBack: resolution.fellBack,
      skipped: resolution.skipped,
    };
  }

  /** Sends that same preview to the signed-in administrator's OWN address and nobody else's (read from their account, never from the request). */
  async testSend(code: string, dto: EmailEventPreviewDto, principal: AuthenticatedUser): Promise<{ sent: boolean; error?: string; to: string }> {
    const { event, resolution, rendered } = await this.render(code, dto);
    const account = await this.users.findOne(principal.sub);
    if (!account.email) throw new BadRequestException(EMAIL_TEMPLATE_MESSAGE.NO_ADDRESS);

    // No event code on this send: a test must not count in the event's own sent / failed figures.
    const result = await this.mail.send({
      to: account.email,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
      purpose: 'email event test',
      templateKey: resolution.template.key,
    });
    await this.audit.record({
      moduleName: EMAIL_EVENT_AUDIT_MODULE,
      entityId: principal.sub,
      action: EMAIL_EVENT_AUDIT_ACTION.TEST_SENT,
      newValue: { eventCode: event.code, templateKey: resolution.template.key, locale: dto.locale, sent: result.sent },
      performedBy: principal.sub,
    });
    return { sent: result.sent, error: result.error, to: maskEmailAddress(account.email) };
  }

  private async render(code: string, dto: EmailEventPreviewDto) {
    const event = findEmailEvent(code);
    if (!event) throw new NotFoundException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    if (event.reserved) throw new BadRequestException(EMAIL_EVENT_MESSAGE.RESERVED);

    const assignedKey = dto.templateKey ?? (await this.bindings.getEffective(event.code)).templateKey;
    if (dto.templateKey) await this.bindings.assertAssignable(event, dto.templateKey);

    const resolution = await this.dispatch.resolveTemplate(event, assignedKey, dto.locale);
    if (!resolution.ok) throw new BadRequestException(resolution.error);

    const values = sampleValuesFor(event, this.templates.sampleContext(dto.locale));
    const rendered = await this.templates.renderUsable(resolution.template, values);
    return { event, resolution, rendered };
  }

  /** The placeholders a template for this event may use — the contract plus the branding's — for the editor's chips. */
  supportedFor(code: string): string[] {
    const event = findEmailEvent(code);
    return event ? [...supportedPlaceholders(event)] : [];
  }
}
