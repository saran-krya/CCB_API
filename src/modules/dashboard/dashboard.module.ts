import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { Bill } from '../billing-management/entities/bill.entity';
import { Community } from '../community/entities/community.entity';
import { PModule } from '../pmodules/entities/pmodule.entity';
import { Property } from '../property/entities/property.entity';
import { SystemHealthModule } from '../system-health/system-health.module';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { UserRole } from '../user-role/entities/user-role.entity';
import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { PlatformDashboardService } from './platform-dashboard.service';

// The first group of entities feeds DashboardService (the business figures: the estate's counts and the month's bills); the second feeds PlatformDashboardService (SUPER_ADMIN only) with read-only
// counts of the PLATFORM: the platform administrators (User, UserRole), the live staff sessions (RefreshToken) and the module catalog (PModule). The business's own
// roles and policies are not counted for the platform administrator, so Role and Policy are not registered here. AuditLogQueryService comes from the @Global
// AuditModule; SystemHealthModule exports the health probes the dashboard summarises.
@Module({
  imports: [
    TypeOrmModule.forFeature([Community, Property, Unit, Bill, User, UserRole, RefreshToken, PModule]),
    SystemHealthModule,
  ],
  controllers: [DashboardController],
  providers: [DashboardService, PlatformDashboardService],
})
export class DashboardModule {}
