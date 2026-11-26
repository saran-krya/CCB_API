import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuditModule } from '../../audit/audit.module';
import { MailModule } from '../../mail/mail.module';
import { AccountInvitationModule } from '../account-invitation/account-invitation.module';
import { IamModule } from '../iam/iam.module';
import { SystemHealthModule } from '../system-health/system-health.module';
import { UserRoleModule } from '../user-role/user-role.module';
import { UserModule } from '../user/user.module';
import { SetupController } from './setup.controller';
import { SetupService } from './setup.service';
import { SetupTokenService } from './setup-token.service';

/** The initial application setup: the first-launch SUPER_ADMIN, the platform setup overview, the initial BUSINESS_ADMIN and the completion marker. */
@Module({
  imports: [ConfigModule, AuditModule, MailModule, IamModule, UserModule, UserRoleModule, AccountInvitationModule, SystemHealthModule],
  controllers: [SetupController],
  providers: [SetupService, SetupTokenService],
  exports: [SetupService],
})
export class SetupModule {}
