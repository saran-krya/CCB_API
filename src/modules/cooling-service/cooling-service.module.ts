import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Unit } from '../unit/entities/unit.entity';
import { CoolingServiceAgreement } from './entities/cooling-service-agreement.entity';
import { CoolingServiceAgreementHistory } from './entities/cooling-service-agreement-history.entity';
import { CoolingServiceController } from './cooling-service.controller';
import { CoolingServiceService } from './cooling-service.service';

/**
 * Phase 3 ("Cooling Service Lifecycle & Billing Eligibility"). Only the `Unit` ENTITY is imported directly
 * via `TypeOrmModule.forFeature` (not `UnitModule`) — a read-only existence check plus the mismatch-report
 * join need nothing from `UnitService`, and this codebase's own established convention for exactly this
 * situation is entity-only reuse (see `BillingReadinessModule`'s own doc comment: "only its ENTITY is
 * needed directly via TypeOrmModule.forFeature, avoiding a needless service dependency").
 */
@Module({
  imports: [TypeOrmModule.forFeature([CoolingServiceAgreement, CoolingServiceAgreementHistory, Unit])],
  controllers: [CoolingServiceController],
  providers: [CoolingServiceService],
  exports: [CoolingServiceService],
})
export class CoolingServiceModule {}
