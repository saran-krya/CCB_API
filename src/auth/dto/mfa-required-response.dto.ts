import { ApiProperty } from '@nestjs/swagger';

/** What POST /auth/login answers with INSTEAD of TokenResponseDto when the account has MFA enabled — no
 *  access or refresh token exists yet; `mfaToken` names the challenge POST /auth/mfa/verify-login must
 *  complete to get one. Never a bearer token itself: it carries no authorization of its own (see
 *  MfaService.beginLoginChallenge's own doc comment). */
export class MfaRequiredResponseDto {
  @ApiProperty({ example: true })
  mfaRequired!: true;

  @ApiProperty({ example: 'f3a9c1d2...', description: 'Opaque, single-use, short-lived — submit with the code to POST /auth/mfa/verify-login.' })
  mfaToken!: string;
}
