import { Body, Controller, Get, HttpCode, Param, ParseIntPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { BillAdjustmentService } from './bill-adjustment.service';
import {
  ApproveBillAdjustmentDto,
  BillAdjustmentQueryDto,
  CancelBillAdjustmentDto,
  CreateBillAdjustmentDto,
  PreviewBillAdjustmentQueryDto,
  RejectBillAdjustmentDto,
} from './dto/bill-adjustment.dto';

/**
 * Post-billing adjustments of ISSUED bills (credit / debit notes): preparing one (and submitting or withdrawing it) is BILL_ADJUSTMENT_CREATE, approving or rejecting one — by somebody
 * else — is BILL_ADJUSTMENT_APPROVE (an approval: never the SUPER_ADMIN's), reading them is BILL_ADJUSTMENT_VIEW. Nothing here ever changes a bill.
 */
@ApiBearerAuth()
@ApiTags('Bill adjustments')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'billing/adjustments', version: '1' })
export class BillAdjustmentController {
  constructor(private readonly adjustments: BillAdjustmentService) {}

  @Get()
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_VIEW)
  @ApiOperation({ summary: 'Paginated bill adjustments — filter by bill, unit, property, status or trigger' })
  list(@Query() query: BillAdjustmentQueryDto) {
    return this.adjustments.list(query);
  }

  @Get('preview')
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_VIEW)
  @ApiOperation({ summary: 'What an adjustment of an issued bill would be right now: recomputed consumption and the difference at the bill\'s own tariff. Writes nothing.' })
  preview(@Query() query: PreviewBillAdjustmentQueryDto) {
    return this.adjustments.preview(query.billId);
  }

  @Get('bill/:billId')
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_VIEW)
  @ApiOperation({ summary: 'Every adjustment of one bill, newest first' })
  @ApiParam({ name: 'billId', type: Number })
  forBill(@Param('billId', ParseIntPipe) billId: number) {
    return this.adjustments.forBill(billId);
  }

  @Get(':id')
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_VIEW)
  @ApiOperation({ summary: 'One bill adjustment' })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.adjustments.findOne(id);
  }

  @Post()
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_CREATE)
  @ApiOperation({ summary: 'Prepare an adjustment of an issued bill (a draft): the figures are computed now and frozen. The bill itself is never changed.' })
  create(@Body() dto: CreateBillAdjustmentDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.adjustments.create(dto, user?.sub);
  }

  @Post(':id/submit')
  @HttpCode(200)
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_CREATE)
  @ApiOperation({ summary: 'Send a draft adjustment for approval' })
  @ApiParam({ name: 'id', type: Number })
  submit(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.adjustments.submit(id, user?.sub);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_APPROVE)
  @ApiOperation({ summary: 'Approve a pending adjustment (never its author). Refused if the readings changed since it was prepared.' })
  @ApiParam({ name: 'id', type: Number })
  approve(@Param('id', ParseIntPipe) id: number, @Body() dto: ApproveBillAdjustmentDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.adjustments.approve(id, dto, user?.sub);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_APPROVE)
  @ApiOperation({ summary: 'Reject a pending adjustment with a reason (never its author)' })
  @ApiParam({ name: 'id', type: Number })
  reject(@Param('id', ParseIntPipe) id: number, @Body() dto: RejectBillAdjustmentDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.adjustments.reject(id, dto, user?.sub);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @Permission(ACTION_CODES.BILL_ADJUSTMENT_CREATE)
  @ApiOperation({ summary: 'Withdraw a draft or pending adjustment (its author)' })
  @ApiParam({ name: 'id', type: Number })
  cancel(@Param('id', ParseIntPipe) id: number, @Body() dto: CancelBillAdjustmentDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.adjustments.cancel(id, dto, user?.sub);
  }
}
