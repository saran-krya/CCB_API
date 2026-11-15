import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEmail, IsNotEmpty, IsOptional, IsString } from 'class-validator';
import {
  IsStrongPassword,
  PASSWORD_MAX_BYTES,
  PASSWORD_MIN_LENGTH,
  PASSWORD_POLICY_MESSAGE,
} from '../../common/validators/strong-password.validator';

export class RequestPasswordRecoveryDto {
  @ApiProperty({ example: 'admin@example.com' })
  @IsEmail()
  email!: string;
}

export class ResetPasswordWithRecoveryDto {
  @ApiProperty({ description: 'The token from the password-recovery link.' })
  @IsString()
  @IsNotEmpty()
  token!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_BYTES, description: PASSWORD_POLICY_MESSAGE })
  @IsStrongPassword()
  newPassword!: string;

  @ApiPropertyOptional({ example: '123456', description: 'Required only if the account has MFA enabled — a current TOTP code or a recovery code.' })
  @IsOptional()
  @IsString()
  mfaCode?: string;
}
