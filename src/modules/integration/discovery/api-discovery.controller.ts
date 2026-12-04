import { Body, Controller, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Permission } from '../../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../../common/decorators/route-scope.decorator';
import { connectionTestRateLimit } from '../../../common/security/throttle-settings';
import { IntegrationAccessService } from '../integration-access.service';
import { ApiDiscoveryService } from './api-discovery.service';
import { DiscoverApiDto } from './discover-api.dto';

/** API discovery — what a provider's published OpenAPI / Swagger document states about the endpoints it offers. Read-only; the same permission as the connection test it sits beside. */
@ApiBearerAuth()
@ApiTags('Integration Sources')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'integration-sources', version: '1' })
export class ApiDiscoveryController {
  constructor(
    private readonly discovery: ApiDiscoveryService,
    private readonly access: IntegrationAccessService,
  ) {}

  @Post('discover-api')
  @Throttle(connectionTestRateLimit())
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      "Asks the provider described in the request (not a saved source) for its OpenAPI 3 / Swagger 2 document and reports what the DOCUMENT states: the collection endpoints, where the list is in each answer, the field names and types, the fields that look like an id or a reference, and the paging and change-filter parameters it declares — plus a DRAFT of the integration metadata that a person confirms. Nothing undocumented is guessed; nothing is stored or applied. GET only, SSRF-guarded. The platform administrator, or full access to the integration part.",
  })
  async discover(@Body() dto: DiscoverApiDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.discovery.discover(dto, await this.access.of(user));
  }
}
