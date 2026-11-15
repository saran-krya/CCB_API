import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { loginLockoutLimits } from '../../auth/login-attempts.service';
import { DEFAULT_REFRESH_TOKEN_EXPIRES_IN } from '../../common/constants/auth.constants';
import { ENV_KEY } from '../../common/constants/env.constants';
import { MS_PER_SECOND, SECONDS_PER_MINUTE } from '../../common/constants/time.constants';
import { strictRateLimit } from '../../common/security/throttle-settings';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { PASSWORD_MIN_LENGTH, REQUIRED_CHARACTER_CLASSES } from '../../common/validators/strong-password.validator';
import { durationToMs } from '../../config/runtime-config';
import { UpdateSecurityPolicyDto } from './dto/update-security-policy.dto';
import { SECURITY_POLICY_SETTINGS_ROW_ID, SecurityPolicySettings } from './entities/security-policy-settings.entity';
import {
  getSecurityPolicyOverrides,
  NO_SECURITY_POLICY_OVERRIDES,
  SecurityPolicyOverrides,
  setSecurityPolicyOverrides,
} from './security-policy.cache';
import { SECURITY_POLICY_BOUNDS, SecurityPolicyField, securityPolicyFieldViolation } from './security-policy.constants';

/** How often this (and every other) API instance re-reads the row, so a write made on ANOTHER instance is
 *  eventually seen here too. The instance that performs a write updates its OWN cache instantly (see
 *  updatePolicy below) — this interval only matters for every OTHER instance in a multi-instance deployment. */
const REFRESH_INTERVAL_MS = 60_000;

/** One field's three numbers: what is actually enforced right now, what the code/env default is, and the raw
 *  override row value (null when nothing is overridden — `effective` then equals `default`). */
export interface SecurityPolicyFieldView {
  effective: number;
  default: number;
  override: number | null;
}

export interface SecurityPolicyResponse {
  passwordMinLength: SecurityPolicyFieldView;
  passwordRequiredCharacterClasses: SecurityPolicyFieldView;
  lockoutMaxFailedPerAccount: SecurityPolicyFieldView;
  lockoutMaxFailedPerIp: SecurityPolicyFieldView;
  lockoutWindowMinutes: SecurityPolicyFieldView;
  signInRateLimitMaxAttempts: SecurityPolicyFieldView;
  signInRateLimitWindowSeconds: SecurityPolicyFieldView;
  refreshTokenLifetimeSeconds: SecurityPolicyFieldView;
  bounds: typeof SECURITY_POLICY_BOUNDS;
  updatedAt: string | null;
  updatedBy: number | null;
}

const FIELDS = Object.keys(SECURITY_POLICY_BOUNDS) as SecurityPolicyField[];

/**
 * Settings > System > Security Policy (SUPER_ADMIN) — the DB-backed overrides of the password / lockout /
 * sign-in-rate-limit / refresh-token-lifetime policy that CCB_WEB's SystemSecurityOverview.tsx used to show
 * read-only, sourced only from an env var or a hardcoded constant (its own doc comment, before this feature).
 *
 * How a write here reaches enforcement with NO restart: this service keeps a plain in-memory cache
 * (security-policy.cache.ts) that every enforcement point (the password validator, the sign-in lock-out, the
 * strict sign-in rate limit, the refresh-token lifetime) reads synchronously and fresh on every call — see each
 * of their own doc comments. The cache starts at "no override" (so an installation that never runs this
 * module, or never runs the migration, behaves exactly as it always has), is loaded at boot, refreshed on a
 * timer (multi-instance correctness), and updated instantly in THIS process on every successful write.
 *
 * Every value is bounded to a sane floor/ceiling (security-policy.constants.ts) — re-checked here even though
 * UpdateSecurityPolicyDto's own class-validator decorators already reject an out-of-range number at the HTTP
 * boundary, so a bug in, or a future caller that bypasses, the DTO still cannot write an unsafe value.
 */
@Injectable()
export class SecurityPolicyService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SecurityPolicyService.name);
  private refreshTimer?: NodeJS.Timeout;

  constructor(
    @InjectRepository(SecurityPolicySettings)
    private readonly repo: Repository<SecurityPolicySettings>,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.refreshCache();
    this.refreshTimer = setInterval(() => void this.refreshCache(), REFRESH_INTERVAL_MS);
    // Never keeps the process (or a Jest run) alive just for this.
    this.refreshTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  async getPolicy(): Promise<SecurityPolicyResponse> {
    const row = await this.repo.findOne({ where: { id: SECURITY_POLICY_SETTINGS_ROW_ID } });
    return this.toResponse(row);
  }

  async updatePolicy(dto: UpdateSecurityPolicyDto, actor: AuthenticatedUser): Promise<SecurityPolicyResponse> {
    for (const field of FIELDS) {
      const value = dto[field];
      if (value === undefined || value === null) continue;
      const problem = securityPolicyFieldViolation(field, value);
      if (problem) throw new BadRequestException(problem);
    }

    let row = await this.repo.findOne({ where: { id: SECURITY_POLICY_SETTINGS_ROW_ID } });
    const before = row ? this.toOverrides(row) : NO_SECURITY_POLICY_OVERRIDES;
    const isNewRow = !row;
    row ??= this.repo.create({ id: SECURITY_POLICY_SETTINGS_ROW_ID, ...NO_SECURITY_POLICY_OVERRIDES, updatedBy: null });
    for (const field of FIELDS) {
      if (dto[field] !== undefined) row[field] = dto[field] as number | null;
    }
    row.updatedBy = actor.sub;

    try {
      row = await this.repo.save(row);
    } catch (error) {
      // Two SUPER_ADMINs saving the very first override at once: the loser's INSERT collides on the fixed
      // primary key (id=1) instead of silently creating a second row — re-read the row the winner just
      // created and retry once as an UPDATE.
      if (!isNewRow || !isDuplicateKeyError(error)) throw error;
      row = await this.repo.findOneOrFail({ where: { id: SECURITY_POLICY_SETTINGS_ROW_ID } });
      for (const field of FIELDS) {
        if (dto[field] !== undefined) row[field] = dto[field] as number | null;
      }
      row.updatedBy = actor.sub;
      row = await this.repo.save(row);
    }

    const after = this.toOverrides(row);
    setSecurityPolicyOverrides(after);

    // Same shape as every other administrator credential/security action in this codebase (AuthService.adminResetPassword and
    // neighbours): one AuditService.record() call, never the raw password/lockout numbers withheld — there is nothing
    // sensitive in a threshold, so the full before/after is recorded, unlike a credential action's oldValue/newValue.
    await this.audit.record({
      moduleName: 'security_policy',
      entityId: SECURITY_POLICY_SETTINGS_ROW_ID,
      action: 'SECURITY_POLICY_UPDATED',
      oldValue: before,
      newValue: after,
      performedBy: actor.sub,
    });

    return this.toResponse(row);
  }

  /** Never throws: a missing table (migration not yet applied) or any other read failure leaves the cache at
   *  "no override" — the exact behaviour this installation already had before this feature existed — logged
   *  once, not fatal to boot or to this timer. */
  private async refreshCache(): Promise<void> {
    try {
      const row = await this.repo.findOne({ where: { id: SECURITY_POLICY_SETTINGS_ROW_ID } });
      setSecurityPolicyOverrides(row ? this.toOverrides(row) : NO_SECURITY_POLICY_OVERRIDES);
    } catch (error) {
      this.logger.warn(
        `Could not read security_policy_settings — every value keeps falling back to its env/code default until this succeeds ` +
          `(has the migration been run?): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private toOverrides(row: SecurityPolicySettings): SecurityPolicyOverrides {
    return {
      passwordMinLength: row.passwordMinLength,
      passwordRequiredCharacterClasses: row.passwordRequiredCharacterClasses,
      lockoutMaxFailedPerAccount: row.lockoutMaxFailedPerAccount,
      lockoutMaxFailedPerIp: row.lockoutMaxFailedPerIp,
      lockoutWindowMinutes: row.lockoutWindowMinutes,
      signInRateLimitMaxAttempts: row.signInRateLimitMaxAttempts,
      signInRateLimitWindowSeconds: row.signInRateLimitWindowSeconds,
      refreshTokenLifetimeSeconds: row.refreshTokenLifetimeSeconds,
    };
  }

  /** What REFRESH_TOKEN_EXPIRES_IN resolves to, in seconds, ignoring any override — only ever used to show an
   *  administrator the system default next to their override (the live enforcement point, AuthService, reads
   *  the override itself and never calls this). */
  private defaultRefreshTokenLifetimeSeconds(): number {
    const standard = this.config.get<string>(ENV_KEY.REFRESH_TOKEN_EXPIRES_IN, DEFAULT_REFRESH_TOKEN_EXPIRES_IN);
    try {
      return Math.round(durationToMs(standard) / MS_PER_SECOND);
    } catch {
      return Math.round(durationToMs(DEFAULT_REFRESH_TOKEN_EXPIRES_IN) / MS_PER_SECOND);
    }
  }

  private toResponse(row: SecurityPolicySettings | null): SecurityPolicyResponse {
    const override = row ? this.toOverrides(row) : NO_SECURITY_POLICY_OVERRIDES;
    // getSecurityPolicyOverrides() reflects `row` already (set at boot/refresh/write) for every ordinary request;
    // reading `row` directly here instead keeps this response correct even the very first time this is called,
    // before onModuleInit's first refreshCache() has resolved.
    const passwordDefault = { minLength: PASSWORD_MIN_LENGTH, requiredCharacterClasses: REQUIRED_CHARACTER_CLASSES };
    const passwordEffective = {
      minLength: override.passwordMinLength ?? PASSWORD_MIN_LENGTH,
      requiredCharacterClasses: override.passwordRequiredCharacterClasses ?? REQUIRED_CHARACTER_CLASSES,
    };
    const lockoutDefault = loginLockoutLimits(true);
    const lockoutOverridden = {
      perAccount: override.lockoutMaxFailedPerAccount ?? lockoutDefault.perAccount,
      perIp: override.lockoutMaxFailedPerIp ?? lockoutDefault.perIp,
      windowSeconds: (override.lockoutWindowMinutes ?? lockoutDefault.windowSeconds / SECONDS_PER_MINUTE) * SECONDS_PER_MINUTE,
    };
    const rateDefault = strictRateLimit(true).default;
    const rateDefaultLimit = rateDefault.limit();
    const rateDefaultTtlSeconds = Math.round(rateDefault.ttl() / MS_PER_SECOND);
    const rateEffectiveLimit = override.signInRateLimitMaxAttempts ?? rateDefaultLimit;
    const rateEffectiveTtlSeconds = override.signInRateLimitWindowSeconds ?? rateDefaultTtlSeconds;
    const refreshDefault = this.defaultRefreshTokenLifetimeSeconds();

    const field = (effective: number, def: number, ov: number | null): SecurityPolicyFieldView => ({ effective, default: def, override: ov });

    return {
      passwordMinLength: field(passwordEffective.minLength, passwordDefault.minLength, override.passwordMinLength),
      passwordRequiredCharacterClasses: field(
        passwordEffective.requiredCharacterClasses,
        passwordDefault.requiredCharacterClasses,
        override.passwordRequiredCharacterClasses,
      ),
      lockoutMaxFailedPerAccount: field(lockoutOverridden.perAccount, lockoutDefault.perAccount, override.lockoutMaxFailedPerAccount),
      lockoutMaxFailedPerIp: field(lockoutOverridden.perIp, lockoutDefault.perIp, override.lockoutMaxFailedPerIp),
      lockoutWindowMinutes: field(
        Math.round(lockoutOverridden.windowSeconds / SECONDS_PER_MINUTE),
        Math.round(lockoutDefault.windowSeconds / SECONDS_PER_MINUTE),
        override.lockoutWindowMinutes,
      ),
      signInRateLimitMaxAttempts: field(rateEffectiveLimit, rateDefaultLimit, override.signInRateLimitMaxAttempts),
      signInRateLimitWindowSeconds: field(rateEffectiveTtlSeconds, rateDefaultTtlSeconds, override.signInRateLimitWindowSeconds),
      refreshTokenLifetimeSeconds: field(override.refreshTokenLifetimeSeconds ?? refreshDefault, refreshDefault, override.refreshTokenLifetimeSeconds),
      bounds: SECURITY_POLICY_BOUNDS,
      updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
      updatedBy: row?.updatedBy ?? null,
    };
  }
}
