import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Get, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { Actor, SYSTEM_ACTOR } from '../../common/security/actor';
import { CoolingServiceService } from './cooling-service.service';
import {
  CoolingServiceAgreementActionDto,
  CreateCoolingServiceAgreementDto,
  FindCoolingServiceAgreementQueryDto,
} from './dto/cooling-service-agreement.dto';

/**
 * Phase 3 — an ordinary, delegable business action (like suspending a Community), not a credential-holding
 * platform surface, so this uses `@Permission`, not `@Roles(...ADMINISTRATOR_ROLES)` (that is reserved for
 * surfaces like Integration Sources that hold third-party credentials — see IntegrationSourceController's
 * own doc comment).
 */
@ApiBearerAuth()
@ApiTags('Cooling Service Agreements')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'cooling-service-agreements', version: '1' })
export class CoolingServiceController {
  constructor(private readonly coolingService: CoolingServiceService) {}

  @Post()
  @Permission(ACTION_CODES.MANAGE_COOLING_SERVICE)
  @ApiOperation({ summary: 'Create a cooling service agreement for a unit (starts PENDING_ACTIVATION)' })
  create(@Body() dto: CreateCoolingServiceAgreementDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.coolingService.createAgreement(dto.unitId, this.actorFor(user), dto.comments);
  }

  // Declared BEFORE the `:id` routes below -- NestJS matches routes in declaration order for the same
  // method/prefix, so `mismatches` would otherwise be swallowed by `:id`'s pattern.
  @Get('mismatches')
  @Permission(ACTION_CODES.VIEW_COOLING_SERVICE)
  @ApiOperation({ summary: 'List units whose cooling service is still ACTIVE despite an external master-status change' })
  getMismatches() {
    return this.coolingService.getMismatchReport();
  }

  @Get()
  @Permission(ACTION_CODES.VIEW_COOLING_SERVICE)
  @ApiOperation({ summary: "Get a unit's current (non-terminated) cooling service agreement, if any" })
  findCurrentForUnit(@Query() query: FindCoolingServiceAgreementQueryDto) {
    return this.coolingService.findCurrentForUnit(query.unitId);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_COOLING_SERVICE)
  @ApiOperation({ summary: 'Get one cooling service agreement by id' })
  findById(@Param('id', ParseIntPipe) id: number) {
    return this.coolingService.findById(id);
  }

  @Get(':id/history')
  @Permission(ACTION_CODES.VIEW_COOLING_SERVICE)
  @ApiOperation({ summary: "An agreement's full, append-only transition history" })
  findHistory(@Param('id', ParseIntPipe) id: number) {
    return this.coolingService.findHistory(id);
  }

  @Patch(':id/activate')
  @Permission(ACTION_CODES.MANAGE_COOLING_SERVICE)
  @ApiOperation({ summary: 'PENDING_ACTIVATION -> ACTIVE' })
  activate(@Param('id', ParseIntPipe) id: number, @Body() dto: CoolingServiceAgreementActionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.coolingService.activate(id, this.actorFor(user), dto.comments);
  }

  @Patch(':id/suspend')
  @Permission(ACTION_CODES.MANAGE_COOLING_SERVICE)
  @ApiOperation({ summary: 'ACTIVE -> SUSPENDED' })
  suspend(@Param('id', ParseIntPipe) id: number, @Body() dto: CoolingServiceAgreementActionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.coolingService.suspend(id, this.actorFor(user), dto.comments);
  }

  @Patch(':id/resume')
  @Permission(ACTION_CODES.MANAGE_COOLING_SERVICE)
  @ApiOperation({ summary: 'SUSPENDED -> ACTIVE' })
  resume(@Param('id', ParseIntPipe) id: number, @Body() dto: CoolingServiceAgreementActionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.coolingService.resume(id, this.actorFor(user), dto.comments);
  }

  @Patch(':id/terminate')
  @Permission(ACTION_CODES.MANAGE_COOLING_SERVICE)
  @ApiOperation({ summary: '{PENDING_ACTIVATION|ACTIVE|SUSPENDED} -> TERMINATED (dead end)' })
  terminate(@Param('id', ParseIntPipe) id: number, @Body() dto: CoolingServiceAgreementActionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.coolingService.terminate(id, this.actorFor(user), dto.comments);
  }

  private actorFor(user?: AuthenticatedUser): Actor {
    return user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR;
  }
}
