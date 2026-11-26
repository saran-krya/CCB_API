import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditModule } from './audit/audit.module';
import { TaskRunLogModule } from './task-run-log/task-run-log.module';
import { RedisModule } from './redis/redis.module';
import { AuthModule } from './auth/auth.module';
import { BootstrapModule } from './bootstrap/bootstrap.module';
import { MailModule } from './mail/mail.module';
import { typeOrmConfig } from './config/typeorm.config';
import { resolveEnvFilePath } from './config/env-file';
import { validateEnv } from './config/env.validation';
import { CommunityModule } from './modules/community/community.module';
import { HierarchyArchiveModule } from './modules/hierarchy-archive/hierarchy-archive.module';
import { ProviderArchiveModule } from './modules/provider/provider-archive.module';
import { PropertyModule } from './modules/property/property.module';
import { RoleModule } from './modules/role/role.module';
import { UnitModule } from './modules/unit/unit.module';
import { CustomerModule } from './modules/customer/customer.module';
import { UserModule } from './modules/user/user.module';
import { UserRoleModule } from './modules/user-role/user-role.module';
import { SubModulesModule } from './modules/sub-modules/sub-modules.module';
import { RolePermissionsModule } from './modules/role-permissions/role-permissions.module';
import { ScreensModule } from './modules/screens/screens.module';
import { PModulesModule } from './modules/pmodules/pmodules.module';
import { ActionsModule } from './modules/actions/actions.module';
import { BillingCycleModule } from './modules/billing-cycle/billing-cycle.module';
import { LovModule } from './modules/lov/lov.module';
import { AttributeModule } from './modules/attribute/attribute.module';
import { BusinessCodeMigrationModule } from './common/migrations/business-code-migration.module';
import { MeterUniquenessMigrationModule } from './common/migrations/meter-uniqueness-migration.module';
import { MeterReadingUniquenessMigrationModule } from './common/migrations/meter-reading-uniqueness-migration.module';
import { TariffModule } from './modules/tariff/tariff.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { MeterModule } from './modules/meter/meter.module';
import { SftpModule } from './modules/sftp/sftp.module';
import { ReadingSourceModule } from './modules/reading-source/reading-source.module';
import { MeterMasterImportModule } from './modules/meter-master-import/meter-master-import.module';
import { RegistrationDocumentRuleModule } from './modules/registration-document-rule/registration-document-rule.module';
import { RegistrationRequestModule } from './modules/registration-request/registration-request.module';
import { OcrModule } from './modules/ocr/ocr.module';
import { CustomerPortalModule } from './modules/customer-portal/customer-portal.module';
import { BillingReadinessModule } from './modules/billing-readiness/billing-readiness.module';
import { BillingManagementModule } from './modules/billing-management/billing-management.module';
import { BillRunModule } from './modules/bill-run/bill-run.module';
import { FieldInspectionModule } from './modules/field-inspection/field-inspection.module';
import { WorkflowModule } from './modules/workflow/workflow.module';
import { IamModule } from './modules/iam/iam.module';
import { RbacScopeModule } from './modules/iam/rbac-scope.module';
import { SettingsModule } from './modules/settings/settings.module';
import { GlobalSearchModule } from './modules/global-search/global-search.module';
import { SystemHealthModule } from './modules/system-health/system-health.module';
import { SetupModule } from './modules/setup/setup.module';
import { EmailTemplateModule } from './modules/email-template/email-template.module';
import { AccountInvitationModule } from './modules/account-invitation/account-invitation.module';
import { AppBrandingModule } from './modules/app-branding/app-branding.module';
import { SecurityPolicyModule } from './modules/security-policy/security-policy.module';
import { IntegrationModule } from './modules/integration/integration.module';
import { CoolingServiceModule } from './modules/cooling-service/cooling-service.module';
import { HealthModule } from './health/health.module';
import { MetricsModule } from './metrics/metrics.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: resolveEnvFilePath(), validate: validateEnv }),
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync(typeOrmConfig),
    AuditModule,
    TaskRunLogModule,
    RedisModule,
    MailModule,
    AuthModule,
    RoleModule,
    UserModule,
    UserRoleModule,
    CommunityModule,
    HierarchyArchiveModule,
    ProviderArchiveModule,
    PropertyModule,
    UnitModule,
    CustomerModule,
    PModulesModule,
    SubModulesModule,
    ActionsModule,
    RolePermissionsModule,
    ScreensModule,
    BillingCycleModule,
    TariffModule,
    LovModule,
    AttributeModule,
    BusinessCodeMigrationModule,
    MeterUniquenessMigrationModule,
    MeterReadingUniquenessMigrationModule,
    DashboardModule,
    MeterModule,
    SftpModule,
    ReadingSourceModule,
    MeterMasterImportModule,
    RegistrationDocumentRuleModule,
    RegistrationRequestModule,
    OcrModule,
    BootstrapModule,
    CustomerPortalModule,
    BillingReadinessModule,
    BillingManagementModule,
    BillRunModule,
    FieldInspectionModule,
    WorkflowModule,
    RbacScopeModule,
    IamModule,
    SettingsModule,
    GlobalSearchModule,
    SystemHealthModule,
    SetupModule,
    EmailTemplateModule,
    AccountInvitationModule,
    AppBrandingModule,
    SecurityPolicyModule,
    IntegrationModule,
    CoolingServiceModule,
    HealthModule,
    MetricsModule,
  ],
})
export class AppModule {}
