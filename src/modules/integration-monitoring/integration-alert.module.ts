import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EmailTemplateModule } from '../email-template/email-template.module';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { SettingsModule } from '../settings/settings.module';
import { User } from '../user/entities/user.entity';
import { UserRoleModule } from '../user-role/user-role.module';
import { IntegrationAlert } from './entities/integration-alert.entity';
import { IntegrationAlertNotifierService } from './integration-alert-notifier.service';
import { IntegrationAlertService } from './integration-alert.service';

/**
 * The alert core of the meter integration — raising an alert (idempotently, by key) and e-mailing it — kept in a module of its own with NO dependency on the reading, integration or meter modules,
 * so any of them can raise an alert (a changed unit conversion, a failed synchronization) without a circular import. The monitoring module (sweep, exceptions, dashboard) sits on top of it.
 */
@Module({
  imports: [TypeOrmModule.forFeature([IntegrationAlert, User]), EmailTemplateModule, SettingsModule, RolePermissionsModule, UserRoleModule],
  providers: [IntegrationAlertService, IntegrationAlertNotifierService],
  exports: [IntegrationAlertService, IntegrationAlertNotifierService],
})
export class IntegrationAlertModule {}
