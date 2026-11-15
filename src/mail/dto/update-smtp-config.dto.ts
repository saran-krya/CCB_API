import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * Every field is an INDEPENDENT override, same convention as the entity: `undefined` (left out of the
 * request body) means "leave this field exactly as it is now" (a partial PATCH never clears a field it does
 * not mention); `null` explicitly clears the override so the field falls back to its environment variable
 * again; a real value sets the override. `password` follows the same "leave blank to keep current password"
 * UX this codebase already uses elsewhere: omit it to keep the stored value, send `null` to clear the
 * override (fall back to `SMTP_PASSWORD`), send a string to set a new one. It is NEVER echoed back — see
 * `SmtpConfigService.getMaskedConfig`.
 */
export class UpdateSmtpConfigDto {
  @ApiPropertyOptional({ description: 'SMTP host; null clears the override (falls back to SMTP_HOST)', example: 'smtp.office365.com', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  host?: string | null;

  @ApiPropertyOptional({ description: 'SMTP port; null clears the override (falls back to SMTP_PORT)', example: 587, nullable: true })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(65535)
  port?: number | null;

  @ApiPropertyOptional({ description: 'SMTP auth user; null clears the override (falls back to SMTP_USER)', example: 'notifications@example.com', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  user?: string | null;

  @ApiPropertyOptional({
    description:
      'SMTP auth password. Omit to keep the current stored value unchanged; send null to clear the override (falls back to SMTP_PASSWORD); send a string to set a new one. Never returned by any GET.',
    example: 'a-new-app-password',
    nullable: true,
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  password?: string | null;

  @ApiPropertyOptional({ description: '"From" address; null clears the override (falls back to SMTP_FROM, then SMTP_USER)', example: 'no-reply@example.com', nullable: true })
  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  from?: string | null;
}

export class SendTestEmailDto {
  @ApiPropertyOptional({ description: 'Who receives the test message', example: 'admin@example.com' })
  @IsEmail()
  @MaxLength(255)
  to!: string;
}
