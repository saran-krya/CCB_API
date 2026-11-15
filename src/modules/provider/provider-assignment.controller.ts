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
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ProviderAssignmentService } from './provider-assignment.service';
import {
  CreateProviderAssignmentDto,
  ProviderAssignmentQueryDto,
  UpdateProviderAssignmentDto,
  UpdateProviderAssignmentStatusDto,
} from './dto/create-provider-assignment.dto';
import { ProviderAssignmentDto, ResolvedProviderDto } from './dto/provider-assignment-response.dto';
import { ProviderRole } from './entities/provider-role.entity';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Provider Assignments')
@Controller({ path: 'provider-assignments', version: '1' })
export class ProviderAssignmentController {
  constructor(private readonly assignments: ProviderAssignmentService) {}

  @Post()
  @Permission(ACTION_CODES.CREATE_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'Assign a CSP or BSP to a Community (or an optional Property override)' })
  create(
    @Body() dto: CreateProviderAssignmentDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.assignments.create(dto, user?.sub);
  }

  @Get()
  @Permission(ACTION_CODES.VIEW_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'List provider assignments with pagination and filters' })
  @ApiOkResponse({ type: ProviderAssignmentDto, isArray: true })
  findAll(@Query() query: ProviderAssignmentQueryDto) {
    return this.assignments.findAll(query);
  }

  // Must come before `:id` — Nest matches routes in declaration order.
  @Get('resolve/property/:propertyId')
  @Permission(ACTION_CODES.VIEW_PROVIDER_ASSIGNMENT, ACTION_CODES.BILL_RUN_VIEW, ACTION_CODES.BILLING_READINESS_VIEW)
  @ApiOperation({ summary: 'Resolve the applicable CSP or BSP for a Property (used by billing/reporting)' })
  @ApiOkResponse({ type: ResolvedProviderDto })
  @ApiParam({ name: 'propertyId', type: Number })
  @ApiQuery({ name: 'role', enum: ProviderRole })
  @ApiQuery({ name: 'asOf', required: false, description: 'ISO date; defaults to today' })
  resolveForProperty(
    @Param('propertyId', ParseIntPipe) propertyId: number,
    @Query('role') role: ProviderRole,
    @Query('asOf') asOf?: string,
  ) {
    return this.assignments.resolveForProperty(propertyId, role, asOf);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'Get a single provider assignment' })
  @ApiOkResponse({ type: ProviderAssignmentDto })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.assignments.findOne(id);
  }

  @Patch(':id')
  @Permission(ACTION_CODES.EDIT_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'Update an assignment\'s effective dates / notes' })
  @ApiParam({ name: 'id', type: Number })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProviderAssignmentDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.assignments.update(id, dto, user?.sub);
  }

  @Patch(':id/status')
  @Permission(ACTION_CODES.EDIT_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'Activate/deactivate an assignment (historical assignments are closed, never deleted)' })
  @ApiParam({ name: 'id', type: Number })
  updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProviderAssignmentStatusDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.assignments.updateStatus(id, dto, user?.sub);
  }
}
