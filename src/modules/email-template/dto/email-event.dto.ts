import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, Matches } from 'class-validator';
import { EMAIL_LOCALES, TEMPLATE_KEY_PATTERN, EMAIL_TEMPLATE_MESSAGE } from '../email-template.constants';

/** Changes an event's assignment: which template it sends and/or whether it is switched on. At least one of the two. */
export class UpdateEmailEventBindingDto {
  @ApiPropertyOptional({ example: 'PAYMENT_REMINDER', description: 'The key of the template the event sends (every language of the key is used)' })
  @IsOptional()
  @IsString()
  @Matches(TEMPLATE_KEY_PATTERN, { message: EMAIL_TEMPLATE_MESSAGE.KEY_INVALID })
  templateKey?: string;

  @ApiPropertyOptional({ description: 'Switch the event on or off. A mandatory event cannot be switched off.' })
  @IsOptional()
  @IsBoolean()
  isEnabled?: boolean;
}

/** A preview or a test e-mail of one event: in a language, optionally with a template that is not assigned yet (to try it before assigning). */
export class EmailEventPreviewDto {
  @ApiProperty({ enum: EMAIL_LOCALES })
  @IsIn(EMAIL_LOCALES)
  locale!: string;

  @ApiPropertyOptional({ description: 'Preview this template instead of the assigned one. It must be compatible with the event.' })
  @IsOptional()
  @IsString()
  @Matches(TEMPLATE_KEY_PATTERN, { message: EMAIL_TEMPLATE_MESSAGE.KEY_INVALID })
  templateKey?: string;
}
