import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { CreateUserDto } from '../../user/dto/create-user.dto';
import { IsStrongPassword, PASSWORD_MAX_BYTES, PASSWORD_MIN_LENGTH, PASSWORD_POLICY_MESSAGE } from '../../../common/validators/strong-password.validator';
import { SETUP_TOKEN_MAX_LENGTH, SETUP_TOKEN_MIN_LENGTH } from '../setup.constants';

/** The person details both setup accounts carry — the same fields, and the same validation, as Create User. */
class SetupPersonDto extends PickType(CreateUserDto, ['firstName', 'middleName', 'lastName', 'email', 'mobile', 'designation', 'employeeCode'] as const) {}

/**
 * The first SUPER_ADMIN of an installation that has none. Public route — so it is gated by the one-time SETUP TOKEN the API prints to its own log
 * when it is first asked (or reads from INITIAL_SETUP_TOKEN): only someone with access to the server can open this door. The person chooses their own
 * password, under the same policy as every other credential.
 */
export class InitialSuperAdminDto extends SetupPersonDto {
  @ApiProperty({ description: 'The one-time setup token printed in the API log (or INITIAL_SETUP_TOKEN).' })
  @IsString()
  @MinLength(SETUP_TOKEN_MIN_LENGTH)
  @MaxLength(SETUP_TOKEN_MAX_LENGTH)
  setupToken!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_BYTES, description: PASSWORD_POLICY_MESSAGE })
  @IsStrongPassword()
  password!: string;
}

/** The corrected e-mail address of an initial administrator (system or business) whose invitation was cancelled. Validated exactly like the address of Create User. */
export class ChangeAdministratorEmailDto extends PickType(CreateUserDto, ['email'] as const) {}

/**
 * What BOTH initial administrators (the system administrator and the business administrator) are created with: the person, and how they get access. Neither has a role field — the API
 * chooses the predefined role itself. Without a `password` the account is created inactive and invited by e-mail (it becomes active when its owner accepts); with one, it is created active
 * with that temporary password and must replace it at its first sign-in (for an installation without e-mail).
 */
class SetupAdministratorDto extends SetupPersonDto {
  @ApiPropertyOptional({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_BYTES, description: `Temporary password — leave out to send an invitation instead. ${PASSWORD_POLICY_MESSAGE}` })
  @IsOptional()
  @IsStrongPassword()
  password?: string;

  @ApiPropertyOptional({ enum: ['en', 'ar'], description: 'The language of the invitation e-mail. Left out: English.' })
  @IsOptional()
  @IsString()
  language?: 'en' | 'ar';
}

/**
 * The initial SYSTEM_ADMIN — the platform's own administrator, created by SUPER_ADMIN. The role is NOT chosen and no policy is: the API verifies (or provisions) the predefined, protected SYSTEM_ADMIN
 * role with its system-managed policy and assigns that role — nothing else. There is deliberately no `roleIds` and no way to confirm an existing role: a role that already carries the name without
 * being system-managed is refused, never adopted (it would hand its holders the platform permissions).
 */
export class CreateSystemAdminDto extends SetupAdministratorDto {}

/**
 * The initial BUSINESS_ADMIN, created by SUPER_ADMIN. The role is NOT chosen: the API finds or creates the predefined BUSINESS_ADMIN role and assigns
 * it. Without a `password` the account is created inactive and invited by e-mail (it becomes active when its owner accepts); with one, it is created
 * active with that temporary password and must replace it at its first sign-in (for an installation without e-mail).
 */
export class CreateBusinessAdminDto extends SetupAdministratorDto {
  @ApiPropertyOptional({
    description:
      'Confirm that a role already named BUSINESS_ADMIN (an ordinary role created before the name was reserved) becomes the predefined business administrator role: every account holding it gains the full business permissions.',
  })
  @IsOptional()
  @IsBoolean()
  adoptExistingRole?: boolean;
}
