import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SecurityPolicySettings } from './entities/security-policy-settings.entity';
import { SecurityPolicyController } from './security-policy.controller';
import { SecurityPolicyService } from './security-policy.service';

/**
 * Not yet registered in app.module.ts (left to the Phase 5 integration pass that consolidates every new
 * module's registration in one place) — see this feature's report for the exact import/line needed. Until it
 * is registered, SecurityPolicyService.onModuleInit() never runs, so security-policy.cache.ts stays at
 * NO_SECURITY_POLICY_OVERRIDES forever and every enforcement point keeps behaving exactly as it did before
 * this feature existed — registering this module is required for the feature to do anything at all, but its
 * ABSENCE can never change existing behaviour.
 */
@Module({
  imports: [TypeOrmModule.forFeature([SecurityPolicySettings]), ConfigModule],
  controllers: [SecurityPolicyController],
  providers: [SecurityPolicyService],
})
export class SecurityPolicyModule {}
