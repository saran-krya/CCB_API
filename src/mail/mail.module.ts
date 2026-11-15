import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SmtpConfig } from './entities/smtp-config.entity';
import { MailService } from './mail.service';
import { SmtpConfigService } from './smtp-config.service';
import { SmtpSettingsController } from './smtp-settings.controller';

// AuditModule and TaskRunLogModule are NOT imported here even though SmtpConfigService/MailService use
// AuditService/TaskRunLogService — both are @Global() (see audit.module.ts / task-run-log.module.ts) and
// are each imported exactly once from AppModule already, the same reasoning either of their own doc
// comments gives.
@Global()
@Module({
  imports: [ConfigModule, TypeOrmModule.forFeature([SmtpConfig])],
  controllers: [SmtpSettingsController],
  providers: [MailService, SmtpConfigService],
  exports: [MailService, SmtpConfigService],
})
export class MailModule {}
