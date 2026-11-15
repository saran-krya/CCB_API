import { ApiProperty } from '@nestjs/swagger';
import { IsNotEmpty, IsString, Length } from 'class-validator';

export class BeginMfaEnrollmentResponseDto {
  @ApiProperty({ example: 'JBSWY3DPEHPK3PXP', description: 'For manual entry if the QR code cannot be scanned.' })
  secret!: string;

  @ApiProperty({ example: 'otpauth://totp/CCB:admin%40example.test?secret=...', description: 'Render this as a QR code client-side.' })
  otpauthUrl!: string;

  @ApiProperty({
    example: ['7F3K-9XQP-2MN4'],
    description: 'Shown ONCE — store them somewhere safe. Each is single-use, for when the authenticator device is unavailable.',
  })
  recoveryCodes!: string[];
}

export class ConfirmMfaEnrollmentDto {
  @ApiProperty({ example: '123456' })
  @IsString()
  @IsNotEmpty()
  @Length(6, 6)
  code!: string;
}

export class MfaReauthDto {
  @ApiProperty({ example: '123456', description: 'A current TOTP code (a recovery code is not accepted here — see the route\'s own doc comment).' })
  @IsString()
  @IsNotEmpty()
  @Length(6, 6)
  code!: string;
}

export class RegenerateMfaRecoveryCodesResponseDto {
  @ApiProperty({ example: ['7F3K-9XQP-2MN4'], description: 'Shown ONCE. Replaces every previous recovery code — old ones stop working immediately.' })
  recoveryCodes!: string[];
}

export class MfaStatusResponseDto {
  @ApiProperty()
  enabled!: boolean;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  enrolledAt!: Date | null;

  @ApiProperty({ description: 'Unused recovery codes left. Regenerate before this reaches 0.' })
  recoveryCodesRemaining!: number;
}

export class VerifyMfaLoginDto {
  @ApiProperty({ description: 'The mfaToken returned by POST /auth/login when mfaRequired was true.' })
  @IsString()
  @IsNotEmpty()
  mfaToken!: string;

  @ApiProperty({ example: '123456', description: 'A current TOTP code, or a recovery code (e.g. 7F3K-9XQP-2MN4).' })
  @IsString()
  @IsNotEmpty()
  code!: string;
}
