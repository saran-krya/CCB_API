import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { connectionTestRateLimit } from '../../common/security/throttle-settings';
import { SaveApiDefinitionsDto } from './dto/api-definition.dto';
import {
  CreateIntegrationSourceDto,
  IntegrationSourceResponseDto,
  PreviewSyncRequestsDto,
  TestConnectionDto,
  UpdateIntegrationSourceDto,
  ValidateStoredSyncContractDto,
  ValidateSyncContractDto,
} from './dto/integration-source.dto';
import { DiscoverEntitiesDto } from './discovery/discover-entities.dto';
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
  @Throttle(connectionTestRateLimit())
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      "Tests the connection described in the request (not a saved source) with a real request to the provider's configured test endpoint, and answers what that established (code, status, whether the credentials were verified). SSRF-guarded. The platform administrator, or full access to the integration part.",
  })
  async testConnection(@Body() dto: TestConnectionDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.testConnection(dto, await this.access.of(user), user?.sub);
  }

  @Post('preview-sync-requests')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      "The requests a synchronization would send for the provider and the connector settings described, in words (method, path below the Base URL, the parameters that name what is asked, how the list is paged) — generated from the same request definitions the engine executes, so the list can never describe a request the sync does not send. Pure: no connection is needed and nothing is sent.",
  })
  previewSyncRequests(@Body() dto: PreviewSyncRequestsDto) {
    return this.sources.previewSyncRequests(dto);
  }

  @Post('validate-sync-contract')
  @Throttle(connectionTestRateLimit())
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      'SYNC CONTRACT validation of the connection described in the request (not a saved source) — separate from the connection test: fetches ONE page of each entity through the same profile-driven request a synchronization sends and reports whether the answer has the structure the sync reads. Writes nothing; returns structure only (counts, field names), never values. SSRF-guarded. The platform administrator, or full access to the integration part.',
  })
  async validateSyncContract(@Body() dto: ValidateSyncContractDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.validateSyncContract(dto, await this.access.of(user), user?.sub);
  }

  @Post('discover-entities')
  @Throttle(connectionTestRateLimit())
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      "ENTITY DISCOVERY of the connection described in the request (not a saved source): asks the API which data it offers with ONE GET to the Base URL, read as the list its API style says it publishes (for the Generic REST API: supportedEntities). Offers only what the API lists AND CCB synchronizes; names the rest. Read-only — nothing is stored or applied; the answer is a result for every outcome (found, or why not). SSRF-guarded. The platform administrator, or full access to the integration part.",
  })
  async discoverEntities(@Body() dto: DiscoverEntitiesDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.discoverEntities(dto, await this.access.of(user), user?.sub);
  }

  @Post(':id/validate-sync-contract')
  @Throttle(connectionTestRateLimit())
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({ summary: 'The same sync contract validation for a saved source: its stored connection, provider profile (at the version it is pinned to) and field mapping. Connection access only.' })
  async validateStoredSyncContract(@Param('id', ParseIntPipe) id: number, @Body() dto: ValidateStoredSyncContractDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.validateStoredSyncContract(id, dto, await this.access.of(user), user?.sub);
  }

  @Get('api-definition-metadata')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      'The vocabulary the API definition editor draws itself from — the kinds of paging, the transformations of a field rule, the CCB fields each entity type can be filled with, the limits — and the templates CCB ships to start from, for a provider. No source and no secret: the screen keeps no list of its own.',
  })
  apiDefinitionMetadata(@Query('providerKey') providerKey?: string) {
    return this.sources.apiDefinitionMetadata(providerKey);
  }

  @Get(':id/api-definitions')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      'The API definitions a source saved for itself (how its client\'s REST API is called and read, per entity type) — or, when it saved none, what its provider profile and API style come to, as definitions that are not saved yet (mode derived). Never a credential.',
  })
  async apiDefinitions(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.getApiDefinitions(id, await this.access.of(user));
  }

  @Put(':id/api-definitions')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      'Replaces the API definitions a source saves for itself. Every definition is shaped and validated by the rules a registered provider profile passes; the whole request is refused with the problems in words. An empty list removes them (the source runs on its provider profile and API style again). The connection access only.',
  })
  async saveApiDefinitions(@Param('id', ParseIntPipe) id: number, @Body() dto: SaveApiDefinitionsDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.saveApiDefinitions(id, dto, user?.sub, await this.access.of(user));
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
