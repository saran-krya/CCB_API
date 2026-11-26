import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { RolesGuard } from '../common/guards/roles.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RouteScopeGuard } from '../common/guards/route-scope.guard';
import { PasswordChangeGuard } from '../common/guards/password-change.guard';
import { CustomerAccessGuard } from '../common/guards/customer-access.guard';
import { throttlerModuleOptions } from '../common/security/throttle-settings';
import { LoginAttemptsService } from './login-attempts.service';
import { KnownClientService } from './known-client.service';
import { SessionLivenessService } from './session-liveness.service';
import { UserModule } from '../modules/user/user.module';
import { CustomerModule } from '../modules/customer/customer.module';
import { AttributeModule } from '../modules/attribute/attribute.module';
import { RolePermissionsModule } from '../modules/role-permissions/role-permissions.module';
import { LovModule } from '../modules/lov/lov.module';
import { RegistrationRequestModule } from '../modules/registration-request/registration-request.module';
import { UserRoleModule } from '../modules/user-role/user-role.module';
import { EmailTemplateModule } from '../modules/email-template/email-template.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { MfaService } from './mfa.service';
import { PasswordRecoveryService } from './password-recovery.service';
import { SessionRetentionScheduler } from './session-retention.scheduler';
import { RefreshToken } from './entities/refresh-token.entity';
import { UserDevice } from './entities/user-device.entity';
import { UserLoginHistory } from './entities/user-login-history.entity';
import { MfaChallenge } from './entities/mfa-challenge.entity';
import { PasswordRecoveryToken } from './entities/password-recovery-token.entity';
import { PasswordHistory } from './entities/password-history.entity';
import { PasswordHistoryService } from './password-history.service';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { MfaEnforcementGuard } from './guards/mfa-enforcement.guard';
import { JwtStrategy } from './strategies/jwt.strategy';
import { ENV_KEY } from '../common/constants/env.constants';

@Module({
  imports: [
    ConfigModule,
    PassportModule,
    // Async so the limits are read AFTER ConfigModule has loaded the env file (this module is decorated
    // before AppModule's ConfigModule.forRoot runs).
    ThrottlerModule.forRootAsync({ useFactory: () => throttlerModuleOptions() }),
    TypeOrmModule.forFeature([RefreshToken, UserDevice, UserLoginHistory, MfaChallenge, PasswordRecoveryToken, PasswordHistory]),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>(ENV_KEY.JWT_SECRET),
        signOptions: { expiresIn: config.getOrThrow<string>(ENV_KEY.JWT_EXPIRES_IN) },
      }),
    }),
    UserModule,
    CustomerModule,
    AttributeModule,
    RolePermissionsModule,
    LovModule,
    RegistrationRequestModule,
    UserRoleModule,
    EmailTemplateModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    MfaService,
    PasswordRecoveryService,
    SessionRetentionScheduler,
    LoginAttemptsService,
    PasswordHistoryService,
    KnownClientService,
    SessionLivenessService,
    JwtStrategy,
    // The global guard chain, in the order it runs (Nest applies APP_GUARD providers in declaration
    // order, and a guard that returns false stops the chain):
    //   1. rate limit per client IP — before anything touches the database, so a flood is cheap to refuse;
    //   2. authentication (JWT) — every non-@Public route;
    //   3. customer-portal gate (@CustomerAccessible) — a customer session may reach only opted-in routes;
    //   4. mandatory password change — a flagged staff user may reach only the change-password routes;
    //   5. mandatory MFA enrollment (MFA_ENFORCE_FOR_SUPER_ADMIN) — a SUPER_ADMIN without MFA may reach only
    //      the enrollment routes, same shape as 4;
    //   6. @Roles; 7. @Permission / @Authenticated — staff authorization, deny-by-default;
    //   8. @RouteScope (RouteScopeGuard) — the route's administration area (System / Business / Shared / Self) against the caller's own area, or, for the SUPER_ADMIN, the ACTIVE CONTEXT its request
    //      names. Runs LAST and only ADDS a refusal: the permission rule of 6-7 stays mandatory, and a staff route with no @RouteScope is closed.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: CustomerAccessGuard },
    { provide: APP_GUARD, useClass: PasswordChangeGuard },
    { provide: APP_GUARD, useClass: MfaEnforcementGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: PermissionGuard },
    { provide: APP_GUARD, useClass: RouteScopeGuard },
  ],
  exports: [AuthService, MfaService, PasswordRecoveryService],
})
export class AuthModule {}
