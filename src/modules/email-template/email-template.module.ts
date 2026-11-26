import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AttributeModule } from '../attribute/attribute.module';
import { Attribute } from '../attribute/entities/attribute.entity';
import { RolePermissionsModule } from '../role-permissions/role-permissions.module';
import { SettingsModule } from '../settings/settings.module';
import { TaskRunLog } from '../../task-run-log/entities/task-run-log.entity';
import { UserModule } from '../user/user.module';
import { EmailDispatchService } from './email-dispatch.service';
import { EmailEventAdminService } from './email-event-admin.service';
import { EmailEventBindingService } from './email-event-binding.service';
import { EmailEventController } from './email-event.controller';
import { EmailOwnershipService } from './email-ownership.service';
import { EmailTemplateScopeService } from './email-template-scope.service';
import { EmailTemplateController } from './email-template.controller';
import { EmailTemplateService } from './email-template.service';
import { EmailEventBinding } from './entities/email-event-binding.entity';
import { EmailTemplate } from './entities/email-template.entity';
import { EmailTemplateVersion } from './entities/email-template-version.entity';
import { EmailHtmlSanitizer } from './html-sanitizer';

/**
 * E-mail template management and rendering.
 *
 * Imported by AppModule (activated 2026-11-12 — docs/INVITATIONS_AND_EMAIL_TEMPLATES.md). `TypeOrmModule.forFeature([...])` below registers the
 * EmailTemplate entity; its table is created by migration 1795600000000 (src/migrations), and the built-in templates are written by
 * EmailTemplateService on start. The `sanitize-html` package is a dependency of the API (package.json).
 *
 * `EmailTemplateVersion` (Phase 5 — version history) is registered here too, not as a top-level module of its own: it has no controller, no
 * service, no identity apart from "a past snapshot of one EmailTemplate row" — EmailTemplateService reads and writes it directly, inside the
 * same transaction as the template overwrite it snapshots. Its table is created by migration 1797300000000.
 *
 * (`Attribute` is registered here only to read and create the one COMPANY_NAME row; the entity itself belongs to AttributeModule.)
 *
 * Dynamic e-mail events live here too (docs/EMAIL_EVENT_ASSIGNMENTS.md): EmailEventBinding is the `email_event_bindings` row that says which template an
 * event sends (its migration, 1799100000000, is staged in src/migrations-pending until it is approved and moved); EmailEventBindingService reads and
 * writes those rows, EmailDispatchService is what every business service calls to send an event's e-mail (exported), and EmailEventAdminService +
 * EmailEventController are the screen's API — split by OWNERSHIP (EmailOwnershipService; docs/EMAIL_ARCHITECTURE.md): the platform administrator administers the system / authentication
 * events and templates, the business administrator the business ones. They share this module because a template edit must know which events use the template
 * (validation) while a dispatch must know the templates (resolution) — one module keeps that a plain dependency instead of a cycle. `TaskRunLog` is
 * registered here only to count an event's sends of the last day; the entity belongs to TaskRunLogModule. SettingsModule supplies the notification
 * policy that staff notifications are checked against.
 */
@Module({
  imports: [TypeOrmModule.forFeature([EmailTemplate, EmailTemplateVersion, EmailEventBinding, TaskRunLog, Attribute]), AttributeModule, UserModule, SettingsModule, RolePermissionsModule],
  controllers: [EmailTemplateController, EmailEventController],
  providers: [EmailTemplateService, EmailHtmlSanitizer, EmailEventBindingService, EmailDispatchService, EmailEventAdminService, EmailOwnershipService, EmailTemplateScopeService],
  exports: [EmailTemplateService, EmailDispatchService, EmailEventBindingService],
})
export class EmailTemplateModule {}
