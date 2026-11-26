import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { Authenticated } from '../../common/decorators/authenticated.decorator';
import { BusinessOnly } from '../../common/decorators/business-only.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { DashboardService } from './dashboard.service';
import { DashboardConsumptionQueryDto } from './dto/dashboard-query.dto';
import { PlatformDashboardResponse } from './dto/platform-dashboard-response.dto';
import { PlatformDashboardService } from './platform-dashboard.service';

/**
 * Deliberately open to ANY authenticated staff session — no `@Roles`/`@Permission` on this
 * controller or any of its routes, confirmed as intentional (RBAC security-assessment review) rather
 * than an oversight, same category as `AttributeController`'s own open GETs:
 *   - The seeded `DASHBOARD` PModule (`url: '/'`, `displayOrder: 1`) is the application's universal
 *     staff landing page — every role lands here immediately after login — and has zero SubModule/
 *     Screen/Action rows under it anywhere in seed-data.ts, so there is no existing permission code
 *     this could even be gated by without inventing one.
 *   - The frontend's own dashboard page (`app/(protected)/page.tsx`) calls these 4 endpoints with no
 *     `usePermission(...)` check of any kind — confirming the product's own intent is "every staff
 *     role sees this," not a role-scoped view.
 *   - `CustomerAccessGuard` already denies every route here to a customer session (a route with no
 *     `@CustomerAccessible()` is staff-only by default — see that guard's own doc comment), so the
 *     real reachable audience is "any authenticated staff member," never a customer token.
 * If a future requirement needs role-scoped dashboard data, that is a product decision (which roles,
 * which widgets) this comment cannot make — add the real `Action` row(s) first, then `@Permission`.
 *
 * TWO exceptions:
 *   - `GET dashboard/platform`: the platform section (platform-administrator statistics, live sessions, module catalog, recent PLATFORM audit entries,
 *     system health) is `@Permission(PLATFORM_OPERATIONS_VIEW)` — it summarises the platform audit trail and infrastructure, which are the platform's alone
 *     (a platform permission only a platform role can hold, like `GET /system-health`), and holds nothing of the business. A route-level `@Permission` overrides nothing
 *     above: the class-level `@Authenticated()` still admits every other route here to any staff session.
 *   - The four BUSINESS figures (`stats`, `unit-occupancy`, `consumption`, `billing-pipeline`) are `@BusinessOnly()`: they summarise the
 *     business's customers, units, consumption and billing, and a platform-ONLY administrator (SYSTEM_ADMIN) has no access to business data — it
 *     reads its own `dashboard/platform` instead. The SUPER_ADMIN, authorised for both areas, reads both dashboards. Everyone else is admitted exactly as before.
 */
@ApiBearerAuth()
@ApiTags('Dashboard')
@Authenticated()
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'dashboard', version: '1' })
export class DashboardController {
  constructor(
    private readonly dashboard: DashboardService,
    private readonly platformDashboard: PlatformDashboardService,
  ) {}

  @Get('platform')
  @Permission(ACTION_CODES.PLATFORM_OPERATIONS_VIEW)
  @ApiOperation({ summary: 'Platform dashboard (PLATFORM_OPERATIONS_VIEW): platform-administrator statistics, live sessions, module catalog, recent platform audit entries and system health' })
  @RouteScope(ROUTE_SCOPE.SYSTEM)
  getPlatform(): Promise<PlatformDashboardResponse> {
    return this.platformDashboard.getPlatform();
  }

  @Get('stats')
  @BusinessOnly()
  @ApiOperation({ summary: 'Get platform-wide dashboard stat cards (business users and the SUPER_ADMIN — never a platform-only administrator)' })
  getStats() {
    return this.dashboard.getStats();
  }

  @Get('unit-occupancy')
  @BusinessOnly()
  @ApiOperation({ summary: 'Get residential/commercial unit occupancy breakdown (business users only)' })
  getUnitOccupancy() {
    return this.dashboard.getUnitOccupancy();
  }

  @Get('consumption')
  @BusinessOnly()
  @ApiOperation({ summary: 'Get community consumption chart data for a given month (business users only)' })
  getConsumption(@Query() query: DashboardConsumptionQueryDto) {
    return this.dashboard.getConsumption(query.month);
  }

  @Get('billing-pipeline')
  @BusinessOnly()
  @ApiOperation({ summary: 'Get billing cycle revenue pipeline chart data for a given month (business users only)' })
  getBillingPipeline(@Query() query: DashboardConsumptionQueryDto) {
    return this.dashboard.getBillingPipeline(query.month);
  }
}
