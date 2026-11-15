import {
  Body,
  Controller,
  Delete,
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
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ProviderService } from './provider.service';
import { CspAssignmentSettingsService } from './csp-assignment-settings.service';
import {
  CreateProviderDto,
  ProviderQueryDto,
  UpdateProviderDto,
  UpdateProviderStatusDto,
} from './dto/create-provider.dto';
import { ProviderDetailDto, ProviderListDto } from './dto/provider-response.dto';
import { CspAssignmentSettingsView, UpdateCspAssignmentSettingsDto } from './dto/csp-assignment-settings.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Providers')
@Controller({ path: 'providers', version: '1' })
export class ProviderController {
  constructor(
    private readonly providers: ProviderService,
    private readonly cspSettings: CspAssignmentSettingsService,
  ) {}

  @Post()
  @Permission(ACTION_CODES.CREATE_PROVIDER)
  @ApiOperation({ summary: 'Create a provider (CSP and/or BSP)' })
  create(
    @Body() dto: CreateProviderDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.providers.create(dto, user?.sub);
  }

  // Also CREATE_PROVIDER_ASSIGNMENT/EDIT_PROVIDER_ASSIGNMENT: the assignment form's provider
  // picker reads this list as reference data, not to manage the Provider module — same read-only
  // cross-module pattern already used by Community/Property/Development's own GET list routes.
  @Get()
  @Permission(ACTION_CODES.VIEW_PROVIDER, ACTION_CODES.CREATE_PROVIDER_ASSIGNMENT, ACTION_CODES.EDIT_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'List all providers with pagination and filters' })
  @ApiOkResponse({ type: ProviderListDto, isArray: true })
  findAll(@Query() query: ProviderQueryDto) {
    return this.providers.findAll(query);
  }

  // Must come before `:id` — Nest matches routes in declaration order.
  @Get('csp-assignment-settings')
  @Permission(ACTION_CODES.VIEW_PROVIDER, ACTION_CODES.VIEW_PROVIDER_ASSIGNMENT, ACTION_CODES.CREATE_PROVIDER_ASSIGNMENT)
  @ApiOperation({ summary: 'Get the persisted CSP assignment policy (SINGLE / MULTIPLE)' })
  @ApiOkResponse({ type: CspAssignmentSettingsView })
  getCspAssignmentSettings() {
    return this.cspSettings.getSettings();
  }

  @Patch('csp-assignment-settings')
  @Permission(ACTION_CODES.MANAGE_CSP_ASSIGNMENT_POLICY)
  @ApiOperation({ summary: 'Change the CSP assignment policy (SINGLE / MULTIPLE) — runtime, no deployment required' })
  @ApiOkResponse({ type: CspAssignmentSettingsView })
  updateCspAssignmentSettings(
    @Body() dto: UpdateCspAssignmentSettingsDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.cspSettings.updateSettings(dto, user?.sub);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_PROVIDER)
  @ApiOperation({ summary: 'Get provider detail' })
  @ApiOkResponse({ type: ProviderDetailDto })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.providers.findOne(id);
  }

  @Patch(':id')
  @Permission(ACTION_CODES.EDIT_PROVIDER)
  @ApiOperation({ summary: 'Update provider' })
  @ApiParam({ name: 'id', type: Number })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProviderDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.providers.update(id, dto, user?.sub);
  }

  @Patch(':id/status')
  @Permission(ACTION_CODES.PROVIDER_STATUS)
  @ApiOperation({ summary: 'Update provider status' })
  @ApiParam({ name: 'id', type: Number })
  updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateProviderStatusDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.providers.updateStatus(id, dto, user?.sub);
  }

  @Delete(':id')
  @Permission(ACTION_CODES.DELETE_PROVIDER)
  @ApiOperation({ summary: 'Soft-delete a provider (blocked while it still has active assignments)' })
  @ApiParam({ name: 'id', type: Number })
  remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.providers.remove(id, user?.sub);
  }
}
