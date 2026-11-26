import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { BillingCycleService } from './billing-cycle.service';
import { BillingCycleSchedulerService } from './billing-cycle-scheduler.service';
import {
  BillingCycleQueryDto,
  CreateBillingCycleDto,
  DeprecateBillingCycleDto,
  NewVersionBillingCycleDto,
  RejectBillingCycleDto,
} from './dto/billing-cycle.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Billing Cycles')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'billing-cycles', version: '1' })
export class BillingCycleController {
  constructor(
    private readonly billingCycles: BillingCycleService,
    private readonly scheduler: BillingCycleSchedulerService,
  ) {}

  @Get('stats')
  @Permission(ACTION_CODES.VIEW_BILLING_CYCLE)
  @ApiOperation({ summary: 'Get billing cycle dashboard stats' })
  getStats() {
    return this.billingCycles.getStats();
  }

  @Get('metaFilters')
  @Permission(ACTION_CODES.VIEW_BILLING_CYCLE)
  @ApiOperation({ summary: 'Get filter metadata for the billing cycle list UI' })
  getFilterMetadata() {
    return this.billingCycles.getFilterMetadata();
  }

  @Get()
  @Permission(ACTION_CODES.VIEW_BILLING_CYCLE)
  @ApiOperation({ summary: 'List billing cycles with pagination and filters' })
  findAll(@Query() query: BillingCycleQueryDto) {
    return this.billingCycles.findAll(query);
  }

  // Also CREATE_REGISTRATION_REQUEST/EDIT_REGISTRATION_REQUEST: Registration creation's
  // per-unit billing cycle display needs this same read-only lookup as reference data, not to
  // manage Billing Cycle as a module. Does NOT grant create/edit/approve.
  @Get('property/:propertyId')
  @Permission(ACTION_CODES.VIEW_BILLING_CYCLE, ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST)
  @ApiOperation({ summary: "Get the property's currently-governing billing cycle" })
  @ApiParam({ name: 'propertyId', type: Number })
  findByProperty(@Param('propertyId', ParseIntPipe) propertyId: number) {
    return this.billingCycles.findByProperty(propertyId);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_BILLING_CYCLE)
  @ApiOperation({ summary: 'Get billing cycle by ID' })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.billingCycles.findOne(id);
  }

  @Post()
  @Permission(ACTION_CODES.CREATE_BILLING_CYCLE)
  @ApiOperation({ summary: 'Create the first billing cycle for a property' })
  create(
    @Body() dto: CreateBillingCycleDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.billingCycles.create(dto, user?.sub);
  }

  // Direct Edit (PATCH :id) was intentionally removed — decided NOT to support editing an existing
  // billing cycle version directly. Configuration changes now only happen through the New Version /
  // Clone workflow (create -> modify -> submit -> approval -> effective-date activation),
  // matching the same maker-checker discipline every other approval flow in this app already uses.
  // See billing-cycle.service.ts's own removal note for where update()/UpdateBillingCycleDto used
  // to live.

  @Post(':id/new-version')
  @Permission(ACTION_CODES.BILLING_CYCLE_NEW_VERSION)
  @ApiOperation({ summary: "Clone a property's billing cycle into a new pending version with a changed reading window" })
  @ApiParam({ name: 'id', type: Number })
  newVersion(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: NewVersionBillingCycleDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.billingCycles.newVersion(id, dto, user?.sub);
  }

  @Patch(':id/approve')
  @Permission(ACTION_CODES.BILLING_CYCLE_APPROVE)
  @ApiOperation({ summary: 'Approve a pending billing cycle version (requires BILLING_CYCLE_APPROVE)' })
  @ApiParam({ name: 'id', type: Number })
  approve(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.billingCycles.approve(id, user?.sub);
  }

  @Patch(':id/reject')
  @Permission(ACTION_CODES.BILLING_CYCLE_REJECT)
  @ApiOperation({ summary: 'Reject a pending billing cycle version (requires BILLING_CYCLE_REJECT)' })
  @ApiParam({ name: 'id', type: Number })
  reject(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RejectBillingCycleDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.billingCycles.reject(id, dto, user?.sub);
  }

  @Patch(':id/resubmit')
  @Permission(ACTION_CODES.BILLING_CYCLE_RESUBMIT)
  @ApiOperation({ summary: 'Resubmit a rejected billing cycle version back into the approval queue' })
  @ApiParam({ name: 'id', type: Number })
  resubmit(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.billingCycles.resubmit(id, user?.sub);
  }

  @Patch(':id/deprecate')
  @Permission(ACTION_CODES.BILLING_CYCLE_DEPRECATE)
  @ApiOperation({ summary: 'Deprecate a billing cycle version (Super Admin only)' })
  @ApiParam({ name: 'id', type: Number })
  deprecate(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DeprecateBillingCycleDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.billingCycles.deprecate(id, dto, user?.sub);
  }

  @Post('run-scheduler')
  @Permission(ACTION_CODES.BILLING_CYCLE_DEPRECATE)
  @ApiOperation({ summary: 'Manually run the auto-activate and auto-deprecate jobs now (requires BILLING_CYCLE_DEPRECATE — a business operation, never the platform administrator\'s; for ops/testing)' })
  async runScheduler() {
    const [activated, deprecated] = await Promise.all([
      this.scheduler.autoActivatePendingVersions(),
      this.scheduler.autoDeprecateScheduledCycles(),
    ]);
    return { activated, deprecated };
  }
}
