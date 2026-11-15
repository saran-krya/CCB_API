import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { ENV_KEY } from '../common/constants/env.constants';
import { decryptSecret, encryptSecret, isEncryptionKeyConfigured } from '../common/utils/encryption.util';
import { UpdateSmtpConfigDto } from './dto/update-smtp-config.dto';
import { SmtpConfig, SMTP_CONFIG_SINGLETON_ID } from './entities/smtp-config.entity';
import { SMTP_SETTINGS_AUDIT_ACTION, SMTP_SETTINGS_AUDIT_MODULE } from './smtp-settings.constants';

/** The config a send actually needs right now, every field independently DB-override-or-env. `password` is the
 *  real decrypted value — this type never leaves this service/`MailService`; nothing built from it is ever
 *  returned over the API (see `MaskedSmtpConfigResponse` for what IS returned). */
export interface EffectiveSmtpConfig {
  host: string | null;
  port: number | null;
  user: string | null;
  password: string | null;
  from: string;
}

/** Which of the five fields are currently a DB override vs. falling back to their environment variable —
 *  drives the "leave blank to keep current" UX: a blank password field means "keep the DB override" when
 *  `overrides.password` is true, or "keep using SMTP_PASSWORD" when it is false. */
export interface SmtpOverrideFlags {
  host: boolean;
  port: boolean;
  user: boolean;
  password: boolean;
  from: boolean;
}

export interface MaskedSmtpConfigResponse {
  host: string | null;
  port: number | null;
  user: string | null;
  from: string;
  /** Whether a password is configured at all right now (DB override or SMTP_PASSWORD) — never the value. */
  passwordSet: boolean;
  overrides: SmtpOverrideFlags;
}

/**
 * Reads/writes the optional DB override of SMTP settings (Phase 5 — "Add SMTP/mail server configuration in
 * Platform Settings") and is the one place that knows how to merge it with the environment variables
 * `MailService` read directly before this feature existed. See `entities/smtp-config.entity.ts` and the
 * `1797100000000-AddSmtpConfigOverride` migration for the storage contract.
 *
 * Fallback contract (critical — do not weaken): `getEffectiveConfig()` returns PURE environment values when
 * no row exists, and falls back to the environment PER FIELD when a row exists but some fields are null. An
 * installation that never opens the new Platform Settings screen therefore sends mail exactly as it did
 * before this service existed.
 *
 * The real SMTP password is decrypted only inside `getEffectiveConfig()` (consumed by `MailService`) — every
 * other read (`getMaskedConfig`, used by the Platform Settings screen) gets `passwordSet`/`overrides.password`
 * booleans instead, never the value, the same discipline `UserService`/`MfaService` already apply to
 * `password_hash`/`mfa_secret_encrypted`.
 */
@Injectable()
export class SmtpConfigService {
  private readonly logger = new Logger(SmtpConfigService.name);

  constructor(
    @InjectRepository(SmtpConfig)
    private readonly repo: Repository<SmtpConfig>,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
  ) {}

  /** Pure environment values — exactly what `MailService` read directly from `ConfigService` before this
   *  feature existed. Never throws: a missing/blank variable simply reads as null (checked, as before, only
   *  where a send actually needs it). */
  private envDefaults(): EffectiveSmtpConfig {
    const host = this.config.get<string>('SMTP_HOST')?.trim() || null;
    const portRaw = this.config.get<string>('SMTP_PORT')?.trim();
    const port = portRaw ? Number(portRaw) : NaN;
    const user = this.config.get<string>(ENV_KEY.SMTP_USER)?.trim() || null;
    const password = this.config.get<string>('SMTP_PASSWORD') || null;
    const from = this.config.get<string>('SMTP_FROM')?.trim() || user || '';
    return { host, port: Number.isFinite(port) ? port : null, user, password, from };
  }

  /** The one override row, or null if nothing has ever been saved. `withPassword` controls whether the
   *  (`select: false`) encrypted password column is also loaded — callers that only need to know WHETHER a
   *  password is stored, or that are about to overwrite it unconditionally, can leave it out. */
  private findOverrideRow(withPassword: boolean): Promise<SmtpConfig | null> {
    const qb = this.repo.createQueryBuilder('c').where('c.id = :id', { id: SMTP_CONFIG_SINGLETON_ID });
    if (withPassword) qb.addSelect('c.passwordEncrypted');
    return qb.getOne();
  }

  /** Empty/whitespace-only input is treated the same as `null` (clears the override) — a blank field saved by
   *  mistake must behave the same as deliberately clearing it, not as an override of "". `undefined` is
   *  returned unchanged so callers can keep three-way undefined/null/value semantics. */
  private normalize(value: string | null | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  /**
   * The config a send needs RIGHT NOW: DB override where one is set, environment variable where it is not —
   * independently per field. This is the only place `MailService` reads SMTP settings from (see
   * `../mail.service.ts`).
   */
  async getEffectiveConfig(): Promise<EffectiveSmtpConfig> {
    const env = this.envDefaults();
    const row = await this.findOverrideRow(true);
    if (!row) return env;

    let password = env.password;
    if (row.passwordEncrypted) {
      try {
        password = decryptSecret(row.passwordEncrypted);
      } catch (err) {
        // A stored value that can no longer be decrypted (e.g. ENCRYPTION_KEY rotated without re-entering the
        // SMTP password) must fail loudly on the next send, never silently fall back to the environment
        // password for a host the admin explicitly overrode.
        const message = err instanceof Error ? err.message : String(err);
        this.logger.error(`[SMTP] Stored password override could not be decrypted: ${message}`);
        throw new Error('The stored SMTP password could not be decrypted (check ENCRYPTION_KEY). Re-enter the SMTP password in Platform Settings to fix this.');
      }
    }

    return {
      host: row.host ?? env.host,
      port: row.port ?? env.port,
      user: row.user ?? env.user,
      password,
      from: row.from ?? env.from,
    };
  }

  /** The masked view the Platform Settings screen reads: effective values for everything except the password
   *  (`passwordSet` + `overrides.password` only). */
  async getMaskedConfig(): Promise<MaskedSmtpConfigResponse> {
    const env = this.envDefaults();
    const row = await this.findOverrideRow(true);
    return this.toMasked(row, env);
  }

  private toMasked(row: SmtpConfig | null, env: EffectiveSmtpConfig): MaskedSmtpConfigResponse {
    const overrides: SmtpOverrideFlags = {
      host: row?.host != null,
      port: row?.port != null,
      user: row?.user != null,
      password: !!row?.passwordEncrypted,
      from: row?.from != null,
    };
    return {
      host: row?.host ?? env.host,
      port: row?.port ?? env.port,
      user: row?.user ?? env.user,
      from: row?.from ?? env.from,
      passwordSet: overrides.password || !!env.password,
      overrides,
    };
  }

  /**
   * Applies a partial override and returns the masked view (never the password). Every changed field is
   * validated/normalized before anything is written. Writes exactly one audit entry
   * (`SMTP_SETTINGS_AUDIT_MODULE`/`UPDATE_CONFIG`) whose payload never carries the password VALUE — only
   * `passwordChanged: true` when the request included a `password` field at all (set OR cleared).
   */
  async updateConfig(dto: UpdateSmtpConfigDto, actorId: number | null): Promise<MaskedSmtpConfigResponse> {
    const existing = await this.findOverrideRow(true);
    const env = this.envDefaults();
    const oldMasked = this.toMasked(existing, env);

    const row =
      existing ??
      this.repo.create({
        id: SMTP_CONFIG_SINGLETON_ID,
        host: null,
        port: null,
        user: null,
        passwordEncrypted: null,
        from: null,
        updatedBy: null,
      });

    if (dto.host !== undefined) row.host = this.normalize(dto.host) ?? null;
    if (dto.port !== undefined) row.port = dto.port;
    if (dto.user !== undefined) row.user = this.normalize(dto.user) ?? null;
    if (dto.from !== undefined) row.from = this.normalize(dto.from) ?? null;

    const passwordChanged = dto.password !== undefined;
    if (passwordChanged) {
      const normalizedPassword = dto.password === null ? null : dto.password!.trim() || null;
      if (normalizedPassword === null) {
        row.passwordEncrypted = null;
      } else {
        if (!isEncryptionKeyConfigured()) {
          throw new Error('ENCRYPTION_KEY is not set — set it in the environment before storing an SMTP password override (see common/utils/encryption.util.ts).');
        }
        row.passwordEncrypted = encryptSecret(normalizedPassword);
      }
    }

    row.updatedBy = actorId;
    const saved = await this.repo.save(row);
    const newMasked = this.toMasked(saved, env);

    await this.audit.record({
      moduleName: SMTP_SETTINGS_AUDIT_MODULE,
      entityId: SMTP_CONFIG_SINGLETON_ID,
      action: SMTP_SETTINGS_AUDIT_ACTION.UPDATE_CONFIG,
      oldValue: { host: oldMasked.host, port: oldMasked.port, user: oldMasked.user, from: oldMasked.from, passwordSet: oldMasked.passwordSet },
      newValue: { host: newMasked.host, port: newMasked.port, user: newMasked.user, from: newMasked.from, passwordSet: newMasked.passwordSet, passwordChanged },
      performedBy: actorId,
    });

    return newMasked;
  }

  /** Records a "send test email" attempt — success or failure, recipient masked the same way `MailService`
   *  masks every other recipient (see `mail.service.ts`'s `maskEmail`). Never includes any credential. */
  async recordTestEmailAudit(to: string, result: { sent: boolean; error?: string }, actorId: number | null): Promise<void> {
    await this.audit.record({
      moduleName: SMTP_SETTINGS_AUDIT_MODULE,
      entityId: SMTP_CONFIG_SINGLETON_ID,
      action: result.sent ? SMTP_SETTINGS_AUDIT_ACTION.TEST_EMAIL_SENT : SMTP_SETTINGS_AUDIT_ACTION.TEST_EMAIL_FAILED,
      newValue: { to: maskEmailForAudit(to), ...(result.error ? { error: result.error } : {}) },
      performedBy: actorId,
    });
  }
}

/** Local copy of `MailService`'s own `maskEmail` (not exported from there) — audit entries must mask the
 *  recipient the same way the send log already does. */
function maskEmailForAudit(email: string): string {
  const [local, domain] = email.split('@');
  if (!domain) return '***';
  const maskedLocal = local.length <= 2 ? '*'.repeat(local.length) : `${local[0]}${'*'.repeat(local.length - 2)}${local[local.length - 1]}`;
  return `${maskedLocal}@${domain}`;
}
