import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { CreateIntegrationSourceDto, IntegrationSourceResponseDto, TestConnectionDto, UpdateIntegrationSourceDto } from './dto/integration-source.dto';
import { IntegrationAccessService } from './integration-access.service';
import { IntegrationAccess } from './integration-source-access';
import { IntegrationSourceService } from './integration-source.service';
import { SyncQueryService } from './sync/sync-query.service';

/**
 * Registered external data sources (EPMS / PMS / ERP / CRM) for Community / Property / Unit master data, split by responsibility (docs/INTEGRATION_RESPONSIBILITIES.md). There is no
 * class-level rule: EVERY route names the permission it needs, so access follows the permission and nothing else.
 *   - INTEGRATION_SOURCE_VIEW / _MANAGE (and _SYNC, on the sync routes) — the BUSINESS side (BUSINESS_ADMIN and the roles it creates): register a source and own how it is used — entities,
 *     field mapping, ownership rules, direction, schedule, enabling, deleting. INTEGRATION_SOURCE_MANAGE is full access to the integration part, so it ALSO reaches the connection routes
 *     (connection test, webhook secret) and enters the connection of its sources — the Connection step is not hidden from it.
 *   - PLATFORM_INTEGRATION_MANAGE — the PLATFORM side (SUPER_ADMIN, or a platform role that holds it): the CONNECTION — base URL and credentials, the webhook secret, connection tests, connection
 *     health. A platform caller reads the registered list (name, type, state, whether a connection is entered) and completes the connection of a source the business registered; it registers
 *     nothing and changes no business setting (except switching a source off). Only the test source is the platform's alone.
 * Which field belongs to whom is decided by IntegrationSourceService from the caller's `access`, worked out here once per request from the live permission set. Nothing here ever returns
 * a credential: `authConfig` is write-only, and a caller without the connection permission is not even told whether credentials exist (only whether a connection has been entered).
 */
@ApiBearerAuth()
@ApiTags('Integration Sources')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'integration-sources', version: '1' })
export class IntegrationSourceController {
  constructor(
    private readonly sources: IntegrationSourceService,
    private readonly query: SyncQueryService,
    private readonly access: IntegrationAccessService,
  ) {}

  /** The platform administrator's view carries each source's connection health (read from its latest run): a connection error names hosts, ports and accounts, so nobody else is given it. */
  private async withHealth(views: IntegrationSourceResponseDto[], access: IntegrationAccess): Promise<IntegrationSourceResponseDto[]> {
    if (!access.connection) return views;
    return Promise.all(
      views.map(async (view) => ({ ...view, connection: { ...view.connection, health: await this.query.connectionHealth(view.id) } })),
    );
  }

  @Get()
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({ summary: 'List every registered data source (the business sees its settings; the platform administrator the registered list and each connection\'s health).' })
  async findAll(@CurrentUser() user?: AuthenticatedUser) {
    const access = await this.access.of(user);
    return this.withHealth(await this.sources.findAll(access), access);
  }

  @Post('test-connection')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({ summary: 'Real reachability check against the given connection details (not a saved source). SSRF-guarded. The platform administrator, or full access to the integration part.' })
  async testConnection(@Body() dto: TestConnectionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.testConnection(dto, await this.access.of(user));
  }

  @Get(':id')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({ summary: 'Get one data source (never includes its secret).' })
  async findOne(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    const access = await this.access.of(user);
    const [view] = await this.withHealth([await this.sources.findOne(id, access)], access);
    return view;
  }

  @Post()
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Register a new data source (business). The connection can be entered with it (full access to the integration part) or completed later by the platform administrator.' })
  @RouteScope(ROUTE_SCOPE.BUSINESS)
  async create(@Body() dto: CreateIntegrationSourceDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.create(dto, user?.sub, await this.access.of(user));
  }

  @Patch(':id')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({ summary: 'Update a data source: the business settings (business) and the connection (full access to the integration part, or the platform administrator). The built-in Manual source can never be disabled.' })
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateIntegrationSourceDto, @CurrentUser() user?: AuthenticatedUser) {
    const access = await this.access.of(user);
    const [view] = await this.withHealth([await this.sources.update(id, dto, user?.sub, access)], access);
    return view;
  }

  @Delete(':id')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Remove a data source (business). The built-in Manual source can never be deleted.' })
  @RouteScope(ROUTE_SCOPE.BUSINESS)
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.remove(id, user?.sub);
  }

  @Post(':id/webhook-secret')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({ summary: 'Issue a brand-new webhook secret for this source, returned in plain text exactly once. The platform administrator, or full access to the integration part.' })
  async regenerateWebhookSecret(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.regenerateWebhookSecret(id, user?.sub, await this.access.of(user));
  }
}
