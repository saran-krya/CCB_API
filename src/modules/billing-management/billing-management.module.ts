import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuditModule } from '../../audit/audit.module';
import { TariffModule } from '../tariff/tariff.module';
import { CustomerModule } from '../customer/customer.module';
import { Bill } from './entities/bill.entity';
import { BillLineItem } from './entities/bill-line-item.entity';
import { BillRun } from '../bill-run/entities/bill-run.entity';
import { Unit } from '../unit/entities/unit.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { TariffTier } from '../tariff/entities/tariff-tier.entity';
import { BillAdjustment } from './entities/bill-adjustment.entity';
import { User } from '../user/entities/user.entity';
import { BillAdjustmentController } from './bill-adjustment.controller';
import { BillAdjustmentService } from './bill-adjustment.service';
import { BillingManagementController } from './billing-management.controller';
import { BillingManagementService } from './billing-management.service';
// A plain service of the readiness folder (no module dependency on BillingReadinessModule): the one set of rules for what a single reading opens from.
import { OpeningReadingService } from '../billing-readiness/opening-reading.service';

// Deliberately does NOT import BillRunModule — the dependency runs the other direction (BillRun
// module will import THIS module to call generateBillsForBillRun() from within its own approve()
// method), avoiding a circular import. This module only needs the BillRun ENTITY (read/lock access
// via TypeOrmModule.forFeature), never BillRunService itself.
@Module({
  imports: [
    // MeterAssignment: read-only, so calculateConsumption can tell a unit whose meter was replaced inside the period from every other unit.
    TypeOrmModule.forFeature([Bill, BillLineItem, BillAdjustment, BillRun, Unit, MeterReading, MeterAssignment, TariffTier, User]),
    TariffModule,
    CustomerModule,
    AuditModule,
  ],
  controllers: [BillingManagementController, BillAdjustmentController],
  providers: [BillingManagementService, BillAdjustmentService, OpeningReadingService],
  exports: [BillingManagementService, BillAdjustmentService],
})
export class BillingManagementModule {}
