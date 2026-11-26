import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { LOCK_MODE } from '../../common/constants/database.constants';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { applySearch } from '../../common/utils/search-text.util';
import { MailService } from '../../mail/mail.service';
import { AttributeService } from '../attribute/attribute.service';
import { Attribute, AttributeScope, AttributeValueType } from '../attribute/entities/attribute.entity';
import { User } from '../user/entities/user.entity';
import { UserService } from '../user/user.service';
import { DEFAULT_EMAIL_TEMPLATES, DefaultEmailTemplate, findDefaultTemplate } from './default-templates';
import { EmailEventBindingService } from './email-event-binding.service';
import { EmailTemplateScopeService } from './email-template-scope.service';
import { EMAIL_EVENT_MESSAGE } from './email-event.constants';
import { EmailSampleContext, findEmailEvent, generalSampleValues, sampleValuesFor, unsupportedPlaceholders } from './email-events';
import { UsableTemplate } from './email-template-resolution';
import { isSupersededDefaultBody } from './legacy-default-bodies';
import {
  DEFAULT_BUTTON_COLOR,
  DEFAULT_HEADER_COLOR,
  EmailBranding,
  ResolvedBranding,
  brandingFor as brandingForLocale,
  resolveBranding,
  validateBrandingInput,
} from './email-branding';
import {
  CreateEmailTemplateDto,
  EmailPreviewDto,
  EmailTemplateQueryDto,
  UpdateEmailSettingsDto,
  UpdateEmailTemplateDto,
} from './dto/email-template.dto';
import {
  COMPANY_NAME_ATTRIBUTE_INFO,
  COMPANY_NAME_ATTRIBUTE_KEY,
  COMPANY_NAME_ENV_KEY,
  DEFAULT_COMPANY_NAME,
  DEFAULT_EMAIL_LOCALE,
  EMAIL_BRANDING_ATTRIBUTE,
  EMAIL_BRANDING_ATTRIBUTE_INFO,
  EMAIL_LOCALES,
  EMAIL_TEMPLATE_AUDIT_ACTION,
  EMAIL_TEMPLATE_AUDIT_MODULE,
  EMAIL_TEMPLATE_MESSAGE,
  SYSTEM_TEMPLATE_KEYS,
  TEMPLATE_PLACEHOLDER_INFO,
  isRtlLocale,
} from './email-template.constants';
import { EmailTemplate } from './entities/email-template.entity';
import { EmailTemplateVersion } from './entities/email-template-version.entity';
import { EmailHtmlSanitizer } from './html-sanitizer';
import { maskEmailAddress } from './mail-text.util';
import { RenderableTemplate, RenderedEmail, TemplateValues, findUnknownPlaceholders, renderEmail } from './template-renderer';

export interface EmailTemplateView {
  id: number;
  key: string;
  locale: string;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  isActive: boolean;
  isSystem: boolean;
  /** Whether a built-in default exists for this template, so "Reset to default" is possible. */
  hasDefault: boolean;
  updatedAt: Date;
}

export interface EmailPreview extends RenderedEmail {
  locale: string;
  direction: 'ltr' | 'rtl';
}

/** Who made a change, resolved for display — same shape and the same "system / unknown user #n / name"
 *  cases as `AuditLogActor` (`src/audit/dto/audit-log-response.dto.ts`), resolved the same way (a LEFT JOIN to
 *  `users`, never a denormalised copy of the name), so a later name change is reflected automatically and a
 *  deleted account still shows as an id rather than silently disappearing. Kept as its own type rather than an
 *  import from the audit module: this module has no dependency on the audit module's internals, only on the
 *  same already-proven resolution technique. */
export interface EmailTemplateVersionActor {
  id: number;
  name: string | null;
  email: string | null;
}

/** One past snapshot of a template's content, newest first from `listVersions`. See EmailTemplateVersion's own
 *  doc comment for what this is and is not (a real content history, not the same thing as the generic
 *  `audit_logs` row this module also writes on every change). */
export interface EmailTemplateVersionView {
  id: number;
  templateId: number;
  versionNumber: number;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  isActive: boolean;
  performedBy: EmailTemplateVersionActor | null;
  createdAt: Date;
}

interface RawVersionRow {
  id: number | string;
  templateId: number | string;
  versionNumber: number | string;
  name: string;
  subject: string;
  bodyHtml: string;
  bodyText: string | null;
  isActive: number | string | boolean;
  performedBy: number | string | null;
  actorFirstName: string | null;
  actorLastName: string | null;
  actorEmail: string | null;
  createdAt: Date | string;
}

export interface EmailTemplateMeta {
  placeholders: ReadonlyArray<{ name: string; description: string }>;
  locales: readonly string[];
  systemKeys: string[];
  /** Whether template HTML can be saved, previewed and test-sent: false until the `sanitize-html` package is installed. */
  sanitizerAvailable: boolean;
}

/** The e-mail branding as it is IN USE: every value already validated (a colour or logo that is not valid is shown as the default / none). */
export interface EmailSettingsView {
  companyName: string;
  /** Where the name comes from: a saved setting, the COMPANY_NAME environment variable, or the built-in default. */
  source: 'setting' | 'environment' | 'default';
  /** The https address of the logo, or null (the header then shows the company's initial and name). */
  logoUrl: string | null;
  headerColor: string;
  buttonColor: string;
  /** The administrator's footer sentence per language, or null (the built-in sentence is used). */
  footerTextEn: string | null;
  footerTextAr: string | null;
  /** What each colour is when nothing is saved, so a form can offer to go back to it. */
  defaults: { headerColor: string; buttonColor: string };
}

/**
 * Stores and renders the e-mail templates. Saved templates are HTML fragments with `{{placeholders}}`; the HTML is sanitised whenever it is
 * saved, previewed or test-sent (never trusted as typed), every placeholder value is HTML-escaped when a message is rendered, and a
 * missing or switched-off template falls back to the built-in default so an invitation can always be sent. Managing templates is for the
 * super administrator only (the controller). Sending a built-in or saved template does not need the sanitizer package.
 */
@Injectable()
export class EmailTemplateService implements OnModuleInit {
  private readonly logger = new Logger(EmailTemplateService.name);

  constructor(
    @InjectRepository(EmailTemplate)
    private readonly templates: Repository<EmailTemplate>,
    @InjectRepository(EmailTemplateVersion)
    private readonly versions: Repository<EmailTemplateVersion>,
    @InjectRepository(Attribute)
    private readonly attributeRows: Repository<Attribute>,
    private readonly attributes: AttributeService,
    private readonly audit: AuditService,
    private readonly sanitizer: EmailHtmlSanitizer,
    private readonly mail: MailService,
    private readonly users: UserService,
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    /** Which events use which template — asked before a template that is in use is saved. Optional only so a unit test can build the service without it. */
    @Optional() private readonly bindings?: EmailEventBindingService,
    /** Classifies the built-in templates as System or Business at start, once the scope column exists. Optional only so a unit test can build the service without it. */
    @Optional() private readonly scopes?: EmailTemplateScopeService,
  ) {}

  /** Writes the built-in templates that are not stored yet, and moves a stored one that was never edited to the current built-in design (see
   *  refreshSupersededBody) — it never overwrites an administrator's edit, so edits survive every restart. A failure (the table is not there
   *  yet) is logged and never stops the application starting; sending still works from the built-in defaults. */
  async onModuleInit(): Promise<void> {
    try {
      await this.ensureDefaults();
      // Idempotent, and a no-op until the staged scope migration has been applied: the built-in templates are classified from the events that send them.
      await this.scopes?.backfillBuiltIns();
    } catch (error) {
      this.logger.error(`The default e-mail templates could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async ensureDefaults(): Promise<void> {
    for (const template of DEFAULT_EMAIL_TEMPLATES) {
      const existing = await this.templates.findOne({
        where: { key: template.key, locale: template.locale },
        select: { id: true, isSystem: true, bodyHtml: true },
      });
      if (existing) {
        await this.refreshSupersededBody(existing, template);
        continue;
      }
      try {
        await this.templates.save(
          this.templates.create({
            key: template.key,
            locale: template.locale,
            name: template.name,
            subject: template.subject,
            bodyHtml: template.bodyHtml,
            bodyText: null,
            isActive: true,
            isSystem: true,
            updatedBy: null,
          }),
        );
      } catch (error) {
        // Another API instance starting at the same moment wrote this one first (the (key, locale) pair is unique): nothing to do, and the
        // rest of the built-in templates must still be checked.
        if (!isDuplicateKeyError(error)) throw error;
      }
    }
  }

  /**
   * A built-in template whose stored body is still, character for character, the one an earlier release shipped has never been edited, so it
   * moves to the current built-in design (an administrator who wants the old one back can edit it). Any other body is somebody's work and is
   * never touched. `updated_at` is kept as it was, so the screen does not claim someone edited the template just now, and the update names the
   * old body in its WHERE clause, so an edit saved at the same moment is not overwritten.
   */
  private async refreshSupersededBody(stored: Pick<EmailTemplate, 'id' | 'isSystem' | 'bodyHtml'>, builtIn: DefaultEmailTemplate): Promise<void> {
    if (!stored.isSystem || stored.bodyHtml === builtIn.bodyHtml) return;
    if (!isSupersededDefaultBody(builtIn.key, builtIn.locale, stored.bodyHtml)) return;
    await this.templates.update({ id: stored.id, bodyHtml: stored.bodyHtml }, { bodyHtml: builtIn.bodyHtml, updatedAt: () => 'updated_at' });
    this.logger.log(`The built-in e-mail template ${builtIn.key} (${builtIn.locale}) was moved to the current design; it had never been edited.`);
  }

  getMeta(): EmailTemplateMeta {
    return {
      placeholders: TEMPLATE_PLACEHOLDER_INFO,
      locales: EMAIL_LOCALES,
      systemKeys: [...SYSTEM_TEMPLATE_KEYS],
      sanitizerAvailable: this.sanitizer.isAvailable(),
    };
  }

  async list(query: EmailTemplateQueryDto): Promise<EmailTemplateView[]> {
    const qb = this.templates
      .createQueryBuilder('t')
      .orderBy('t.isSystem', 'DESC')
      .addOrderBy('t.key', 'ASC')
      .addOrderBy('t.locale', 'ASC');
    if (query.locale) qb.andWhere('t.locale = :locale', { locale: query.locale });
    if (query.key) qb.andWhere('t.key = :key', { key: query.key });
    if (query.active) qb.andWhere('t.isActive = :active', { active: query.active === 'true' });
    // Every word must be found in the name, key or subject; % and _ typed in the search box are literal characters, as in every other list of this project.
    applySearch(qb, ['t.name', 't.key', 't.subject'], query.search);
    return (await qb.getMany()).map((row) => this.toView(row));
  }

  async findOne(id: number): Promise<EmailTemplateView> {
    return this.toView(await this.findEntity(id));
  }

  async create(dto: CreateEmailTemplateDto, principal: AuthenticatedUser): Promise<EmailTemplateView> {
    const taken = await this.templates.findOne({ where: { key: dto.key, locale: dto.locale }, select: { id: true } });
    if (taken) throw new ConflictException(EMAIL_TEMPLATE_MESSAGE.KEY_TAKEN);

    const content = this.prepare(dto);
    await this.assertCompatibleWithEvents(dto.key, content);
    let saved: EmailTemplate;
    try {
      saved = await this.templates.save(
        this.templates.create({
          key: dto.key,
          locale: dto.locale,
          name: dto.name,
          subject: content.subject,
          bodyHtml: content.bodyHtml,
          bodyText: content.bodyText,
          isActive: dto.isActive ?? true,
          isSystem: SYSTEM_TEMPLATE_KEYS.has(dto.key),
          updatedBy: principal.sub,
        }),
      );
    } catch (error) {
      if (isDuplicateKeyError(error)) throw new ConflictException(EMAIL_TEMPLATE_MESSAGE.KEY_TAKEN);
      throw error;
    }

    await this.audit.record({
      moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
      entityId: saved.id,
      action: EMAIL_TEMPLATE_AUDIT_ACTION.CREATED,
      newValue: { key: saved.key, locale: saved.locale, name: saved.name, isActive: saved.isActive },
      performedBy: principal.sub,
    });
    return this.toView(saved);
  }

  /**
   * Updating a template used to overwrite its subject/body with a plain `save()` — the previous content was
   * gone the instant it was written, with no way back (the generic audit row this method also writes only ever
   * names WHICH fields changed, never their old text). Now the row is read under `pessimistic_write` (so two
   * concurrent edits of the SAME template can never compute the same next version number — see
   * `snapshotVersion`), and — only when something actually changed — its CURRENT content is snapshotted into
   * `email_template_versions` BEFORE any field is mutated, in the SAME transaction as the overwrite: a failure
   * partway through can never commit one half without the other (see `snapshotVersion`'s own doc comment for
   * the technique, reused from `RoleService`/`RegistrationRequestService`).
   */
  async update(id: number, dto: UpdateEmailTemplateDto, principal: AuthenticatedUser): Promise<EmailTemplateView> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EmailTemplate);
      const template = await repo.createQueryBuilder('t').where('t.id = :id', { id }).setLock(LOCK_MODE.PESSIMISTIC_WRITE).getOne();
      if (!template) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.NOT_FOUND);

      const changed: string[] = [];
      let nextSubject = template.subject;
      let nextBodyHtml = template.bodyHtml;
      let nextBodyText = template.bodyText;
      if (dto.subject !== undefined || dto.bodyHtml !== undefined || dto.bodyText !== undefined) {
        const content = this.prepare({
          subject: dto.subject ?? template.subject,
          bodyHtml: dto.bodyHtml ?? template.bodyHtml,
          bodyText: dto.bodyText === undefined ? template.bodyText : dto.bodyText,
        });
        if (content.subject !== template.subject) changed.push('subject');
        if (content.bodyHtml !== template.bodyHtml) changed.push('bodyHtml');
        if (content.bodyText !== template.bodyText) changed.push('bodyText');
        nextSubject = content.subject;
        nextBodyHtml = content.bodyHtml;
        nextBodyText = content.bodyText;
      }
      // A template an event uses may only say what that event supplies: checked against every event that uses (or falls back to) this key.
      if (changed.length > 0) await this.assertCompatibleWithEvents(template.key, { subject: nextSubject, bodyHtml: nextBodyHtml, bodyText: nextBodyText });
      let nextName = template.name;
      if (dto.name !== undefined && dto.name !== template.name) {
        nextName = dto.name;
        changed.push('name');
      }
      let nextIsActive = template.isActive;
      if (dto.isActive !== undefined && dto.isActive !== template.isActive) {
        nextIsActive = dto.isActive;
        changed.push('isActive');
      }
      if (changed.length === 0) return this.toView(template);

      // The row as it stood a moment ago — BEFORE any of the `next*` values above are written to it.
      await this.snapshotVersion(manager, template, principal.sub);

      template.name = nextName;
      template.subject = nextSubject;
      template.bodyHtml = nextBodyHtml;
      template.bodyText = nextBodyText;
      template.isActive = nextIsActive;
      template.updatedBy = principal.sub;
      const saved = await repo.save(template);
      await this.audit.record(
        {
          moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
          entityId: saved.id,
          action: EMAIL_TEMPLATE_AUDIT_ACTION.UPDATED,
          newValue: { key: saved.key, locale: saved.locale, changedFields: changed },
          performedBy: principal.sub,
        },
        manager,
      );
      return this.toView(saved);
    });
  }

  /**
   * Switches a template on or off. Like update(), the state it is about to replace is saved as a version first — in the SAME transaction as the
   * change, with the row read under a lock — and only when the state really changes, so the Enabled switch is as undoable as an edit. (The audit
   * row still says who switched it, and when.)
   */
  async setActive(id: number, isActive: boolean, principal: AuthenticatedUser): Promise<EmailTemplateView> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EmailTemplate);
      const template = await repo.createQueryBuilder('t').where('t.id = :id', { id }).setLock(LOCK_MODE.PESSIMISTIC_WRITE).getOne();
      if (!template) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.NOT_FOUND);
      if (template.isActive === isActive) return this.toView(template);

      await this.snapshotVersion(manager, template, principal.sub);

      template.isActive = isActive;
      template.updatedBy = principal.sub;
      const saved = await repo.save(template);
      await this.audit.record(
        {
          moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
          entityId: saved.id,
          action: isActive ? EMAIL_TEMPLATE_AUDIT_ACTION.ACTIVATED : EMAIL_TEMPLATE_AUDIT_ACTION.DEACTIVATED,
          newValue: { key: saved.key, locale: saved.locale },
          performedBy: principal.sub,
        },
        manager,
      );
      return this.toView(saved);
    });
  }

  /** Puts a built-in template back to its shipped subject and body (and switches it on). This overwrites
   *  content exactly like `update()` does, so it gets the same treatment: the row the administrator is about
   *  to lose is snapshotted first, inside the same transaction as the overwrite (see `snapshotVersion`). */
  async resetToDefault(id: number, principal: AuthenticatedUser): Promise<EmailTemplateView> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EmailTemplate);
      const template = await repo.createQueryBuilder('t').where('t.id = :id', { id }).setLock(LOCK_MODE.PESSIMISTIC_WRITE).getOne();
      if (!template) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.NOT_FOUND);
      if (!template.isSystem) throw new BadRequestException(EMAIL_TEMPLATE_MESSAGE.NOT_SYSTEM);
      const builtIn = findDefaultTemplate(template.key, template.locale);
      if (!builtIn) throw new BadRequestException(EMAIL_TEMPLATE_MESSAGE.NO_DEFAULT);

      await this.snapshotVersion(manager, template, principal.sub);

      template.name = builtIn.name;
      template.subject = builtIn.subject;
      template.bodyHtml = builtIn.bodyHtml;
      template.bodyText = null;
      template.isActive = true;
      template.updatedBy = principal.sub;
      const saved = await repo.save(template);
      await this.audit.record(
        {
          moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
          entityId: saved.id,
          action: EMAIL_TEMPLATE_AUDIT_ACTION.RESET,
          newValue: { key: saved.key, locale: saved.locale },
          performedBy: principal.sub,
        },
        manager,
      );
      return this.toView(saved);
    });
  }

  /**
   * This template's past versions, newest first — one row per edit that actually changed something (see
   * `update()`/`resetToDefault()`/`restoreVersion()`, the only writers of this table). 404s the same way every
   * other `:id` route here does when the template itself does not exist, so a bad id is never confused with
   * "no history yet".
   */
  async listVersions(id: number): Promise<EmailTemplateVersionView[]> {
    await this.findEntity(id);
    const rows = await this.versions
      .createQueryBuilder('v')
      // See AuditLogQueryService.baseQuery's identical use of `.withDeleted()`: `users` is soft-deleted, and a
      // version made by an account that has since been deactivated/deleted must still show who made it.
      .withDeleted()
      .leftJoin(User, 'actor', 'actor.id = v.performedBy')
      .where('v.templateId = :id', { id })
      .select('v.id', 'id')
      .addSelect('v.templateId', 'templateId')
      .addSelect('v.versionNumber', 'versionNumber')
      .addSelect('v.name', 'name')
      .addSelect('v.subject', 'subject')
      .addSelect('v.bodyHtml', 'bodyHtml')
      .addSelect('v.bodyText', 'bodyText')
      .addSelect('v.isActive', 'isActive')
      .addSelect('v.performedBy', 'performedBy')
      .addSelect('actor.firstName', 'actorFirstName')
      .addSelect('actor.lastName', 'actorLastName')
      .addSelect('actor.email', 'actorEmail')
      .addSelect('v.createdAt', 'createdAt')
      .orderBy('v.versionNumber', 'DESC')
      .getRawMany<RawVersionRow>();
    return rows.map((row) => this.toVersionView(row));
  }

  /**
   * Makes a past version the current content again. Never destructive: exactly like `update()`, what is
   * current right now is snapshotted as a new version BEFORE it is replaced — a rollback is just another
   * forward-moving version, never a loss of whatever it replaces. Both the template row and the chosen version
   * row are read inside the same locked transaction that writes them, so a version cannot be restored out from
   * under a concurrent edit of the same template.
   */
  async restoreVersion(id: number, versionId: number, principal: AuthenticatedUser): Promise<EmailTemplateView> {
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EmailTemplate);
      const template = await repo.createQueryBuilder('t').where('t.id = :id', { id }).setLock(LOCK_MODE.PESSIMISTIC_WRITE).getOne();
      if (!template) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.NOT_FOUND);

      const version = await manager.getRepository(EmailTemplateVersion).findOne({ where: { id: versionId, templateId: id } });
      if (!version) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.VERSION_NOT_FOUND);

      // An old version may use a placeholder an event that uses this template no longer supplies: it is not restored into a state that sends blanks.
      await this.assertCompatibleWithEvents(template.key, { subject: version.subject, bodyHtml: version.bodyHtml, bodyText: version.bodyText });

      // What is current right now — about to be replaced — becomes a version of its own first.
      await this.snapshotVersion(manager, template, principal.sub);

      // The chosen version's HTML was already sanitised when IT was first saved (prepare() runs on every write
      // path); restoring it is not a new write of untrusted HTML, so it does not go through prepare() again.
      template.name = version.name;
      template.subject = version.subject;
      template.bodyHtml = version.bodyHtml;
      template.bodyText = version.bodyText;
      template.isActive = version.isActive;
      template.updatedBy = principal.sub;
      const saved = await repo.save(template);
      await this.audit.record(
        {
          moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
          entityId: saved.id,
          action: EMAIL_TEMPLATE_AUDIT_ACTION.RESTORED,
          newValue: { key: saved.key, locale: saved.locale, restoredVersionNumber: version.versionNumber },
          performedBy: principal.sub,
        },
        manager,
      );
      return this.toView(saved);
    });
  }

  /**
   * Writes one `email_template_versions` row holding `template`'s CURRENT content, as the next sequential
   * version number for it. Must be called:
   *   1. Inside the caller's own open transaction (`manager` is that transaction's manager, never this
   *      service's own injected repository) — the same manager-threaded-write convention `AuditService.record`,
   *      `RoleService` and `RegistrationRequestService.appendVersionSnapshot` all already use, so this insert
   *      commits or rolls back atomically with the overwrite it precedes.
   *   2. AFTER `template` has been read with a `pessimistic_write` lock in that same transaction (every caller
   *      above does) — this is what makes `count() + 1` safe against two concurrent edits of the SAME template:
   *      the second transaction's lock-wait blocks it until the first has committed its own version row, so it
   *      always counts the first one's row before computing its own next number. Without that lock two
   *      concurrent updates could both read the same count and collide on the unique (template_id,
   *      version_number) index — which would surface as a confusing 500, not silently duplicate a number.
   *   3. BEFORE `template`'s fields are mutated — this snapshots what is about to be lost, not what replaces it.
   */
  private async snapshotVersion(manager: EntityManager, template: EmailTemplate, performedBy: number | undefined): Promise<void> {
    const repo = manager.getRepository(EmailTemplateVersion);
    const count = await repo.count({ where: { templateId: template.id } });
    await repo.save(
      repo.create({
        templateId: template.id,
        versionNumber: count + 1,
        name: template.name,
        subject: template.subject,
        bodyHtml: template.bodyHtml,
        bodyText: template.bodyText,
        isActive: template.isActive,
        performedBy: performedBy ?? null,
      }),
    );
  }

  private toVersionView(row: RawVersionRow): EmailTemplateVersionView {
    return {
      id: Number(row.id),
      templateId: Number(row.templateId),
      versionNumber: Number(row.versionNumber),
      name: row.name,
      subject: row.subject,
      bodyHtml: row.bodyHtml,
      bodyText: row.bodyText,
      isActive: Number(row.isActive) === 1 || row.isActive === true,
      performedBy: this.toVersionActor(row),
      createdAt: new Date(row.createdAt),
    };
  }

  /** Mirrors AuditLogQueryService.toActor exactly: null means no actor was recorded (a system-originated
   *  change); a recorded id with no matching `users` row (the account no longer exists) still returns an actor
   *  — `name: null` — rather than silently dropping who made the change. */
  private toVersionActor(row: RawVersionRow): EmailTemplateVersionActor | null {
    if (row.performedBy === null || row.performedBy === undefined) return null;
    const fullName = [row.actorFirstName, row.actorLastName].filter(Boolean).join(' ').trim();
    return { id: Number(row.performedBy), name: fullName || row.actorEmail || null, email: row.actorEmail ?? null };
  }

  /** What a message would look like, rendered exactly as it would be sent (sanitised, sample values, escaped, in the layout). */
  async preview(dto: EmailPreviewDto): Promise<EmailPreview> {
    const content = this.prepare(dto);
    const values = this.previewValues(dto, content);
    const branding = await this.brandingForMessage(dto.locale);
    const rendered = renderEmail(content, values, { locale: dto.locale, branding });
    return { ...rendered, locale: dto.locale, direction: isRtlLocale(dto.locale) ? 'rtl' : 'ltr' };
  }

  /** Sends the rendered sample to the signed-in administrator's OWN address and nobody else's — the address is read from their account, never
   *  taken from the request. */
  async sendTest(dto: EmailPreviewDto, principal: AuthenticatedUser): Promise<{ sent: boolean; error?: string; to: string }> {
    const content = this.prepare(dto);
    const account = await this.users.findOne(principal.sub);
    if (!account.email) throw new BadRequestException(EMAIL_TEMPLATE_MESSAGE.NO_ADDRESS);

    const values = this.previewValues(dto, content);
    const branding = await this.brandingForMessage(dto.locale);
    const rendered = renderEmail(content, values, { locale: dto.locale, branding });
    const result = await this.mail.send({
      to: account.email,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
      purpose: 'email template test',
    });

    await this.audit.record({
      moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
      entityId: principal.sub,
      action: EMAIL_TEMPLATE_AUDIT_ACTION.TEST_SENT,
      newValue: { locale: dto.locale, sent: result.sent },
      performedBy: principal.sub,
    });
    return { ...result, to: maskEmailAddress(account.email) };
  }

  /** The finished message for a template key in a language — what the invitation system sends. An active saved template is used; otherwise the
   *  built-in default (in the language, else in English). Does not sanitise: saved HTML was sanitised when it was saved. */
  async render(key: string, locale: string, values: TemplateValues): Promise<RenderedEmail> {
    const template = await this.resolve(key, locale);
    const branding = await this.brandingForMessage(template.locale);
    return renderEmail(template, values, { locale: template.locale, branding });
  }

  // ── Branding (Platform Settings values) ─────────────────────────────────────────────────────────

  async getCompanyName(): Promise<string> {
    return (await this.readBranding()).resolved.companyName;
  }

  /** The branding of one message: the settings in use, with the footer of that message's language. */
  private async brandingForMessage(locale: string): Promise<EmailBranding> {
    return brandingForLocale((await this.readBranding()).resolved, locale);
  }

  /** Reads the stored settings and resolves them: whatever is missing, empty or (if edited on the Attributes screen) invalid is replaced by the
   *  default, so a message can always be rendered. The company name falls back to the COMPANY_NAME environment variable, then the default. */
  private async readBranding(): Promise<{ resolved: ResolvedBranding; source: EmailSettingsView['source'] }> {
    const storedName = (await this.attributes.getValueByKey(COMPANY_NAME_ATTRIBUTE_KEY))?.trim();
    const fromEnvironment = this.config.get<string>(COMPANY_NAME_ENV_KEY)?.trim();
    const source: EmailSettingsView['source'] = storedName ? 'setting' : fromEnvironment ? 'environment' : 'default';

    const [logoUrl, headerColor, buttonColor, footerTextEn, footerTextAr] = await Promise.all([
      this.attributes.getValueByKey(EMAIL_BRANDING_ATTRIBUTE.LOGO_URL),
      this.attributes.getValueByKey(EMAIL_BRANDING_ATTRIBUTE.HEADER_COLOR),
      this.attributes.getValueByKey(EMAIL_BRANDING_ATTRIBUTE.BUTTON_COLOR),
      this.attributes.getValueByKey(EMAIL_BRANDING_ATTRIBUTE.FOOTER_TEXT_EN),
      this.attributes.getValueByKey(EMAIL_BRANDING_ATTRIBUTE.FOOTER_TEXT_AR),
    ]);
    const resolved = resolveBranding(
      { companyName: storedName || fromEnvironment, logoUrl, headerColor, buttonColor, footerTextEn, footerTextAr },
      { companyName: DEFAULT_COMPANY_NAME },
    );
    return { resolved, source };
  }

  async getSettings(): Promise<EmailSettingsView> {
    const { resolved, source } = await this.readBranding();
    return {
      companyName: resolved.companyName,
      source,
      logoUrl: resolved.logoUrl,
      headerColor: resolved.headerColor,
      buttonColor: resolved.buttonColor,
      footerTextEn: resolved.footerTextEn,
      footerTextAr: resolved.footerTextAr,
      defaults: { headerColor: DEFAULT_HEADER_COLOR, buttonColor: DEFAULT_BUTTON_COLOR },
    };
  }

  /**
   * Saves the branding as SYSTEM attributes. A row is created the first time its value is set (no seed, nothing written before an
   * administrator does this); afterwards it is edited through AttributeService.update, which clears the cache and writes its own audit row.
   * A setting that is left out is unchanged; an empty or null one is cleared (back to the default). The format rules are checked first, as one
   * 400 with a message per field, and nothing is saved if any fails.
   */
  async updateSettings(dto: UpdateEmailSettingsDto, principal: AuthenticatedUser): Promise<EmailSettingsView> {
    const problems = validateBrandingInput(dto);
    if (Object.keys(problems).length > 0) throw new BadRequestException(Object.values(problems));

    const before = await this.getSettings();
    const changed: string[] = [];
    const save = async (field: string, key: string, info: { label: string; description: string; displayOrder: number }, value: string | null | undefined, unchangedValue?: string) => {
      if (await this.saveTextSetting(key, info, value, principal, unchangedValue)) changed.push(field);
    };

    await save('companyName', COMPANY_NAME_ATTRIBUTE_KEY, COMPANY_NAME_ATTRIBUTE_INFO, dto.companyName);
    await save('logoUrl', EMAIL_BRANDING_ATTRIBUTE.LOGO_URL, EMAIL_BRANDING_ATTRIBUTE_INFO.EMAIL_LOGO_URL, dto.logoUrl);
    // Colours are stored in capitals. A null means "clear" and must stay null (not become "unchanged"), so it is not passed through `?.`.
    const upper = (value: string | null | undefined): string | null | undefined => (typeof value === 'string' ? value.toUpperCase() : value);
    await save('headerColor', EMAIL_BRANDING_ATTRIBUTE.HEADER_COLOR, EMAIL_BRANDING_ATTRIBUTE_INFO.EMAIL_HEADER_COLOR, upper(dto.headerColor), DEFAULT_HEADER_COLOR);
    await save('buttonColor', EMAIL_BRANDING_ATTRIBUTE.BUTTON_COLOR, EMAIL_BRANDING_ATTRIBUTE_INFO.EMAIL_BUTTON_COLOR, upper(dto.buttonColor), DEFAULT_BUTTON_COLOR);
    await save('footerTextEn', EMAIL_BRANDING_ATTRIBUTE.FOOTER_TEXT_EN, EMAIL_BRANDING_ATTRIBUTE_INFO.EMAIL_FOOTER_TEXT_EN, dto.footerTextEn);
    await save('footerTextAr', EMAIL_BRANDING_ATTRIBUTE.FOOTER_TEXT_AR, EMAIL_BRANDING_ATTRIBUTE_INFO.EMAIL_FOOTER_TEXT_AR, dto.footerTextAr);

    const after = await this.getSettings();
    if (changed.length > 0) {
      // The footer texts are left out of the audit row (they can be long); which fields changed is recorded either way.
      const summary = (view: EmailSettingsView) => ({ companyName: view.companyName, logoUrl: view.logoUrl, headerColor: view.headerColor, buttonColor: view.buttonColor });
      await this.audit.record({
        moduleName: EMAIL_TEMPLATE_AUDIT_MODULE,
        entityId: 0,
        action: EMAIL_TEMPLATE_AUDIT_ACTION.SETTINGS_CHANGED,
        oldValue: summary(before),
        newValue: { ...summary(after), changedFields: changed },
        performedBy: principal.sub,
      });
    }
    return after;
  }

  /**
   * Stores one text setting and says whether anything changed. `undefined` leaves it alone. With no row yet, an empty value (or one equal to
   * `unchangedValue`, the default) writes nothing; with a row, an empty value clears it.
   */
  private async saveTextSetting(
    key: string,
    info: { label: string; description: string; displayOrder: number },
    value: string | null | undefined,
    principal: AuthenticatedUser,
    unchangedValue?: string,
  ): Promise<boolean> {
    if (value === undefined) return false;
    const next = (value ?? '').trim();
    const [existing] = await this.attributes.findByKeys([key]);

    if (!existing) {
      if (next === '' || next === unchangedValue) return false;
      const created = await this.attributeRows.save(
        this.attributeRows.create({
          scope: AttributeScope.SYSTEM,
          module: null,
          groupKey: null,
          groupLabel: null,
          groupDescription: null,
          key,
          label: info.label,
          description: info.description,
          valueType: AttributeValueType.TEXT,
          value: next,
          customerValue: null,
          trueLabel: null,
          falseLabel: null,
          unit: null,
          editable: true,
          isSystemDefined: false,
          displayOrder: info.displayOrder,
        }),
      );
      await this.audit.record({
        moduleName: 'attributes',
        entityId: created.id,
        action: 'CREATE',
        newValue: { key: created.key, value: created.value },
        performedBy: principal.sub,
      });
      return true;
    }

    if ((existing.value ?? '') === next) return false;
    await this.attributes.update(existing.id, { value: next }, principal.sub, principal.roleNames, principal.roleIds);
    return true;
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────────────────────────

  private async findEntity(id: number): Promise<EmailTemplate> {
    const template = await this.templates.findOne({ where: { id } });
    if (!template) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.NOT_FOUND);
    return template;
  }

  /** The template to send for `key` in `locale`. */
  private async resolve(key: string, locale: string): Promise<RenderableTemplate & { locale: string }> {
    const usable = (await this.findUsable(key, locale)) ?? (await this.findUsable(key, DEFAULT_EMAIL_LOCALE));
    if (!usable) throw new NotFoundException(EMAIL_TEMPLATE_MESSAGE.NO_DEFAULT);
    return usable;
  }

  /**
   * The template of `key` in `locale` that can be sent right now: the ACTIVE stored row (possibly edited), otherwise the built-in text of that key and
   * language, otherwise null. An inactive stored row is ignored — a built-in template then goes out in its shipped words; a custom one is simply
   * not usable. Never throws for a missing template (the caller decides what to do next: EmailDispatchService walks the assigned → default order).
   */
  async findUsable(key: string, locale: string): Promise<UsableTemplate | null> {
    const stored = await this.templates.findOne({ where: { key, locale, isActive: true } });
    if (stored) return { key, locale: stored.locale, subject: stored.subject, bodyHtml: stored.bodyHtml, bodyText: stored.bodyText, source: 'stored' };
    const shipped = findDefaultTemplate(key, locale);
    if (shipped) return { key, locale: shipped.locale, subject: shipped.subject, bodyHtml: shipped.bodyHtml, bodyText: null, source: 'shipped' };
    return null;
  }

  /** Renders an already chosen template with the current branding. Does not sanitise (saved HTML was sanitised when it was saved). */
  async renderUsable(template: UsableTemplate, values: TemplateValues): Promise<RenderedEmail> {
    const branding = await this.brandingForMessage(template.locale);
    return renderEmail(template, values, { locale: template.locale, branding });
  }

  /** What a sample link and sample date are written from: the language, the portal address and "now". */
  sampleContext(locale: string): EmailSampleContext {
    return { locale: locale === 'ar' ? 'ar' : 'en', portalBaseUrl: this.sampleBaseUrl(), now: new Date() };
  }

  /** The values of a preview or a test send: the selected event's own samples (and its contract is enforced), or a sample of every placeholder. */
  private previewValues(dto: EmailPreviewDto, content: { subject: string; bodyHtml: string; bodyText: string | null }): Record<string, string> {
    const context = this.sampleContext(dto.locale);
    if (!dto.eventCode) return generalSampleValues(context);
    const event = findEmailEvent(dto.eventCode);
    if (!event) throw new BadRequestException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    if (event.reserved) throw new BadRequestException(EMAIL_EVENT_MESSAGE.RESERVED);
    const unsupported = unsupportedPlaceholders(event, content.subject, content.bodyHtml, content.bodyText);
    if (unsupported.length > 0) throw new BadRequestException(EMAIL_EVENT_MESSAGE.INCOMPATIBLE_PREVIEW(unsupported, event.label, event.code));
    return sampleValuesFor(event, context);
  }

  /** Refuses content a template that an event uses may not carry (see EmailEventBindingService.assertContentCompatible). */
  private async assertCompatibleWithEvents(key: string, content: { subject: string; bodyHtml: string; bodyText: string | null }): Promise<void> {
    if (!this.bindings) return;
    await this.bindings.assertContentCompatible(key, [content.subject, content.bodyHtml, content.bodyText]);
  }

  /** Cleans the HTML (503 when the sanitizer package is missing), then refuses unknown placeholders in the subject, the cleaned HTML or the text. */
  private prepare(content: { subject: string; bodyHtml: string; bodyText?: string | null }): {
    subject: string;
    bodyHtml: string;
    bodyText: string | null;
  } {
    const bodyHtml = this.sanitizer.sanitize(content.bodyHtml);
    if (bodyHtml.length === 0) throw new BadRequestException(EMAIL_TEMPLATE_MESSAGE.EMPTY_BODY);
    const bodyText = content.bodyText && content.bodyText.trim().length > 0 ? content.bodyText : null;

    const unknown = findUnknownPlaceholders(content.subject, bodyHtml, bodyText);
    if (unknown.length > 0) throw new BadRequestException(EMAIL_TEMPLATE_MESSAGE.UNKNOWN_PLACEHOLDERS(unknown));
    return { subject: content.subject, bodyHtml, bodyText };
  }

  private sampleBaseUrl(): string {
    const configured = this.config.get<string>('STAFF_PORTAL_URL')?.trim() || this.config.get<string>('CUSTOMER_PORTAL_URL')?.trim();
    return (configured || 'https://example.com').replace(/\/+$/, '');
  }

  private toView(template: EmailTemplate): EmailTemplateView {
    return {
      id: template.id,
      key: template.key,
      locale: template.locale,
      name: template.name,
      subject: template.subject,
      bodyHtml: template.bodyHtml,
      bodyText: template.bodyText,
      isActive: template.isActive,
      isSystem: template.isSystem,
      hasDefault: findDefaultTemplate(template.key, template.locale) !== undefined,
      updatedAt: template.updatedAt,
    };
  }
}
