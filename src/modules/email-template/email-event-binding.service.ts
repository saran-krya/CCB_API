import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { LOCK_MODE } from '../../common/constants/database.constants';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { User } from '../user/entities/user.entity';
import {
  EMAIL_EVENT_AUDIT_ACTION,
  EMAIL_EVENT_AUDIT_MODULE,
  EMAIL_EVENT_BINDING_CACHE_TTL_MS,
  EMAIL_EVENT_HISTORY_LIMIT,
  EMAIL_EVENT_MESSAGE,
} from './email-event.constants';
import { ACTIVE_EMAIL_EVENTS, EMAIL_EVENTS, EmailEventDefinition, findEmailEvent, missingProtectedPlaceholders, unsupportedPlaceholders } from './email-events';
import { EmailEventBinding } from './entities/email-event-binding.entity';
import { EmailTemplate } from './entities/email-template.entity';

/** An event's assignment as it is IN EFFECT: the stored row, or — when there is none — the event's built-in template, switched on. */
export interface EffectiveBinding {
  eventCode: string;
  /** The template key the event sends; null for a reserved event (it has none). */
  templateKey: string | null;
  /** Whether the event sends. Always true for a mandatory event, whatever is stored. Always false for a reserved event. */
  isEnabled: boolean;
  /** False when no row is stored (the built-in default is in effect). */
  persisted: boolean;
  updatedAt: Date | null;
  updatedBy: number | null;
}

export interface UpdateBindingInput {
  templateKey?: string;
  isEnabled?: boolean;
}

export interface EmailEventHistoryEntry {
  id: number;
  at: Date;
  actor: { id: number; name: string | null } | null;
  before: { templateKey: string | null; isEnabled: boolean | null } | null;
  after: { templateKey: string | null; isEnabled: boolean | null } | null;
  changedFields: string[];
}

/** The MySQL "table doesn't exist" error, however TypeORM wrapped it. */
function isMissingTableError(error: unknown): boolean {
  const failure = error as { code?: string; errno?: number; message?: string; driverError?: { code?: string; errno?: number } } | null;
  const code = failure?.code ?? failure?.driverError?.code;
  const errno = failure?.errno ?? failure?.driverError?.errno;
  return code === 'ER_NO_SUCH_TABLE' || errno === 1146;
}

function parseJson<T>(value: string | null | undefined): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/**
 * Which template each e-mail event sends — the `email_event_bindings` rows, read through a short cache, and the only place they are written.
 *
 *  • Every event has at most one row (never one per language); a row names a template KEY. A missing row means "the event's built-in template,
 *    on", so the e-mail flows behave exactly as before the table existed — also before the migration has been applied (the table's absence is
 *    detected, logged once and treated as "no rows"; saving an assignment then answers 503 with the migration to apply).
 *  • The cache lives for EMAIL_EVENT_BINDING_CACHE_TTL_MS and is dropped at once by the instance that saves a change, so another API instance sees
 *    a new assignment within that time at most. A read that fails after a good read serves the last good copy (a send is never lost to a blip).
 *  • A mandatory event can never be switched off (refused here, and the dispatch ignores a stored false). A reserved event has no assignment at all.
 *  • An assignment must name a template that exists and whose subject and body (in EVERY language of that key) use only the placeholders the
 *    event supplies; the same rule is applied when a template that is in use is edited (assertContentCompatible).
 *  • Every change is audited with who, and the values before and after.
 */
@Injectable()
export class EmailEventBindingService implements OnModuleInit {
  private readonly logger = new Logger(EmailEventBindingService.name);
  private cache: { at: number; rows: Map<string, EmailEventBinding> } | null = null;
  private loading: Promise<Map<string, EmailEventBinding>> | null = null;
  private tableMissing = false;
  private tableMissingLogged = false;

  constructor(
    @InjectRepository(EmailEventBinding) private readonly bindings: Repository<EmailEventBinding>,
    @InjectRepository(EmailTemplate) private readonly templates: Repository<EmailTemplate>,
    private readonly audit: AuditService,
    private readonly dataSource: DataSource,
  ) {}

  /** Writes the rows of the events that have none yet (never touches an existing one). A failure — the table is not there yet — is logged and never
   *  stops the application starting: every event keeps sending its built-in template. */
  async onModuleInit(): Promise<void> {
    try {
      await this.ensureBindings();
    } catch (error) {
      this.logger.error(`The e-mail event assignments could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async ensureBindings(): Promise<void> {
    this.invalidate();
    const rows = await this.rows();
    if (this.tableMissing) return;
    let written = 0;
    for (const event of ACTIVE_EMAIL_EVENTS) {
      if (rows.has(event.code) || !event.defaultTemplateKey) continue;
      try {
        await this.bindings.insert({ eventCode: event.code, templateKey: event.defaultTemplateKey, isEnabled: true, updatedBy: null });
        written += 1;
      } catch (error) {
        // Another API instance starting at the same moment wrote it first (event_code is unique): nothing to do.
        if (!isDuplicateKeyError(error)) throw error;
      }
    }
    if (written > 0) this.logger.log(`Wrote the e-mail event assignment of ${written} event(s) (built-in template, switched on).`);
    this.invalidate();
  }

  /** Forgets the cached assignments: the next read goes to the database. Called after every write on this instance. */
  invalidate(): void {
    this.cache = null;
  }

  /** Whether the assignments table exists on this server (false until the migration has been applied). */
  async isAvailable(): Promise<boolean> {
    await this.rows();
    return !this.tableMissing;
  }

  private rows(): Promise<Map<string, EmailEventBinding>> {
    if (this.cache && Date.now() - this.cache.at < EMAIL_EVENT_BINDING_CACHE_TTL_MS) return Promise.resolve(this.cache.rows);
    if (!this.loading) {
      this.loading = this.reload().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private async reload(): Promise<Map<string, EmailEventBinding>> {
    try {
      const rows = new Map((await this.bindings.find()).map((row) => [row.eventCode, row]));
      this.cache = { at: Date.now(), rows };
      this.tableMissing = false;
      return rows;
    } catch (error) {
      if (isMissingTableError(error)) {
        this.tableMissing = true;
        if (!this.tableMissingLogged) {
          this.tableMissingLogged = true;
          this.logger.warn(`email_event_bindings does not exist yet, so every e-mail event sends its built-in template: ${EMAIL_EVENT_MESSAGE.TABLE_MISSING}`);
        }
        const rows = new Map<string, EmailEventBinding>();
        this.cache = { at: Date.now(), rows };
        return rows;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (this.cache) {
        // Keep serving the last good copy and look again in a few seconds rather than failing the send that asked.
        this.logger.error(`The e-mail event assignments could not be read; the last known ones are used: ${message}`);
        this.cache = { at: Date.now() - EMAIL_EVENT_BINDING_CACHE_TTL_MS + 5_000, rows: this.cache.rows };
        return this.cache.rows;
      }
      this.logger.error(`The e-mail event assignments could not be read; every event uses its built-in template: ${message}`);
      return new Map();
    }
  }

  // ── Reading ───────────────────────────────────────────────────────────────────────────────────

  async getEffective(eventCode: string): Promise<EffectiveBinding> {
    const event = findEmailEvent(eventCode);
    if (!event) throw new NotFoundException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    return this.effectiveOf(event, (await this.rows()).get(event.code));
  }

  async getAllEffective(): Promise<EffectiveBinding[]> {
    const rows = await this.rows();
    return EMAIL_EVENTS.map((event) => this.effectiveOf(event, rows.get(event.code)));
  }

  private effectiveOf(event: EmailEventDefinition, row: EmailEventBinding | undefined): EffectiveBinding {
    if (event.reserved) return { eventCode: event.code, templateKey: null, isEnabled: false, persisted: false, updatedAt: null, updatedBy: null };
    return {
      eventCode: event.code,
      templateKey: row?.templateKey ?? event.defaultTemplateKey,
      // A mandatory event is always on: nothing stored can switch it off.
      isEnabled: event.mandatory ? true : (row?.isEnabled ?? true),
      persisted: row !== undefined,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
    };
  }

  /** The events a template key matters to: the ones it is assigned to, and the ones it is the built-in default of (it is their fallback). */
  async eventsReferencingTemplate(templateKey: string): Promise<EmailEventDefinition[]> {
    const rows = await this.rows();
    return ACTIVE_EMAIL_EVENTS.filter((event) => {
      const effective = this.effectiveOf(event, rows.get(event.code));
      return effective.templateKey === templateKey || event.defaultTemplateKey === templateKey;
    });
  }

  /** The events a template key is ASSIGNED to (not merely the default of). */
  async eventsAssignedTemplate(templateKey: string): Promise<EmailEventDefinition[]> {
    const rows = await this.rows();
    return ACTIVE_EMAIL_EVENTS.filter((event) => this.effectiveOf(event, rows.get(event.code)).templateKey === templateKey);
  }

  // ── Compatibility ─────────────────────────────────────────────────────────────────────────────

  /**
   * Refuses (400, one message per event) content that uses a placeholder an event using this template does not supply. Called when a template
   * is created, edited or restored, so a template in use can never be saved into a state that would send blanks.
   */
  async assertContentCompatible(templateKey: string, sources: Array<string | null | undefined>): Promise<void> {
    const events = await this.eventsReferencingTemplate(templateKey);
    const problems: string[] = [];
    for (const event of events) {
      const unsupported = unsupportedPlaceholders(event, ...sources);
      if (unsupported.length > 0) problems.push(EMAIL_EVENT_MESSAGE.INCOMPATIBLE(unsupported, event.label, event.code));
      // a mandatory event's required values (the link the recipient needs) can be reworded around but never dropped
      const dropped = missingProtectedPlaceholders(event, ...sources);
      if (dropped.length > 0) problems.push(EMAIL_EVENT_MESSAGE.MISSING_PROTECTED(dropped, event.label, event.code));
    }
    if (problems.length > 0) throw new BadRequestException(problems);
  }

  /** The template key must exist (in any language) and every one of its rows must be compatible with the event, else 404 / 400 saying which placeholder. */
  async assertAssignable(event: EmailEventDefinition, templateKey: string): Promise<void> {
    const rows = await this.templates.find({ where: { key: templateKey }, select: { id: true, locale: true, subject: true, bodyHtml: true, bodyText: true } });
    if (rows.length === 0) throw new NotFoundException(EMAIL_EVENT_MESSAGE.TEMPLATE_NOT_FOUND(templateKey));
    const unsupported = new Set<string>();
    for (const row of rows) for (const name of unsupportedPlaceholders(event, row.subject, row.bodyHtml, row.bodyText)) unsupported.add(name);
    if (unsupported.size > 0) throw new BadRequestException(EMAIL_EVENT_MESSAGE.INCOMPATIBLE_ASSIGNMENT([...unsupported], templateKey, event.label, event.code));
    // every language of the template must keep the required values of a mandatory event
    const dropped = new Set<string>();
    for (const row of rows) for (const name of missingProtectedPlaceholders(event, row.subject, row.bodyHtml, row.bodyText)) dropped.add(name);
    if (dropped.size > 0) throw new BadRequestException(EMAIL_EVENT_MESSAGE.MISSING_PROTECTED_ASSIGNMENT([...dropped], templateKey, event.label, event.code));
  }

  // ── Writing ───────────────────────────────────────────────────────────────────────────────────

  /**
   * Assigns a template to an event and/or switches the event on or off. Validated first (the event exists and is not reserved, a mandatory event
   * stays on, the template exists and is compatible), then written and audited in ONE transaction. A call that changes nothing writes and audits
   * nothing.
   */
  async assign(eventCode: string, input: UpdateBindingInput, principal: AuthenticatedUser): Promise<EffectiveBinding> {
    const event = findEmailEvent(eventCode);
    if (!event) throw new NotFoundException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    if (event.reserved || !event.defaultTemplateKey) throw new BadRequestException(EMAIL_EVENT_MESSAGE.RESERVED);
    if (input.templateKey === undefined && input.isEnabled === undefined) throw new BadRequestException(EMAIL_EVENT_MESSAGE.NOTHING_TO_CHANGE);
    if (input.isEnabled === false && event.mandatory) throw new BadRequestException(EMAIL_EVENT_MESSAGE.MANDATORY);
    if (input.templateKey !== undefined) await this.assertAssignable(event, input.templateKey);
    if (!(await this.isAvailable())) throw new ServiceUnavailableException(EMAIL_EVENT_MESSAGE.TABLE_MISSING);

    try {
      await this.writeBinding(event, input, principal);
    } catch (error) {
      // Two administrators created the missing row at the same moment: the row exists now, so take the ordinary path once.
      if (!isDuplicateKeyError(error)) throw error;
      await this.writeBinding(event, input, principal);
    } finally {
      this.invalidate();
    }
    return this.getEffective(eventCode);
  }

  private async writeBinding(event: EmailEventDefinition, input: UpdateBindingInput, principal: AuthenticatedUser): Promise<void> {
    const defaultKey = event.defaultTemplateKey as string;
    await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(EmailEventBinding);
      // The row is read with a plain query first and only locked once it is known to exist: a locking read of a row that may not exist takes a
      // gap lock and can deadlock two administrators creating it together.
      const known = await repo.findOne({ where: { eventCode: event.code }, select: { id: true } });
      const existing = known ? await repo.createQueryBuilder('b').where('b.id = :id', { id: known.id }).setLock(LOCK_MODE.PESSIMISTIC_WRITE).getOne() : null;

      const before = { templateKey: existing?.templateKey ?? defaultKey, isEnabled: existing?.isEnabled ?? true };
      const after = { templateKey: input.templateKey ?? before.templateKey, isEnabled: input.isEnabled ?? before.isEnabled };
      const changedFields = [
        ...(after.templateKey !== before.templateKey ? ['templateKey'] : []),
        ...(after.isEnabled !== before.isEnabled ? ['isEnabled'] : []),
      ];

      if (existing) {
        if (changedFields.length === 0) return;
        existing.templateKey = after.templateKey;
        existing.isEnabled = after.isEnabled;
        existing.updatedBy = principal.sub;
        await repo.save(existing);
        await this.recordChange(manager, existing.id, event, before, after, changedFields, principal);
        return;
      }

      const inserted = await repo.save(repo.create({ eventCode: event.code, templateKey: after.templateKey, isEnabled: after.isEnabled, updatedBy: changedFields.length > 0 ? principal.sub : null }));
      if (changedFields.length > 0) await this.recordChange(manager, inserted.id, event, before, after, changedFields, principal);
    });
  }

  private async recordChange(
    manager: import('typeorm').EntityManager,
    rowId: number,
    event: EmailEventDefinition,
    before: { templateKey: string; isEnabled: boolean },
    after: { templateKey: string; isEnabled: boolean },
    changedFields: string[],
    principal: AuthenticatedUser,
  ): Promise<void> {
    await this.audit.record(
      {
        moduleName: EMAIL_EVENT_AUDIT_MODULE,
        entityId: rowId,
        action: EMAIL_EVENT_AUDIT_ACTION.BINDING_CHANGED,
        oldValue: { eventCode: event.code, ...before },
        newValue: { eventCode: event.code, ...after, changedFields },
        performedBy: principal.sub,
      },
      manager,
    );
  }

  // ── History ───────────────────────────────────────────────────────────────────────────────────

  /** The assignment changes of one event, newest first: who, when, and the template and on/off state before and after. */
  async history(eventCode: string): Promise<EmailEventHistoryEntry[]> {
    const event = findEmailEvent(eventCode);
    if (!event) throw new NotFoundException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    if (event.reserved) return [];

    let rowId: number | undefined;
    try {
      rowId = (await this.bindings.findOne({ where: { eventCode: event.code }, select: { id: true } }))?.id;
    } catch (error) {
      if (isMissingTableError(error)) return [];
      throw error;
    }
    if (rowId === undefined) return [];

    const logs = await this.audit.findByModuleAndEntity(EMAIL_EVENT_AUDIT_MODULE, rowId, EMAIL_EVENT_AUDIT_ACTION.BINDING_CHANGED, EMAIL_EVENT_HISTORY_LIMIT);
    const actorIds = [...new Set(logs.map((log) => log.performedBy).filter((id): id is number => typeof id === 'number'))];
    const actors = actorIds.length > 0 ? await this.dataSource.getRepository(User).find({ where: { id: In(actorIds) }, withDeleted: true, select: { id: true, firstName: true, lastName: true } }) : [];
    const nameOf = new Map(actors.map((user) => [user.id, [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || null]));

    return logs.map((log) => {
      const before = parseJson<{ templateKey?: string; isEnabled?: boolean }>(log.oldValue);
      const after = parseJson<{ templateKey?: string; isEnabled?: boolean; changedFields?: string[] }>(log.newValue);
      return {
        id: log.id,
        at: log.createdAt,
        actor: typeof log.performedBy === 'number' ? { id: log.performedBy, name: nameOf.get(log.performedBy) ?? null } : null,
        before: before ? { templateKey: before.templateKey ?? null, isEnabled: before.isEnabled ?? null } : null,
        after: after ? { templateKey: after.templateKey ?? null, isEnabled: after.isEnabled ?? null } : null,
        changedFields: after?.changedFields ?? [],
      };
    });
  }
}
