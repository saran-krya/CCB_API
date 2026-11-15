import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { SECURITY_POLICY_BOUNDS } from '../security-policy.constants';

const B = SECURITY_POLICY_BOUNDS;

/**
 * Every field: a field left OUT of the request body is unchanged; `null` clears that field's override (the
 * code/env default applies again) — the same convention UpdateMyPreferencesDto/UpdateSystemSettingsDto already
 * use. A real number is rejected with 400 outside its documented [min, max] (class-validator here; the service
 * re-checks the same bounds for defence in depth).
 */
export class UpdateSecurityPolicyDto {
  @ApiPropertyOptional({
    nullable: true,
    minimum: B.passwordMinLength.min,
    maximum: B.passwordMinLength.max,
    description: `Minimum password length, in characters. Whole number between ${B.passwordMinLength.min} and ${B.passwordMinLength.max}; null = use the code default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.passwordMinLength.min)
  @Max(B.passwordMinLength.max)
  passwordMinLength?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.passwordRequiredCharacterClasses.min,
    maximum: B.passwordRequiredCharacterClasses.max,
    description: `How many of the 4 character classes (uppercase, lowercase, number, symbol) a password must contain. Whole number between ${B.passwordRequiredCharacterClasses.min} and ${B.passwordRequiredCharacterClasses.max}; null = use the code default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.passwordRequiredCharacterClasses.min)
  @Max(B.passwordRequiredCharacterClasses.max)
  passwordRequiredCharacterClasses?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.lockoutMaxFailedPerAccount.min,
    maximum: B.lockoutMaxFailedPerAccount.max,
    description: `Failed sign-ins one client may collect against one account before that client is refused for it. Whole number between ${B.lockoutMaxFailedPerAccount.min} and ${B.lockoutMaxFailedPerAccount.max}; null = use the env default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.lockoutMaxFailedPerAccount.min)
  @Max(B.lockoutMaxFailedPerAccount.max)
  lockoutMaxFailedPerAccount?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.lockoutMaxFailedPerIp.min,
    maximum: B.lockoutMaxFailedPerIp.max,
    description: `Failed sign-ins one client IP may collect against any accounts before that IP is locked. Whole number between ${B.lockoutMaxFailedPerIp.min} and ${B.lockoutMaxFailedPerIp.max}; null = use the env default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.lockoutMaxFailedPerIp.min)
  @Max(B.lockoutMaxFailedPerIp.max)
  lockoutMaxFailedPerIp?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.lockoutWindowMinutes.min,
    maximum: B.lockoutWindowMinutes.max,
    description: `Length of the sign-in lock-out window, in minutes. Whole number between ${B.lockoutWindowMinutes.min} and ${B.lockoutWindowMinutes.max}; null = use the env default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.lockoutWindowMinutes.min)
  @Max(B.lockoutWindowMinutes.max)
  lockoutWindowMinutes?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.signInRateLimitMaxAttempts.min,
    maximum: B.signInRateLimitMaxAttempts.max,
    description: `The strict per-IP request limit on sign-in/token/credential routes. Whole number between ${B.signInRateLimitMaxAttempts.min} and ${B.signInRateLimitMaxAttempts.max}; null = use the env default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.signInRateLimitMaxAttempts.min)
  @Max(B.signInRateLimitMaxAttempts.max)
  signInRateLimitMaxAttempts?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.signInRateLimitWindowSeconds.min,
    maximum: B.signInRateLimitWindowSeconds.max,
    description: `The window the strict sign-in rate limit applies over, in seconds. Whole number between ${B.signInRateLimitWindowSeconds.min} and ${B.signInRateLimitWindowSeconds.max}; null = use the env default.`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.signInRateLimitWindowSeconds.min)
  @Max(B.signInRateLimitWindowSeconds.max)
  signInRateLimitWindowSeconds?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    minimum: B.refreshTokenLifetimeSeconds.min,
    maximum: B.refreshTokenLifetimeSeconds.max,
    description: `How long a normal (non "remember me") sign-in stays refreshable, in seconds. Whole number between ${B.refreshTokenLifetimeSeconds.min} and ${B.refreshTokenLifetimeSeconds.max}; null = use the env default (REFRESH_TOKEN_EXPIRES_IN).`,
  })
  @IsOptional()
  @IsInt()
  @Min(B.refreshTokenLifetimeSeconds.min)
  @Max(B.refreshTokenLifetimeSeconds.max)
  refreshTokenLifetimeSeconds?: number | null;
}
