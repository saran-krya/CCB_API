import { Body, Controller, Delete, Get, Param, ParseIntPipe, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { ADMINISTRATOR_ROLES } from '../../common/security/administrator-roles';
import { CreateIntegrationSourceDto, TestConnectionDto, UpdateIntegrationSourceDto } from './dto/integration-source.dto';
import { IntegrationSourceService } from './integration-source.service';

/**
 * Registered external data sources (EPMS/PMS/ERP/CRM/...) for Community/Development/Phase/Property/Unit master
 * data. Every route is for the super administrator of this installation only (`@Roles(SUPER_ADMIN)`, the same
 * rule as Email Templates and the audit log): a source can hold a third-party credential, so it is not a
 * delegable permission. A delegated administrator never reaches any of it.
 */
@ApiBearerAuth()
@ApiTags('Integration Sources')
@Roles(...ADMINISTRATOR_ROLES)
@Controller({ path: 'integration-sources', version: '1' })
export class IntegrationSourceController {
  constructor(private readonly sources: IntegrationSourceService) {}

  @Get()
  @ApiOperation({ summary: 'List every registered data source.' })
  findAll() {
    return this.sources.findAll();
  }

  @Post('test-connection')
  @ApiOperation({ summary: 'Real reachability check against the given connection details (not a saved source). SSRF-guarded.' })
  testConnection(@Body() dto: TestConnectionDto) {
    return this.sources.testConnection(dto);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get one data source (never includes its secret).' })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.sources.findOne(id);
  }

  @Post()
  @ApiOperation({ summary: 'Register a new data source.' })
  create(@Body() dto: CreateIntegrationSourceDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.create(dto, user?.sub);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Update a data source. The built-in Manual source can never be disabled.' })
  update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateIntegrationSourceDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.update(id, dto, user?.sub);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Remove a data source. The built-in Manual source can never be deleted.' })
  remove(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.remove(id, user?.sub);
  }

  @Post(':id/webhook-secret')
  @ApiOperation({ summary: 'Issue a brand-new webhook secret for this source, returned in plain text exactly once.' })
  regenerateWebhookSecret(@Param('id', ParseIntPipe) id: number, @CurrentUser() user?: AuthenticatedUser) {
    return this.sources.regenerateWebhookSecret(id, user?.sub);
  }
}
