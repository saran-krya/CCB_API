import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { BillingManagementService } from '../billing-management/billing-management.service';
import { BillingReadinessService } from '../billing-readiness/billing-readiness.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { BillRunService } from './bill-run.service';
import {
  BillRunQueryDto,
  MyBillRunRequestQueryDto,
  PastBillingOverviewQueryDto,
  RejectBillRunDto,
  ResubmitBillRunDto,
  ReturnBillRunDto,
  ReviewBillRunDto,
  SubmitBatchBillRunDto,
  SubmitBillRunDto,
} from './dto/bill-run.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Bill Run')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'bill-runs', version: '1' })
export class BillRunController {
  constructor(
    private readonly billRuns: BillRunService,
    private readonly billingReadiness: BillingReadinessService,
    // Bill generation itself stays exclusively in BillingManagementService; this controller only exposes the two routes below under the bill run they concern.
    private readonly billingManagement: BillingManagementService,
    // The live role set decides whether a submitter may also act on other people's runs (BILL_RUN_VIEW) — see assertMayActOn.
    private readonly rolePermissions: RolePermissionsService,
  ) {}

  /** A BILL_RUN_SUBMIT action on run `id`: allowed on a run the caller submitted, or on any run for a caller who can also open the register (BILL_RUN_VIEW). Never a role NAME. */
  private async assertMayActOn(id: number, user?: AuthenticatedUser): Promise<void> {
    const canViewRegister = !!user?.roleIds?.length && (await this.rolePermissions.rolesHaveAction(user.roleIds, ACTION_CODES.BILL_RUN_VIEW, user.sub));
    await this.billRuns.assertActorMayActOn(id, user?.sub, canViewRegister);
  }

  // The pre-bill validation is the preview of what submit() itself re-checks, so whoever may submit a bill run (BILL_RUN_SUBMIT, e.g. Operations, who hold no BILL_RUN_VIEW)
  // may read it too — it is Billing Readiness's own data for one property and nothing of the register.
  @Get('validation/:propertyId')
  @Permission(ACTION_CODES.BILL_RUN_VIEW, ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: "Live pre-bill validation checks for a property, computed from Billing Readiness's own real data" })
  @ApiParam({ name: 'propertyId', type: Number })
  getValidation(@Param('propertyId', ParseIntPipe) propertyId: number) {
    return this.billRuns.getValidationChecks(propertyId);
  }

  // Same gate as the routine validation check above (BILL_RUN_VIEW, or BILL_RUN_SUBMIT for the submitter's own preview) — this is a read-only eligibility
  // REPORT, not a submission capability, so it needs no new permission code of its own. Missed
  // Reading Recovery: given a property and a specific past reading date, resolves which billing-
  // cycle version/period that date belongs to and reports whether it's eligible for billing —
  // exactly the same check submit() re-runs server-side when readingDate is supplied, surfaced here
  // so the caller can preview the result (and show WHY it's blocked) before attempting submission.
  @Get('recovery-eligibility/:propertyId')
  @Permission(ACTION_CODES.BILL_RUN_VIEW, ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: 'Missed Reading Recovery: resolve a past reading date to its billing-cycle version/period and report eligibility for billing — read-only, never creates a bill run' })
  @ApiParam({ name: 'propertyId', type: Number })
  @ApiQuery({ name: 'readingDate', type: String, description: 'A past reading date, e.g. "2026-09-28"' })
  getRecoveryEligibility(@Param('propertyId', ParseIntPipe) propertyId: number, @Query('readingDate') readingDate: string) {
    return this.billingReadiness.checkRecoveredReadingEligibility(propertyId, readingDate);
  }

  // Global Past Billing Overview — same BILL_RUN_VIEW gate as every other read-only check on this
  // controller; this is a report, not a new capability, so it needs no permission code of its own.
  // Estate-wide: every (property, missed historical cycle version) pair, real backend data only.
  @Get('past-billing-overview/summary')
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'Global Past Billing Overview — real, unpaginated summary counts (missing/blocked/pending/approved), scoped by the same filters as the list below' })
  getPastBillingOverviewSummary(@Query() query: PastBillingOverviewQueryDto) {
    return this.billRuns.getPastBillingOverviewSummary(query);
  }

  @Get('past-billing-overview')
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'Global Past Billing Overview — one row per (property, historical cycle version) across the whole estate, paginated and filterable. Never derivable from BillRun rows alone: a missing period has no BillRun to query in the first place.' })
  getPastBillingOverview(@Query() query: PastBillingOverviewQueryDto) {
    return this.billRuns.getPastBillingOverview(query);
  }

  // The caller's OWN requests, for a submitter (BILL_RUN_SUBMIT) who holds no BILL_RUN_VIEW and so cannot open the register: their status, nothing else. The scope is the
  // authenticated user, applied in the query — never a parameter — and the row is the slim MyBillRunRequest (no reviewer, history, snapshot or bills). Declared BEFORE
  // ':id' so 'mine' is never read as an id. Every other read of a bill run stays BILL_RUN_VIEW, and approve / reject / return stay BILL_RUN_APPROVE.
  @Get('mine')
  @Permission(ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: "The caller's own bill run requests and their current status (a submitter's scoped view; the register stays BILL_RUN_VIEW)" })
  findMine(@Query() query: MyBillRunRequestQueryDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.findMine(user?.sub, query);
  }

  // ONE of the caller's own requests for the shared detail view (read-only). Owner-scoped in the query; someone else's run answers the same 404 as a missing one. Declared before
  // ':id' (and 'mine' itself) so neither path segment is ever read as an id. The register's `GET :id` stays BILL_RUN_VIEW.
  @Get('mine/:id')
  @Permission(ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: "One of the caller's own bill run requests (a submitter's scoped detail; the register's detail stays BILL_RUN_VIEW)" })
  @ApiParam({ name: 'id', type: Number })
  findMineOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.findMineOne(id, user?.sub);
  }

  @Get()
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'List bill runs (the Bill Run Requests register), paginated and filterable' })
  findAll(@Query() query: BillRunQueryDto) {
    return this.billRuns.findAll(query);
  }

  @Get('batch/:batchId')
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'Get a batch and every bill run submitted within it' })
  @ApiParam({ name: 'batchId', type: Number })
  getBatch(@Param('batchId', ParseIntPipe) batchId: number) {
    return this.billRuns.getBatchSummary(batchId);
  }

  @Get(':id')
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'Get one bill run by id' })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.billRuns.findOne(id);
  }

  // Read-only — sourced entirely from existing AuditLog rows this service already writes on every
  // submit/approve/reject/return/resubmit action; see BillRunService.getApprovalHistory's own doc
  // comment. Not a live re-check of anything, never fabricated.
  @Get(':id/history')
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'Real, multi-event approval-history timeline for one bill run, sourced from its existing audit log entries' })
  @ApiParam({ name: 'id', type: Number })
  getApprovalHistory(@Param('id', ParseIntPipe) id: number) {
    return this.billRuns.getApprovalHistory(id);
  }

  // Read-only: which billable units of this bill run have no Bill, and (from the audit trail of the latest generation run) why. Same BILL_RUN_VIEW gate as the
  // other reads of a bill run.
  @Get(':id/missing-bills')
  @Permission(ACTION_CODES.BILL_RUN_VIEW)
  @ApiOperation({ summary: 'Billable units of an approved bill run that have no Bill yet, with the reason the latest generation run recorded for each — read-only' })
  @ApiParam({ name: 'id', type: Number })
  getMissingBills(@Param('id', ParseIntPipe) id: number) {
    return this.billingManagement.getMissingBillsSummary(id);
  }

  // "Generate missing bills": a retry of the generation that follows approval, for the units that still have no Bill. BILL_RUN_SUBMIT (the code of whoever raises a bill run
  // and answers for it) — not BILL_RUN_APPROVE: approval is the second-pair-of-eyes step, this only re-attempts what that approval already authorised. Idempotent and
  // safe to repeat: it never duplicates a Bill and never recalculates an issued or cancelled one (see BillingManagementService.generateMissingBills).
  @Post(':id/generate-missing-bills')
  @Permission(ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({
    summary:
      'Generate the Bills that are still missing for an approved bill run — only units with no Bill are attempted, never a duplicate and never a recalculation; ' +
      'every attempt (with each failed unit and its reason) is recorded in the audit trail',
  })
  @ApiParam({ name: 'id', type: Number })
  async generateMissingBills(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    await this.assertMayActOn(id, user);
    return this.billingManagement.generateMissingBills(id, user?.sub);
  }

  @Post()
  @Permission(ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: 'Submit a bill run for one property — blocked unless the property is Ready and has no active bill run for this cycle' })
  submit(@Body() dto: SubmitBillRunDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.submit(dto, user?.sub);
  }

  @Post('batch')
  @Permission(ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: 'Submit bill runs for multiple properties together as one batch — each property is independently re-validated' })
  submitBatch(@Body() dto: SubmitBatchBillRunDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.submitBatch(dto, user?.sub);
  }

  @Patch(':id/resubmit')
  @Permission(ACTION_CODES.BILL_RUN_SUBMIT)
  @ApiOperation({ summary: 'Correct and resubmit a returned or rejected bill run as a new, re-validated submission' })
  @ApiParam({ name: 'id', type: Number })
  async resubmit(@Param('id', ParseIntPipe) id: number, @Body() dto: ResubmitBillRunDto, @CurrentUser() user?: AuthenticatedUser) {
    await this.assertMayActOn(id, user);
    return this.billRuns.resubmit(id, dto, user?.sub);
  }

  @Patch(':id/approve')
  @Permission(ACTION_CODES.BILL_RUN_APPROVE)
  @ApiOperation({ summary: 'Approve a pending bill run (requires BILL_RUN_APPROVE)' })
  @ApiParam({ name: 'id', type: Number })
  approve(@Param('id', ParseIntPipe) id: number, @Body() dto: ReviewBillRunDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.approve(id, dto, user?.sub);
  }

  @Patch(':id/reject')
  @Permission(ACTION_CODES.BILL_RUN_APPROVE)
  @ApiOperation({ summary: 'Reject a pending bill run (requires BILL_RUN_APPROVE)' })
  @ApiParam({ name: 'id', type: Number })
  reject(@Param('id', ParseIntPipe) id: number, @Body() dto: RejectBillRunDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.reject(id, dto, user?.sub);
  }

  @Patch(':id/return')
  @Permission(ACTION_CODES.BILL_RUN_APPROVE)
  @ApiOperation({ summary: 'Return a pending bill run to its submitter for correction (requires BILL_RUN_APPROVE)' })
  @ApiParam({ name: 'id', type: Number })
  returnForCorrection(@Param('id', ParseIntPipe) id: number, @Body() dto: ReturnBillRunDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.billRuns.returnForCorrection(id, dto, user?.sub);
  }
}
