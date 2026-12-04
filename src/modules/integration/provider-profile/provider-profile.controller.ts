import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { Permission } from '../../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../../common/decorators/route-scope.decorator';
import { toDescriptor } from './provider-profile.descriptor';
import { ProviderProfileRegistry } from './provider-profile.registry';
import { ProviderProfileDescriptor } from './provider-profile.types';

/**
 * The provider catalog of the integration module — the ONE source of what providers exist, what each can do and whether it can run (docs/PROVIDER_PROFILES.md). The web draws the Integration catalog and
 * the configuration wizard from this response alone; it keeps no provider definitions of its own, so what it shows cannot drift from what the server enforces. Generic REST API is ONE connector: the
 * profiles that are its system categories (PMS, EPMS, ERP, CRM, Other) name it in `categoryOf`, and its own descriptor lists them all in `categories`, so the web draws one entry and the category is chosen inside it.
 *
 * Read by anyone who can see the integration sources or complete a connection: the business side (INTEGRATION_SOURCE_VIEW / _MANAGE) and the platform administrator (PLATFORM_INTEGRATION_MANAGE).
 * A profile holds no secret: paths, parameter names and selectors of an API contract, never a credential.
 */
@ApiBearerAuth()
@ApiTags('Integration Provider Profiles')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'integration/provider-profiles', version: '1' })
export class IntegrationProviderProfileController {
  constructor(private readonly profiles: ProviderProfileRegistry) {}

  @Get()
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE)
  @ApiOperation({
    summary:
      'The provider profiles the Integration catalog is drawn from (newest version of each). Generic REST API is ONE connector: its descriptor lists its system categories (PMS, EPMS, ERP, CRM, Other) in categories, each with the profile a source of it is bound to, and the profiles of those categories name it in categoryOf. Each descriptor carries: identity, system category, status (implemented or planned), whether it can be configured and synchronized, the authentication, entities, paging and defaults it has, and the request and answer of its API contract written for a person.',
  })
  list(): ProviderProfileDescriptor[] {
    // Each descriptor is given the categories of ITS OWN profile (a bare `.map(toDescriptor)` would hand it the array index instead).
    return this.profiles.listed().map((profile) => toDescriptor(profile, this.profiles.categoriesOf(profile.key)));
  }
}
