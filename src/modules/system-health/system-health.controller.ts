import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { Permission } from '../../common/decorators/permission.decorator';
import { SystemHealthResponse } from './dto/system-health-response.dto';
import { SystemHealthService } from './system-health.service';

/**
 * Live health of the API, the database and Redis — a PLATFORM permission (PLATFORM_OPERATIONS_VIEW, docs/PLATFORM_RBAC.md; the same gate as `GET /settings/system/info`): infrastructure state is the
 * platform's alone, held by a platform role only. Customer sessions are refused by default (no @CustomerAccessible). Never returns connection strings, credentials or
 * environment variables.
 */
@ApiBearerAuth()
@ApiTags('System Health')
@Permission(ACTION_CODES.PLATFORM_OPERATIONS_VIEW)
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({ path: 'system-health', version: '1' })
export class SystemHealthController {
  constructor(private readonly health: SystemHealthService) {}

  @Get()
  @ApiOperation({ summary: 'Run the API, database and Redis health checks now (SUPER_ADMIN only)' })
  getHealth(): Promise<SystemHealthResponse> {
    return this.health.check();
  }
}
