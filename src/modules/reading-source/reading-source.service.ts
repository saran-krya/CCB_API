import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { IsNull, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { IntegrationAlertOrigin, IntegrationAlertSeverity, IntegrationAlertType } from '../integration-monitoring/entities/integration-alert.entity';
import { IntegrationAlertService } from '../integration-monitoring/integration-alert.service';
import { todayInBusinessZone } from '../../common/utils/business-date.util';
import { AUDIT_ACTION, AUDIT_MODULE, READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { encryptSecret } from '../../common/utils/encryption.util';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MeterExternalId } from '../reading-ingestion/entities/meter-external-id.entity';
import { ReadingRawPayload } from '../reading-ingestion/entities/reading-raw-payload.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingSourceRun } from '../reading-ingestion/entities/reading-source-run.entity';
import { LegacySourceService } from '../reading-ingestion/legacy-source.service';
import { MappingConfig } from '../reading-ingestion/mapping/mapping.types';
import { validateMapping } from '../reading-ingestion/mapping/mapping-validator';
import { AllowlistEntry, DEFAULT_BREAKER_THRESHOLD, ExpectationConfig, PausedReason, RetryPolicy, RunTrigger, ScheduleType, SourceHealth } from '../reading-ingestion/reading-source.constants';
import { computeNextRun, evaluateHealth } from '../reading-ingestion/source-health';
import { SftpCronService } from '../sftp/sftp-cron.service';
import { TriggerSource } from '../sftp/entities/trigger-source.enum';
import { AdapterDescriptor, AdapterError, ConnectionTestResult, SourceContext } from './adapters/reading-source-adapter.interface';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { CreateReadingSourceDto, ListQueryDto, MeterExternalIdDto, PreviewMappingDto, TestDraftConnectionDto, UpdateReadingSourceDto } from './dto/reading-source.dto';
import {
  allowlistDiffers,
  BUSINESS_ACCESS,
  BUSINESS_REFUSAL,
  businessConfig,
  changedBusinessKeys,
  changedConnectionKeys,
  CONNECTION_REFUSAL,
  connectionConfigured,
  isConnectionIssue,
  mergeBusinessConfig,
  mergeConnectionConfig,
  SourceAccess,
  visibleError,
} from './reading-source-connection';
import { MappingPreview, ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { ReadingSourceRunnerService } from './reading-source-runner.service';
import { SourceFields, validateSourceFields } from './reading-source-validation';
import { buildContext } from './source-context';
import { authSummary, decryptAuth, encryptAuth, mergeAuth } from './source-credentials';
import { applySearch } from '../../common/utils/search-text.util';
import { describeUnitChange, UnitSettings, unitSettingsEqual, unitSettingsOf } from './unit-conversion.util';

const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;

/** A webhook source is switched on only once the secret its sender signs with exists: until then every delivery would be refused, and an enabled source nobody finished setting up looks like a working one. */
export const WEBHOOK_SECRET_REQUIRED =
  "A webhook source can be enabled only after its secret has been generated and stored. Ask the platform administrator to generate the secret on the source's page, then enable the source.";
export const WEBHOOK_NOT_ENABLED_AT_CREATION =
  'A webhook source cannot be enabled when it is registered: its secret does not exist yet. Register it, have the platform administrator generate the secret, then enable it.';
export const WEBHOOK_HAS_NOTHING_TO_TEST = "A webhook source is called by its sender, so there is nothing to test before it exists. Register it, generate its secret, then check it from its page.";

/** What an API response says about a source — NEVER a credential or a webhook secret. */
export interface ReadingSourceView {
  id: number;
  code: string;
  name: string;
  description: string | null;
  adapterKey: string;
  adapterLabel: string | null;
  mode: string | null;
  isLegacy: boolean;
  enabled: boolean;
  paused: boolean;
  pausedReason: PausedReason | null;
  config: Record<string, unknown>;
  mapping: Record<string, unknown> | null;
  scheduleType: ScheduleType;
  scheduleValue: string | null;
  timezone: string;
  retryPolicy: RetryPolicy | null;
  breakerThreshold: number;
  networkAllowlist: AllowlistEntry[];
  expectation: ExpectationConfig | null;
  retentionDays: number | null;
  auth: { configured: boolean; fields: string[] };
  /** Whether the connection's required settings (address / host / folder / topics) are filled, and whether the caller may change the connection. A caller without the connection permission never receives the connection's values. */
  connection: { configured: boolean; canManage: boolean };
  webhook: { configured: boolean; endpoint: string } | null;
  health: {
    status: SourceHealth;
    lastAttemptAt: Date | null;
    lastSuccessAt: Date | null;
    lastFailureAt: Date | null;
    lastError: string | null;
    consecutiveFailures: number;
    nextRunAt: Date | null;
    lastMessageAt: Date | null;
  };
  createdAt: Date;
  updatedAt: Date;
}

@Injectable()
export class ReadingSourceService {
  private readonly logger = new Logger(ReadingSourceService.name);

  constructor(
    @InjectRepository(ReadingSource) private readonly sources: Repository<ReadingSource>,
    @InjectRepository(ReadingSourceRun) private readonly runs: Repository<ReadingSourceRun>,
    @InjectRepository(ReadingRawPayload) private readonly payloads: Repository<ReadingRawPayload>,
    @InjectRepository(MeterExternalId) private readonly aliases: Repository<MeterExternalId>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    private readonly registry: ReadingSourceAdapterRegistry,
    private readonly runner: ReadingSourceRunnerService,
    private readonly pipeline: ReadingSourcePipelineService,
    private readonly legacy: LegacySourceService,
    private readonly audit: AuditService,
    @Optional() private readonly sftpCron?: SftpCronService,
    /** Raises the alert when a unit conversion is changed (absent in a test that does not need it). */
    @Optional() private readonly alerts?: IntegrationAlertService,
  ) {}

  adapters() {
    return this.registry.list();
  }

  // ── reading ─────────────────────────────────────────────────────────────────────────────────────────────────────
  /** A source as an API response. `access.connection` false (the default): the connection's values are left out — only the business settings of `config` are returned. */
  toView(source: ReadingSource, now = new Date(), access: SourceAccess = BUSINESS_ACCESS): ReadingSourceView {
    const known = this.registry.has(source.adapterKey);
    const descriptor = known ? this.registry.get(source.adapterKey).describe() : null;
    const storedConfig = source.isLegacy ? { ...(source.config ?? {}), ...this.legacy.envSummary() } : (source.config ?? {});
    const config = access.connection ? storedConfig : businessConfig(storedConfig, descriptor, source.isLegacy ? ['cronEnabled'] : []);
    return {
      id: source.id,
      code: source.code,
      name: source.name,
      description: source.description,
      adapterKey: source.adapterKey,
      adapterLabel: descriptor?.label ?? null,
      mode: descriptor?.mode ?? null,
      isLegacy: source.isLegacy,
      enabled: source.enabled,
      paused: source.paused,
      pausedReason: source.pausedReason,
      config,
      mapping: source.mapping,
      scheduleType: source.scheduleType,
      scheduleValue: source.scheduleValue,
      timezone: source.timezone,
      retryPolicy: source.retryPolicy,
      breakerThreshold: source.breakerThreshold,
      // the approved private hosts name machines on the customer's network: only the platform administrator is told
      networkAllowlist: access.connection ? (source.networkAllowlist ?? []) : [],
      expectation: source.expectation,
      retentionDays: source.retentionDays,
      // the encrypted columns are never selected by a normal read: `authConfigured` comes from a separate, narrow lookup (see withAuthSummary)
      auth: { configured: false, fields: [] },
      connection: { configured: source.isLegacy || connectionConfigured(storedConfig, descriptor), canManage: access.connection },
      webhook: descriptor?.mode === 'push' ? { configured: false, endpoint: `/api/v1/reading-ingest/${source.code}` } : null,
      health: {
        status: evaluateHealth(source, now),
        lastAttemptAt: source.lastAttemptAt,
        lastSuccessAt: source.lastSuccessAt,
        lastFailureAt: source.lastFailureAt,
        lastError: visibleError(source.lastError, access),
        consecutiveFailures: source.consecutiveFailures,
        nextRunAt: source.nextRunAt,
        lastMessageAt: source.lastMessageAt,
      },
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
    };
  }

  /** Adds `auth` / `webhook.configured` from the encrypted columns — reading them only to name which settings exist, never to return a value. */
  private async withSecretSummaries(views: ReadingSourceView[], access: SourceAccess): Promise<ReadingSourceView[]> {
    if (views.length === 0) return views;
    const rows = await this.sources.createQueryBuilder('s').select(['s.id']).addSelect(['s.authConfigEncrypted', 's.webhookSecretEncrypted']).where('s.id IN (:...ids)', { ids: views.map((v) => v.id) }).getMany();
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const view of views) {
      const row = byId.get(view.id);
      const descriptor = this.registry.has(view.adapterKey) ? this.registry.get(view.adapterKey).describe() : null;
      view.auth = view.isLegacy ? { configured: true, fields: [] } : authSummary(descriptor, row?.authConfigEncrypted);
      // which credential fields exist (a username, a key …) says how the source authenticates: only the platform administrator is told
      if (!access.connection) view.auth = { configured: view.auth.configured, fields: [] };
      if (view.webhook) view.webhook.configured = !!row?.webhookSecretEncrypted;
    }
    return views;
  }

  async list(access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView[]> {
    const rows = await this.sources.find({ order: { isLegacy: 'DESC', name: 'ASC' } });
    const now = new Date();
    return this.withSecretSummaries(rows.map((r) => this.toView(r, now, access)), access);
  }

  async getEntity(id: number): Promise<ReadingSource> {
    const source = await this.sources.findOne({ where: { id } });
    if (!source) throw new NotFoundException('Reading source not found.');
    return source;
  }

  async findOne(id: number, access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView> {
    const [view] = await this.withSecretSummaries([this.toView(await this.getEntity(id), new Date(), access)], access);
    return view;
  }

  // ── writing ─────────────────────────────────────────────────────────────────────────────────────────────────────
  private fieldsOf(source: ReadingSource): SourceFields {
    return {
      name: source.name,
      description: source.description,
      config: source.config ?? {},
      mapping: source.mapping,
      scheduleType: source.scheduleType,
      scheduleValue: source.scheduleValue,
      timezone: source.timezone,
      retryPolicy: source.retryPolicy,
      breakerThreshold: source.breakerThreshold,
      networkAllowlist: source.networkAllowlist,
      expectation: source.expectation,
      retentionDays: source.retentionDays,
    };
  }

  /** New allowlist entries are stamped with who approved them and when; entries that were already approved keep their original approval. */
  private stampAllowlist(submitted: ReadonlyArray<{ host: string; port?: number; note?: string }> | null | undefined, previous: AllowlistEntry[] | null, userId?: number | null): AllowlistEntry[] | null {
    if (!submitted) return null;
    const known = new Map((previous ?? []).map((e) => [`${e.host.trim().toLowerCase()}:${e.port ?? ''}`, e]));
    return submitted.map((e) => {
      const key = `${e.host.trim().toLowerCase()}:${e.port ?? ''}`;
      const before = known.get(key);
      return {
        host: e.host.trim(),
        ...(e.port !== undefined ? { port: e.port } : {}),
        ...(e.note ? { note: e.note.slice(0, 200) } : {}),
        approvedBy: before?.approvedBy ?? userId ?? null,
        approvedAt: before?.approvedAt ?? new Date().toISOString(),
      };
    });
  }

  private throwIssues(issues: Array<{ path: string; message: string }>, descriptor?: AdapterDescriptor | null, access: SourceAccess = BUSINESS_ACCESS): never {
    const message = issues.map((i) => `${i.path}: ${i.message}`);
    // A business administrator who cannot finish the connection is told who can, instead of being left with a list of fields it has no access to.
    if (!access.connection && descriptor !== undefined && issues.some((i) => isConnectionIssue(i.path.replace(/^config\./, ''), descriptor))) message.push(`${CONNECTION_REFUSAL} Ask the platform administrator to complete the connection.`);
    throw new BadRequestException({ message, issues });
  }

  /** A connection-only caller (the platform administrator) may not register a source or change its business settings: refuse, naming what it tried to change (never a value). */
  private refuseBusinessChange(what: string[], userId?: number): never {
    this.logger.warn(`User ${userId ?? '?'} tried to change the business settings of a reading source without READING_SOURCE_MANAGE: ${what.join(', ')}`);
    throw new ForbiddenException({ message: `${BUSINESS_REFUSAL} Not allowed here: ${what.join(', ')}.`, code: 'READING_SOURCE_BUSINESS_FORBIDDEN', fields: what });
  }

  /** A business-only caller may not set or change the connection: refuse, naming what it tried to change (never a value). */
  private refuseConnectionChange(what: string[], userId?: number): never {
    this.logger.warn(`User ${userId ?? '?'} tried to change the connection of a reading source without READING_SOURCE_CONNECTION_MANAGE: ${what.join(', ')}`);
    throw new ForbiddenException({ message: `${CONNECTION_REFUSAL} Not allowed here: ${what.join(', ')}.`, code: 'READING_SOURCE_CONNECTION_FORBIDDEN', fields: what });
  }

  async create(dto: CreateReadingSourceDto, userId?: number, access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView> {
    if (!this.registry.has(dto.adapterKey)) throw new BadRequestException(`There is no reading source adapter "${dto.adapterKey}".`);
    if (await this.sources.exist({ where: { code: dto.code } })) throw new ConflictException(`A source with the code "${dto.code}" already exists.`);
    const adapter = this.registry.get(dto.adapterKey);
    const descriptor = adapter.describe();
    const auth = dto.auth ?? {};

    // Registering a source is the business's: the platform administrator (connection only) completes the connection of a source that exists.
    if (!access.business) this.refuseBusinessChange(['registration'], userId);

    if (!access.connection) {
      // A business administrator registers the source and its business settings; the connection (address, credentials, allow-list) is entered once, by the platform administrator.
      const forbidden = [
        ...(Object.keys(auth).length > 0 ? ['auth'] : []),
        ...(dto.networkAllowlist && dto.networkAllowlist.length > 0 ? ['networkAllowlist'] : []),
        ...changedConnectionKeys({}, dto.config ?? {}, descriptor),
      ];
      if (forbidden.length > 0) this.refuseConnectionChange(forbidden, userId);
      if (dto.enabled === true) throw new BadRequestException(`A source is switched on once its connection is configured. ${CONNECTION_REFUSAL} Register it now and enable it afterwards.`);
    }

    // its secret does not exist yet, so a webhook source can only be registered switched off
    if (dto.enabled === true && adapter.mode === 'push') throw new BadRequestException(WEBHOOK_NOT_ENABLED_AT_CREATION);

    const allowlist = this.stampAllowlist(dto.networkAllowlist, null, userId);
    const fields: SourceFields = {
      name: dto.name.trim(),
      description: dto.description?.trim() || null,
      config: dto.config ?? {},
      mapping: dto.mapping ?? null,
      scheduleType: dto.scheduleType ?? (adapter.mode === 'push' ? ScheduleType.PUSH : adapter.mode === 'stream' ? ScheduleType.STREAM : ScheduleType.MANUAL),
      scheduleValue: dto.scheduleValue ?? null,
      timezone: dto.timezone ?? 'Asia/Dubai',
      // retries belong to a source that is pulled: a pushed or streamed one has no run to retry
      retryPolicy: adapter.mode === 'pull' ? ((dto.retryPolicy as unknown as RetryPolicy | null) ?? null) : null,
      breakerThreshold: dto.breakerThreshold ?? DEFAULT_BREAKER_THRESHOLD,
      networkAllowlist: allowlist,
      expectation: (dto.expectation as unknown as ExpectationConfig | null) ?? null,
      retentionDays: dto.retentionDays ?? null,
    };
    const enabled = dto.enabled === true;
    const { issues } = validateSourceFields(adapter, fields, auth, { isLegacy: false, requireMapping: enabled, deferConnection: !access.connection });
    if (issues.length > 0) this.throwIssues(issues, descriptor, access);

    const now = new Date();
    const saved = await this.sources.save(
      this.sources.create({
        code: dto.code,
        name: fields.name,
        description: fields.description,
        adapterKey: dto.adapterKey,
        isLegacy: false,
        enabled,
        paused: false,
        pausedReason: null,
        config: fields.config,
        authConfigEncrypted: Object.keys(auth).length > 0 ? encryptAuth(auth) : null,
        mapping: fields.mapping,
        scheduleType: fields.scheduleType,
        scheduleValue: fields.scheduleValue,
        timezone: fields.timezone,
        retryPolicy: fields.retryPolicy,
        breakerThreshold: fields.breakerThreshold,
        networkAllowlist: fields.networkAllowlist,
        expectation: fields.expectation,
        retentionDays: fields.retentionDays,
        nextRunAt: enabled ? computeNextRun(fields.scheduleType, fields.scheduleValue, fields.timezone, now) : null,
        updatedBy: userId ?? null,
      }),
    );
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: saved.id, action: AUDIT_ACTION.CREATE, oldValue: null, newValue: this.auditSnapshot(saved, Object.keys(auth)), performedBy: userId ?? null });
    return this.findOne(saved.id, access);
  }

  async update(id: number, dto: UpdateReadingSourceDto, userId?: number, access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView> {
    const source = await this.sources.createQueryBuilder('s').addSelect('s.authConfigEncrypted').addSelect('s.webhookSecretEncrypted').where('s.id = :id', { id }).getOne();
    if (!source) throw new NotFoundException('Reading source not found.');
    const adapter = this.registry.get(source.adapterKey);
    const descriptor = adapter.describe();

    if (source.isLegacy) {
      // The legacy source's connection, schedule and mapping belong to the SFTP_* environment and the nightly job: only its description, expectation and retention are editable here.
      const forbidden = (['config', 'auth', 'mapping', 'scheduleType', 'scheduleValue', 'timezone', 'retryPolicy', 'breakerThreshold', 'networkAllowlist', 'enabled', 'name'] as const).filter((k) => (dto as Record<string, unknown>)[k] !== undefined);
      if (forbidden.length > 0) throw new BadRequestException(`The legacy SFTP source is configured by the SFTP_* environment settings: ${forbidden.join(', ')} cannot be changed here.`);
    }

    // The connection is the platform administrator's. A business administrator may submit the whole form it was shown (which carries no connection values): business settings are
    // applied, the stored connection is kept as it is, and an attempt to CHANGE a connection setting, a credential or the allow-list is refused.
    if (!access.connection) {
      const forbidden = [
        ...(dto.auth !== undefined && Object.keys(dto.auth).length > 0 ? ['auth'] : []),
        ...(dto.networkAllowlist !== undefined && allowlistDiffers(source.networkAllowlist, dto.networkAllowlist) ? ['networkAllowlist'] : []),
        ...(dto.config !== undefined ? changedConnectionKeys(source.config ?? {}, dto.config, descriptor) : []),
      ];
      if (forbidden.length > 0) this.refuseConnectionChange(forbidden, userId);
    }
    // The platform administrator (connection only) completes the CONNECTION of a source the business registered, and nothing else: a business setting in the request — a name, the
    // mapping, the schedule, the expected deliveries, retention, enabling, or an adapter business setting whose value would change — is refused; the stored business settings are kept.
    if (access.connection && !access.business) {
      const forbidden = [
        ...(['name', 'description', 'mapping', 'scheduleType', 'scheduleValue', 'timezone', 'retryPolicy', 'breakerThreshold', 'expectation', 'retentionDays', 'enabled'] as const).filter(
          (key) => (dto as Record<string, unknown>)[key] !== undefined,
        ),
        ...(dto.config !== undefined ? changedBusinessKeys(source.config ?? {}, dto.config, descriptor) : []),
      ];
      if (forbidden.length > 0) this.refuseBusinessChange(forbidden, userId);
    }
    const submittedAuth = access.connection ? dto.auth : undefined;
    const submittedAllowlist = access.connection ? dto.networkAllowlist : undefined;
    const submittedConfig =
      dto.config === undefined
        ? undefined
        : access.connection
          ? access.business
            ? dto.config
            : mergeConnectionConfig(source.config ?? {}, dto.config, descriptor)
          : mergeBusinessConfig(source.config ?? {}, dto.config, descriptor);

    const before = this.auditSnapshot(source, []);
    // what the mapping says about units NOW, to tell afterwards whether this save changed the meaning of the readings that come next
    const unitsBefore = unitSettingsOf(source.mapping as Record<string, unknown> | null);
    const authBefore = decryptAuth(source.authConfigEncrypted);
    const auth = submittedAuth !== undefined ? mergeAuth(authBefore, submittedAuth) : authBefore;
    const next: SourceFields = {
      ...this.fieldsOf(source),
      ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
      ...(dto.description !== undefined ? { description: dto.description?.trim() || null } : {}),
      ...(submittedConfig !== undefined ? { config: submittedConfig } : {}),
      ...(dto.mapping !== undefined ? { mapping: dto.mapping } : {}),
      ...(dto.scheduleType !== undefined ? { scheduleType: dto.scheduleType } : {}),
      ...(dto.scheduleValue !== undefined ? { scheduleValue: dto.scheduleValue } : {}),
      ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
      // (a source that is not pulled has no retries: what a stale form sends for one is ignored)
      ...(dto.retryPolicy !== undefined && adapter.mode === 'pull' ? { retryPolicy: dto.retryPolicy as unknown as RetryPolicy | null } : {}),
      ...(dto.breakerThreshold !== undefined ? { breakerThreshold: dto.breakerThreshold } : {}),
      ...(submittedAllowlist !== undefined ? { networkAllowlist: this.stampAllowlist(submittedAllowlist, source.networkAllowlist, userId) } : {}),
      ...(dto.expectation !== undefined ? { expectation: dto.expectation as unknown as ExpectationConfig | null } : {}),
      ...(dto.retentionDays !== undefined ? { retentionDays: dto.retentionDays } : {}),
    };
    const enabling = dto.enabled === true && !source.enabled;
    const stillEnabled = dto.enabled ?? source.enabled;
    const { issues } = source.isLegacy ? { issues: [] } : validateSourceFields(adapter, next, auth, { isLegacy: false, requireMapping: stillEnabled || enabling });
    if (issues.length > 0) this.throwIssues(issues, descriptor, access);
    // a webhook source is switched on only once its secret exists
    if (enabling && adapter.mode === 'push' && !source.isLegacy && !source.webhookSecretEncrypted) throw new BadRequestException(WEBHOOK_SECRET_REQUIRED);

    const scheduleChanged = next.scheduleType !== source.scheduleType || next.scheduleValue !== source.scheduleValue || next.timezone !== source.timezone;
    Object.assign(source, next, { enabled: stillEnabled, updatedBy: userId ?? null });
    if (submittedAuth !== undefined) source.authConfigEncrypted = Object.keys(auth).length > 0 ? encryptAuth(auth) : null;
    if (!source.isLegacy && (scheduleChanged || enabling)) source.nextRunAt = stillEnabled && !source.paused ? computeNextRun(source.scheduleType, source.scheduleValue, source.timezone, new Date()) : null;
    const saved = await this.sources.save(source);

    const changed = this.changedSettings(before, this.auditSnapshot(saved, []));
    if (submittedAuth !== undefined) changed.push('auth');
    const allowlistChanged = submittedAllowlist !== undefined && JSON.stringify(before.networkAllowlist) !== JSON.stringify(this.auditSnapshot(saved, []).networkAllowlist);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: saved.id, action: AUDIT_ACTION.UPDATE, oldValue: before, newValue: { ...this.auditSnapshot(saved, []), changed, ...(submittedAuth !== undefined ? { authFields: Object.keys(auth) } : {}) }, performedBy: userId ?? null });
    const unitsAfter = unitSettingsOf(saved.mapping as Record<string, unknown> | null);
    if (!saved.isLegacy && !unitSettingsEqual(unitsBefore, unitsAfter)) await this.noteConversionChange(saved, unitsBefore, unitsAfter, userId);
    if (allowlistChanged) await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: saved.id, action: READING_SOURCE_AUDIT_ACTION.ALLOWLIST, oldValue: before.networkAllowlist, newValue: this.auditSnapshot(saved, []).networkAllowlist, performedBy: userId ?? null });
    return this.findOne(saved.id, access);
  }

  /**
   * The unit conversion of a mapping was changed: every reading that arrives afterwards means something else (a factor of 1000 instead of 1 is a thousand-fold jump). It is audited and an alert is opened for a
   * person to look at the next readings; only a person closes it. Never fails the save: a problem here is logged.
   */
  private async noteConversionChange(source: ReadingSource, before: UnitSettings, after: UnitSettings, userId?: number): Promise<void> {
    const what = describeUnitChange(before, after);
    try {
      await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: source.id, action: READING_SOURCE_AUDIT_ACTION.CONVERSION_CHANGED, oldValue: before, newValue: { ...after, change: what }, performedBy: userId });
      await this.alerts?.raise({
        type: IntegrationAlertType.CONVERSION_CHANGED,
        origin: IntegrationAlertOrigin.READING_SOURCE,
        sourceId: source.id,
        severity: IntegrationAlertSeverity.MEDIUM,
        title: 'Unit conversion changed',
        message: `${source.name}: the unit conversion of its mapping was changed (${what}). Readings already stored keep the value they were stored with; check the next readings from this source against the meters.`,
        details: { sourceName: source.name, sourceCode: source.code, change: what },
      });
    } catch (error) {
      this.logger.warn(`The change of the unit conversion of source ${source.id} could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async setEnabled(id: number, enabled: boolean, userId?: number, access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView> {
    // switching a source on or off is the business's (READING_SOURCE_MANAGE): the route says so, and the service does not rely on the route alone
    if (!access.business) this.refuseBusinessChange([enabled ? 'enable' : 'disable'], userId);
    const source = await this.sources.createQueryBuilder('s').addSelect('s.authConfigEncrypted').addSelect('s.webhookSecretEncrypted').where('s.id = :id', { id }).getOne();
    if (!source) throw new NotFoundException('Reading source not found.');
    if (source.isLegacy) throw new BadRequestException('The legacy SFTP source is switched on and off by SFTP_CRON_ENABLED, not here.');
    if (enabled) {
      const adapter = this.registry.get(source.adapterKey);
      const { issues } = validateSourceFields(adapter, this.fieldsOf(source), decryptAuth(source.authConfigEncrypted), { isLegacy: false, requireMapping: true });
      if (issues.length > 0) this.throwIssues(issues, adapter.describe(), access);
      // a webhook source is switched on only once the secret its sender signs with has been generated and stored
      if (adapter.mode === 'push' && !source.webhookSecretEncrypted) throw new BadRequestException(WEBHOOK_SECRET_REQUIRED);
    }
    source.enabled = enabled;
    source.updatedBy = userId ?? null;
    source.nextRunAt = enabled && !source.paused ? computeNextRun(source.scheduleType, source.scheduleValue, source.timezone, new Date()) : null;
    await this.sources.save(source);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: enabled ? READING_SOURCE_AUDIT_ACTION.ENABLE : READING_SOURCE_AUDIT_ACTION.DISABLE, oldValue: { enabled: !enabled }, newValue: { enabled }, performedBy: userId ?? null });
    return this.findOne(id, access);
  }

  async pause(id: number, userId?: number, access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView> {
    if (!access.business) this.refuseBusinessChange(['pause'], userId);
    const source = await this.getEntity(id);
    if (source.isLegacy) throw new BadRequestException('The legacy SFTP source is paused by turning SFTP_CRON_ENABLED off.');
    if (source.paused) throw new ConflictException(`This source is already paused (${source.pausedReason}).`);
    await this.sources.update(id, { paused: true, pausedReason: PausedReason.MANUAL, nextRunAt: null, healthStatus: SourceHealth.PAUSED });
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: READING_SOURCE_AUDIT_ACTION.PAUSE, oldValue: { paused: false }, newValue: { paused: true, reason: PausedReason.MANUAL }, performedBy: userId ?? null });
    return this.findOne(id, access);
  }

  /** Resuming clears the failure streak and the pause reason (an authentication pause included — the administrator is vouching that the credentials are fixed). */
  async resume(id: number, userId?: number, access: SourceAccess = BUSINESS_ACCESS): Promise<ReadingSourceView> {
    if (!access.business) this.refuseBusinessChange(['resume'], userId);
    const source = await this.getEntity(id);
    if (source.isLegacy) throw new BadRequestException('The legacy SFTP source is resumed by turning SFTP_CRON_ENABLED on.');
    if (!source.paused) throw new ConflictException('This source is not paused.');
    const previous = source.pausedReason;
    await this.sources.update(id, {
      paused: false,
      pausedReason: null,
      consecutiveFailures: 0,
      lastError: null,
      healthStatus: SourceHealth.IDLE,
      nextRunAt: source.enabled ? computeNextRun(source.scheduleType, source.scheduleValue, source.timezone, new Date()) : null,
    });
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: READING_SOURCE_AUDIT_ACTION.RESUME, oldValue: { paused: true, reason: previous }, newValue: { paused: false }, performedBy: userId ?? null });
    return this.findOne(id, access);
  }

  async remove(id: number, userId?: number): Promise<{ deleted: true }> {
    const source = await this.getEntity(id);
    if (source.isLegacy) throw new BadRequestException('The legacy SFTP source cannot be deleted.');
    if ((await this.payloads.count({ where: { source: { id } } })) > 0) throw new ConflictException('This source has received data: disable it instead — its batches and readings keep their trace.');
    await this.aliases.delete({ source: { id } });
    await this.runs.delete({ source: { id } });
    await this.sources.delete(id);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: AUDIT_ACTION.DELETE, oldValue: this.auditSnapshot(source, []), newValue: null, performedBy: userId ?? null });
    return { deleted: true };
  }

  // ── testing and previewing (read-only) ──────────────────────────────────────────────────────────────────────────
  private async runTest(adapterKey: string, ctx: SourceContext): Promise<ConnectionTestResult & { errorKind?: string }> {
    const adapter = this.registry.get(adapterKey);
    const started = Date.now();
    try {
      return await adapter.testConnection(ctx);
    } catch (err) {
      const e = err instanceof AdapterError ? err : new AdapterError('transient', err instanceof Error ? err.message : String(err));
      return { ok: false, message: e.message, latencyMs: Date.now() - started, errorKind: e.kind };
    }
  }

  async testConnection(id: number, userId?: number): Promise<ConnectionTestResult & { errorKind?: string }> {
    const source = await this.runner.loadWithSecrets(id);
    if (!source) throw new NotFoundException('Reading source not found.');
    let ctx: SourceContext;
    try {
      ctx = buildContext(source);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'The source could not be prepared.', latencyMs: 0, errorKind: 'config' };
    }
    const result = await this.runTest(source.adapterKey, ctx);
    // The administrator's own test hit the same lock-out risk as a scheduled run: a refused credential pauses the source so nothing retries it automatically.
    if (!result.ok && result.errorKind === 'auth' && !source.isLegacy && !source.paused) {
      await this.sources.update(id, { paused: true, pausedReason: PausedReason.AUTH_FAILURE, nextRunAt: null, healthStatus: SourceHealth.NEEDS_ATTENTION, lastError: result.message.slice(0, 500), lastFailureAt: new Date() });
    }
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: READING_SOURCE_AUDIT_ACTION.TEST_CONNECTION, oldValue: null, newValue: { ok: result.ok, errorKind: result.errorKind ?? null, latencyMs: result.latencyMs }, performedBy: userId ?? null });
    return result;
  }

  /** A connection test of settings that are not saved yet (the "Test connection" of the create form). */
  async testDraft(dto: TestDraftConnectionDto, userId?: number): Promise<ConnectionTestResult & { errorKind?: string }> {
    if (!this.registry.has(dto.adapterKey)) throw new BadRequestException(`There is no reading source adapter "${dto.adapterKey}".`);
    const adapter = this.registry.get(dto.adapterKey);
    // a push source is called by its sender: before it exists there is nothing for a test to reach, and a "not ready" answer would only mislead
    if (adapter.mode === 'push') throw new BadRequestException(WEBHOOK_HAS_NOTHING_TO_TEST);
    const mapping = dto.mapping ? validateMapping(dto.mapping, { allowPassthrough: false }) : null;
    const config = dto.config ?? {};
    const auth = dto.auth ?? {};
    const issues = adapter.validateConfig(config, auth, mapping?.ok ? mapping.config : null);
    if (issues.length > 0) this.throwIssues(issues.map((i) => ({ path: i.path, message: i.message })));
    const ctx: SourceContext = {
      source: { id: 0, code: 'draft', name: 'draft', timezone: dto.timezone ?? 'Asia/Dubai', isLegacy: false },
      config,
      auth,
      allowlist: (dto.networkAllowlist ?? []).map((e) => ({ host: e.host, port: e.port })),
      mapping: mapping?.ok ? (mapping.config as MappingConfig) : null,
      checkpoint: null,
      now: () => new Date(),
    };
    const result = await this.runTest(dto.adapterKey, ctx);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: null, action: READING_SOURCE_AUDIT_ACTION.TEST_CONNECTION, oldValue: null, newValue: { adapterKey: dto.adapterKey, draft: true, ok: result.ok, errorKind: result.errorKind ?? null }, performedBy: userId ?? null });
    return result;
  }

  /** Shows what a sample payload would become under a mapping (the one being edited, or the saved one) — writes nothing. */
  async previewMapping(id: number | null, dto: PreviewMappingDto): Promise<MappingPreview> {
    const source = id ? await this.getEntity(id) : null;
    const rawMapping = dto.mapping ?? source?.mapping ?? null;
    if (!rawMapping) throw new BadRequestException('There is no mapping to preview: send one, or save one on the source first.');
    const checked = validateMapping(rawMapping, { allowPassthrough: source?.isLegacy ?? false });
    if (!checked.ok || !checked.config) return { ok: false, error: checked.issues.map((i) => `${i.path}: ${i.message}`).join(' · '), rows: [], rejected: [], truncated: false };
    if (!dto.payloadBase64 && dto.payloadText === undefined) throw new BadRequestException('Send a sample payload (payloadBase64 or payloadText).');
    const content = dto.payloadBase64 !== undefined ? Buffer.from(dto.payloadBase64, 'base64') : Buffer.from(dto.payloadText ?? '', 'utf8');
    if (content.length === 0) throw new BadRequestException('The sample payload is empty.');
    if (content.length > MAX_PREVIEW_BYTES) throw new BadRequestException(`The sample payload is larger than ${MAX_PREVIEW_BYTES / 1024 / 1024} MB.`);
    return this.pipeline.preview(checked.config, id, content, dto.fileName ?? null);
  }

  // ── running ─────────────────────────────────────────────────────────────────────────────────────────────────────
  async runNow(id: number, userId?: number): Promise<Record<string, unknown>> {
    const source = await this.getEntity(id);
    let summary: Record<string, unknown>;
    if (source.isLegacy) {
      // the legacy source is run by the nightly job's own code (its lock, retries and archiving are untouched)
      if (!this.sftpCron) throw new ServiceUnavailableException('The SFTP job is not available.');
      const result = await this.sftpCron.runOnce(TriggerSource.MANUAL, userId);
      if (result.busy) throw new ConflictException('An SFTP run is already in progress — wait for it to finish before starting another.');
      if (result.unreachable) throw new ServiceUnavailableException(`The SFTP server could not be reached: ${result.error ?? 'connection failed'}`);
      summary = { source: source.code, status: 'completed', processed: result.processed, failed: result.failed, skipped: result.skipped };
    } else {
      const report = await this.runner.run(id, { trigger: RunTrigger.MANUAL, userId });
      if (report.busy || !report.run) throw new ConflictException('This source is already being run — wait for it to finish.');
      const run = report.run;
      summary = { source: source.code, runId: run.id, status: run.status, batches: run.batchesReceived, readingsInserted: run.readingsInserted, readingsDuplicate: run.readingsDuplicate, readingsConflict: run.readingsConflict, readingsAnomaly: run.readingsAnomaly, rowsRejected: run.rowsRejected, error: run.errorSummary };
    }
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: READING_SOURCE_AUDIT_ACTION.RUN, oldValue: null, newValue: summary, performedBy: userId ?? null });
    return summary;
  }

  // ── push credentials ────────────────────────────────────────────────────────────────────────────────────────────
  /** Issues a brand-new webhook secret for a push source, returned in plain text EXACTLY ONCE (the previous secret stops working at once). */
  async generateWebhookSecret(id: number, userId?: number, access: SourceAccess = BUSINESS_ACCESS): Promise<{ secret: string; endpoint: string; signature: string }> {
    // a secret is part of the connection: the route needs READING_SOURCE_CONNECTION_MANAGE, and the service does not rely on the route alone
    if (!access.connection) this.refuseConnectionChange(['webhookSecret'], userId);
    const source = await this.getEntity(id);
    if (this.registry.get(source.adapterKey).mode !== 'push') throw new BadRequestException('Only a push (webhook) source has a webhook secret.');
    const secret = randomBytes(32).toString('hex');
    await this.sources.update(id, { webhookSecretEncrypted: encryptSecret(secret), updatedBy: userId ?? null });
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: id, action: READING_SOURCE_AUDIT_ACTION.WEBHOOK_SECRET, oldValue: null, newValue: { regenerated: true }, performedBy: userId ?? null });
    return { secret, endpoint: `/api/v1/reading-ingest/${source.code}`, signature: 'X-Signature: hex HMAC-SHA256 of the exact request body with this secret; X-Event-Id: a unique id per event' };
  }

  // ── meter identifiers ───────────────────────────────────────────────────────────────────────────────────────────
  async listAliases(sourceId: number, query: ListQueryDto) {
    await this.getEntity(sourceId);
    const qb = this.aliases.createQueryBuilder('a').innerJoinAndSelect('a.subMeter', 'm').where('a.source_id = :sourceId', { sourceId }).andWhere("a.status = 'verified' AND a.valid_to IS NULL");
    applySearch(qb, ['a.external_id', 'm.sub_meter_code'], query.search);
    const [rows, total] = await qb.orderBy('a.externalId', 'ASC').skip((query.page - 1) * query.limit).take(query.limit).getManyAndCount();
    return { items: rows.map((a) => ({ id: a.id, externalId: a.externalId, meterCode: a.subMeter.subMeterCode, note: a.note, createdAt: a.createdAt })), total, page: query.page, limit: query.limit };
  }

  async addAlias(sourceId: number, dto: MeterExternalIdDto, userId?: number) {
    const source = await this.getEntity(sourceId);
    const meter = await this.subMeters.findOne({ where: { subMeterCode: dto.meterCode.trim() } });
    if (!meter) throw new NotFoundException(`There is no sub meter with the sub meter code "${dto.meterCode}".`);
    if (await this.aliases.exist({ where: { source: { id: sourceId }, externalId: dto.externalId.trim(), status: 'verified', validTo: IsNull() } })) throw new ConflictException(`"${dto.externalId}" is already mapped for this source.`);
    const saved = await this.aliases.save(
      this.aliases.create({ source, subMeter: meter, externalId: dto.externalId.trim(), note: dto.note?.trim() || null, status: 'verified', method: 'manual_alias', validFrom: null, validTo: null, verifiedAt: new Date(), verifiedBy: userId ?? null, createdBy: userId ?? null }),
    );
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: sourceId, action: READING_SOURCE_AUDIT_ACTION.ALIAS_ADD, oldValue: null, newValue: { externalId: saved.externalId, meterCode: meter.subMeterCode }, performedBy: userId ?? null });
    return { id: saved.id, externalId: saved.externalId, meterCode: meter.subMeterCode, note: saved.note, createdAt: saved.createdAt };
  }

  async removeAlias(sourceId: number, aliasId: number, userId?: number): Promise<{ deleted: true }> {
    const alias = await this.aliases.findOne({ where: { id: aliasId, source: { id: sourceId } }, relations: { subMeter: true } });
    if (!alias) throw new NotFoundException('Meter identifier not found.');
    // never deleted: the mapping is revoked (and closed today), so the readings attributed through it stay traceable
    if (alias.status !== 'verified' || alias.validTo !== null) throw new NotFoundException('Meter identifier not found.');
    alias.status = 'revoked';
    alias.validTo = todayInBusinessZone();
    alias.revokedAt = new Date();
    alias.revokedBy = userId ?? null;
    alias.revokedReason = 'Removed on the source\'s Meter identifiers tab';
    await this.aliases.save(alias);
    await this.audit.record({ moduleName: AUDIT_MODULE.READING_SOURCE, entityId: sourceId, action: READING_SOURCE_AUDIT_ACTION.ALIAS_REMOVE, oldValue: { externalId: alias.externalId, meterCode: alias.subMeter.subMeterCode }, newValue: null, performedBy: userId ?? null });
    return { deleted: true };
  }

  // ── audit snapshots (never a credential) ────────────────────────────────────────────────────────────────────────
  private auditSnapshot(source: ReadingSource, authFieldNames: string[]) {
    return {
      code: source.code,
      name: source.name,
      adapterKey: source.adapterKey,
      enabled: source.enabled,
      config: source.config,
      mapping: source.mapping,
      scheduleType: source.scheduleType,
      scheduleValue: source.scheduleValue,
      timezone: source.timezone,
      retryPolicy: source.retryPolicy,
      breakerThreshold: source.breakerThreshold,
      networkAllowlist: source.networkAllowlist,
      expectation: source.expectation,
      retentionDays: source.retentionDays,
      authFields: authFieldNames,
    };
  }

  private changedSettings(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
    return Object.keys(after).filter((k) => k !== 'authFields' && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  }
}
