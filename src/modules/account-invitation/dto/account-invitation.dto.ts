import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';
import { DEFAULT_PAGE, MAX_LIMIT, MIN_LIMIT, MIN_PAGE, SHORT_LIST_DEFAULT_LIMIT } from '../../../common/constants/pagination.constants';
import {
  IsStrongPassword,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_MESSAGE,
} from '../../../common/validators/strong-password.validator';
import { EMAIL_LOCALES } from '../../email-template/email-template.constants';
import { CreateUserDto } from '../../user/dto/create-user.dto';
import { INVITATION_KIND_VALUES, INVITATION_MESSAGE, INVITATION_PRINCIPAL_VALUES, INVITATION_STATUS_VALUES, InvitationKind } from '../account-invitation.constants';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { RequestedScope } from '../../../common/dto/requested-scope.decorator';
import type { RbacScope } from '../../../common/constants/rbac-scope.constants';

/** The shape of a token: 32 random bytes in hex. Anything else cannot be a link we issued, and is refused before the database is asked. */
const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export class InvitationQueryDto {
  @ApiPropertyOptional({ default: DEFAULT_PAGE, minimum: MIN_PAGE })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_PAGE)
  @IsOptional()
  page = DEFAULT_PAGE;

  @ApiPropertyOptional({ default: SHORT_LIST_DEFAULT_LIMIT, minimum: MIN_LIMIT, maximum: MAX_LIMIT })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_LIMIT)
  @Max(MAX_LIMIT)
  @IsOptional()
  limit = SHORT_LIST_DEFAULT_LIMIT;

  @ApiPropertyOptional({ enum: INVITATION_PRINCIPAL_VALUES, description: 'Only staff or only customer invitations' })
  @IsOptional()
  @IsIn(INVITATION_PRINCIPAL_VALUES)
  principalType?: 'staff' | 'customer';

  @ApiPropertyOptional({
    minimum: MIN_PAGE,
    description: 'Only the invitation of this account. Use it with principalType: a staff id and a customer id are separate id spaces.',
  })
  @Type(() => Number)
  @IsInt()
  @Min(MIN_PAGE)
  @IsOptional()
  principalId?: number;

  @ApiPropertyOptional({ enum: INVITATION_STATUS_VALUES })
  @IsOptional()
  @IsIn(INVITATION_STATUS_VALUES)
  status?: 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'CANCELLED';

  @ApiPropertyOptional({
    enum: INVITATION_KIND_VALUES,
    description:
      'Only invitations of this kind (platform administrator, initial / additional business administrator, business user, customer). It narrows what the caller may already see; it never widens it — a caller never sees the other scope\'s kinds.',
  })
  @IsOptional()
  @IsIn(INVITATION_KIND_VALUES)
  kind?: InvitationKind;

  @SearchTerm("Matches the recipient's name or e-mail address. Every word must match one of them.")
  search?: string;

  // The scope a SUPER_ADMIN's list works in (platform: the platform administrators' and the business administrators it handed over to; business: the internal users' and the customers'). Ignored for
  // every other caller, who always sees its own scope's invitations.
  @RequestedScope()
  scope?: RbacScope;
}

/**
 * A new staff account that is invited rather than given a password: the same details as the Create User form, without a password, a
 * "must change password" flag or an active flag — the account is created inactive with NO password and becomes active only when its owner
 * accepts the invitation. Roles are the ones the signed-in administrator is allowed to grant (the same checks as POST /users).
 */
export class InviteStaffDto extends OmitType(CreateUserDto, ['password', 'active', 'mustChangePassword'] as const) {
  @ApiPropertyOptional({
    enum: EMAIL_LOCALES,
    description: "The language of the invitation e-mail and of the page its link opens. It also becomes the new user's own language. Left out: English.",
  })
  @IsOptional()
  @IsIn(EMAIL_LOCALES)
  language?: 'en' | 'ar';
}

/**
 * A new SYSTEM ADMINISTRATOR: the platform's own administrator, invited rather than given a password. The details of the person are the Create User form's, without a password, an active flag or
 * a role choice — the API ALWAYS gives the account the protected SYSTEM_ADMIN role (provisioned with its system policy), and nothing else of the person's choosing except `additionalRoleIds`:
 * further PLATFORM roles the signed-in administrator is allowed to hand out. SUPER_ADMIN and business roles cannot be named (the API refuses them), so no payload can mint a super administrator or
 * give a platform account business access.
 */
export class InviteSystemAdministratorDto extends OmitType(InviteStaffDto, ['roleIds'] as const) {
  @ApiPropertyOptional({
    type: [Number],
    description: 'Additional PLATFORM roles for the new account, on top of the SYSTEM_ADMIN role the API always assigns. Platform roles only — never SUPER_ADMIN, never a business role.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(1, { each: true })
  additionalRoleIds?: number[];
}

export class ValidateInvitationDto {
  @ApiProperty({ description: 'The raw token from the emailed link' })
  // The raw value, not implicit-conversion text: a number or object must be refused, not turned into a string.
  @Transform(({ obj, key }) => (obj as Record<string, unknown>)[key])
  @IsString({ message: INVITATION_MESSAGE.INVALID_LINK })
  @Matches(TOKEN_PATTERN, { message: INVITATION_MESSAGE.INVALID_LINK })
  token!: string;
}

export class AcceptInvitationDto extends ValidateInvitationDto {
  // The same password policy as every other credential in the system; this is the person's own first password, chosen on a public route.
  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_BYTES, description: PASSWORD_POLICY_MESSAGE })
  @IsStrongPassword()
  password!: string;
}
