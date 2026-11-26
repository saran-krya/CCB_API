import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional } from 'class-validator';
import { LEGACY_SYSTEM_SCOPE_VALUE, RBAC_SCOPE } from '../constants/rbac-scope.constants';

const REQUESTABLE_SCOPES: readonly string[] = Object.values(RBAC_SCOPE);

/**
 * The one declaration of a list's / picker's `scope` query parameter (`?scope=system|business`, either case) — the scope a SUPER_ADMIN's request works in (docs/PLATFORM_RBAC.md).
 *
 * The global ValidationPipe whitelists (`forbidNonWhitelisted`), so a query DTO that does not declare `scope` would answer a 400 to the super administrator's own request: this declares it once.
 * Declaring it grants nothing. PermissionGuard reads the raw parameter and records it, `actorFrom` carries it for the SUPER_ADMIN only and `workingScope` is the one place that honours it — every other
 * caller (a SYSTEM_ADMIN, a BUSINESS_ADMIN, a business role) works in its own scope and the value is ignored, so it can never widen anybody's reach. A blank value is "no scope chosen".
 */
export function RequestedScope() {
  return applyDecorators(
    ApiPropertyOptional({
      enum: REQUESTABLE_SCOPES,
      description: 'The scope this request works in — honoured for the SUPER_ADMIN only (the one cross-scope identity); every other caller works in its own scope. System when omitted.',
    }),
    IsOptional(),
    Transform(({ value }: { value: unknown }) => {
      if (typeof value !== 'string') return value;
      const text = value.trim().toUpperCase();
      if (text === '') return undefined;
      // `platform` was the System scope's name until 2026-11-25: an old client's `?scope=platform` still means SYSTEM (LEGACY_SYSTEM_SCOPE_VALUE)
      return text === LEGACY_SYSTEM_SCOPE_VALUE ? RBAC_SCOPE.SYSTEM : text;
    }),
    IsIn(REQUESTABLE_SCOPES),
  );
}
