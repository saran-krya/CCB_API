import { ROUTE_SCOPE, RouteScope } from '../common/decorators/route-scope.decorator';
import { Controller, Get, Param, ParseIntPipe, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { Permission } from '../common/decorators/permission.decorator';
import { AuditLogQueryService } from './audit-log-query.service';
import { AUDIT_SCOPE } from './audit-scope';
import { AuditLogQueryDto } from './dto/audit-log-query.dto';
import { AuditLogDetail, AuditLogListResponse } from './dto/audit-log-response.dto';

/**
 * Business Activity Audit — the BUSINESS audit trail: what the customer organisation's people did to customers, communities, properties, units, meters and readings, tariffs,
 * billing, agreements, registrations, their own users, roles and policies, business e-mail and reading sources, and when (audit-scope.ts says which module's rows belong here).
 * It is the BUSINESS side's — a delegable permission (BUSINESS_AUDIT_VIEW), held by the BUSINESS_ADMIN and the SUPER_ADMIN (cross-scope) and never by a SYSTEM_ADMIN — and it holds NO platform row: no
 * security event, no first-launch setup, no security policy, SMTP or branding change, no platform administrator's account. The platform's own trail stays `audit-logs` (platform administrators), and
 * holds no business row.
 *
 * Read-only by design (there is no route that creates, edits or deletes an entry) and without an export: the CSV export — which carries client addresses — is the platform trail's.
 * Customer sessions are refused by default (no @CustomerAccessible).
 */
@ApiBearerAuth()
@ApiTags('Business Activity Audit')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'business-audit-logs', version: '1' })
export class BusinessAuditLogController {
  constructor(private readonly auditLogs: AuditLogQueryService) {}

  @Get()
  @Permission(ACTION_CODES.BUSINESS_AUDIT_VIEW)
  @ApiOperation({
    summary: 'List business-activity audit entries, newest first, with filters (module, action, user, record, date range, search) and pagination (never a platform row)',
  })
  findAll(@Query() query: AuditLogQueryDto): Promise<AuditLogListResponse> {
    return this.auditLogs.list(query, AUDIT_SCOPE.BUSINESS);
  }

  @Get(':id')
  @Permission(ACTION_CODES.BUSINESS_AUDIT_VIEW)
  @ApiOperation({ summary: 'One business-activity audit entry with its old and new values (secret-looking values masked); a platform entry is a 404' })
  findOne(@Param('id', ParseIntPipe) id: number): Promise<AuditLogDetail> {
    return this.auditLogs.findOne(id, AUDIT_SCOPE.BUSINESS);
  }
}
