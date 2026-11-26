import {
  ApiProperty,
  ApiPropertyOptional,
  OmitType,
  PartialType,
} from "@nestjs/swagger";

import {
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from "class-validator";

import {
  IsStrongPassword,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_MESSAGE,
} from "../../../common/validators/strong-password.validator";
import {
  IsMobileNumber,
  IsPersonName,
  Trim,
} from "../../../common/validators/person-fields.validator";

export class CreateUserDto {
  @ApiProperty({
    type: [Number],
    example: [2, 5],
    description:
      "Every role this user starts with — at least one, no duplicates. The first is the primary role.",
  })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @IsInt({ each: true })
  @Min(1, { each: true })
  roleIds!: number[];

  @ApiPropertyOptional()
  @IsOptional()
  reportingManagerId?: number;

  // First and last name share ONE rule with the user's own profile DTO (UpdateOwnProfileDto): trimmed, a real string, not
  // blank, at most 100 characters — see person-fields.validator. The middle name may be blank (it means "none").
  @ApiProperty({
    example: "Fernando",
  })
  @IsPersonName()
  firstName!: string;

  @ApiPropertyOptional({
    example: "A",
  })
  @IsOptional()
  @IsPersonName({ allowBlank: true })
  middleName?: string;

  @ApiProperty({
    example: "Jamil",
  })
  @IsPersonName()
  lastName!: string;

  @ApiPropertyOptional({
    example:
      "Senior Billing Executive",
  })
  @Trim()
  @IsString()
  @IsOptional()
  @MaxLength(150)
  designation?: string;

  @ApiProperty()
  @IsEmail()
  @MaxLength(160)
  email!: string;

  @ApiPropertyOptional({
    example: "+971501234567",
  })
  @IsOptional()
  @IsMobileNumber()
  mobile?: string;

  @ApiPropertyOptional({
    minLength: PASSWORD_MIN_LENGTH,
    maxLength: PASSWORD_MAX_BYTES,
    description: PASSWORD_POLICY_MESSAGE,
  })
  @IsOptional()
  @IsStrongPassword()
  password?: string;

  @ApiPropertyOptional({
    default: true,
  })
  @IsBoolean()
  @IsOptional()
  active?: boolean;

  @ApiPropertyOptional({
    example: "EMP001",
  })
  @Trim()
  @IsString()
  @IsOptional()
  @MaxLength(50)
  employeeCode?: string;

  @ApiPropertyOptional({
    default: false,
    description: "Forces this user to change their password the next time they sign in.",
  })
  @IsBoolean()
  @IsOptional()
  mustChangePassword?: boolean;

}

// `roleIds` is OPTIONAL here, and its meaning is exact: left out, no role is touched; given, it is the COMPLETE set the user
// should hold afterwards (non-empty, no duplicates — the same rules as at creation, so an empty list is a 400, never "remove
// everything"). UserService.update applies only the DIFFERENCE, through the same UserRoleService writes as POST/DELETE
// /users/:id/roles, so the privilege, one-scope, self-change, last-role and last-SUPER_ADMIN rules hold on both paths.
// No password field: a password is changed only through the dedicated change-password / admin-reset flows (which verify the
// current password or the actor's authority, apply the password policy and revoke sessions). With the global
// forbidNonWhitelisted pipe, a request carrying a password — or the stale single `roleId` — is answered with a 400.
export class UpdateUserDto extends PartialType(
  OmitType(CreateUserDto, ["password"] as const),
) { }