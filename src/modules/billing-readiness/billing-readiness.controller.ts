import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Controller, Get, Param, ParseIntPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Permission } from '../../common/decorators/permission.decorator';
import { BillingReadinessService } from './billing-readiness.service';
import { UnitReadinessService } from './unit-readiness.service';
import { BillingReadinessQueryDto } from './dto/billing-readiness.dto';
import { UnitReadinessQueryDto } from './dto/unit-readiness.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Billing Readiness')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'billing-readiness', version: '1' })
export class BillingReadinessController {
  constructor(
    private readonly billingReadiness: BillingReadinessService,
    private readonly unitReadiness: UnitReadinessService,
  ) {}

  @Get('properties')
  // BILLING_READINESS_VIEW is the single permission for the whole Billing Readiness sub-module —
  // it governs every tab (Dashboard, Property Billing Readiness, Anomaly Review, Readings List) as
  // pure UI navigation, not separate RBAC boundaries. BILLING_READINESS_PROPERTY_VIEW existed as a
  // second, independently-assignable code but was merged into this one on explicit request — see
  // BILLING_READINESS_VIEW's own seed-data comment.
  @Permission(ACTION_CODES.BILLING_READINESS_VIEW)
  @ApiOperation({ summary: 'Live per-property billing readiness (Ready/On Hold/Not Ready), computed on every request — not cached' })
  getProperties(@Query() query: BillingReadinessQueryDto) {
    return this.billingReadiness.getReadiness(query);
  }

  // Same permission as the properties list it explains: BILLING_READINESS_VIEW covers the whole Billing Readiness sub-module.
  @Get('properties/:propertyId/missing-readings')
  @Permission(ACTION_CODES.BILLING_READINESS_VIEW)
  @ApiOperation({ summary: 'The days of the property\'s current reading period a reading was expected and has not arrived, per unit — read-only; nothing is estimated' })
  getMissingReadings(@Param('propertyId', ParseIntPipe) propertyId: number) {
    return this.unitReadiness.getMissingReadings(propertyId);
  }

  @Get('properties/:propertyId/units')
  @Permission(ACTION_CODES.BILLING_READINESS_VIEW)
  @ApiOperation({ summary: 'Why each unit of a property is (not) ready: the property status broken down by unit, with the reason and the action that fixes it — read-only, computed live' })
  @ApiParam({ name: 'propertyId', type: Number })
  getPropertyUnits(@Param('propertyId', ParseIntPipe) propertyId: number, @Query() query: UnitReadinessQueryDto) {
    return this.unitReadiness.getUnitReadiness(propertyId, query);
  }
}
