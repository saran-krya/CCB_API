import { ROUTE_SCOPE, RouteScope } from '../common/decorators/route-scope.decorator';
import { Controller, Get, Param, ParseIntPipe, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ACTION_CODES } from '../common/constants/action-codes.constants';
import { Permission } from '../common/decorators/permission.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SECURITY_EVENT } from './audit.constants';
import { SecurityEventService } from './security-event.service';
import { toCsv } from './audit-log.util';
import { AuditLogQueryService, MAX_AUDIT_EXPORT_ROWS } from './audit-log-query.service';
import { AUDIT_SCOPE } from './audit-scope';
import { AuditLogQueryDto } from './dto/audit-log-query.dto';
import { AuditLogDetail, AuditLogExportRow, AuditLogListResponse } from './dto/audit-log-response.dto';

/**
 * The PLATFORM audit trail (PLATFORM_AUDIT_VIEW / PLATFORM_AUDIT_EXPORT — platform permissions that only a platform role can hold, docs/PLATFORM_RBAC.md): security events, the first-launch setup, the global security policy, the mail server, branding, the
 * module catalog, integration sources, the permission catalogue and the platform administrators' own accounts (audit-scope.ts). It holds
 * NO business row — a SYSTEM_ADMIN has no access to business data, and the SUPER_ADMIN reads the business's activity in the other trail — and the business's own trail is the separate Business
 * Activity Audit (`business-audit-logs`, BusinessAuditLogController), which holds no platform row. The SUPER_ADMIN (both permissions) reads both; a SYSTEM_ADMIN this one only.
 * Read-only by design: there is no route that creates, edits or deletes an entry. Customer sessions are refused by default
 * (no @CustomerAccessible).
 */
@ApiBearerAuth()
@ApiTags('Audit Logs')
@RouteScope(ROUTE_SCOPE.SYSTEM)
@Controller({ path: 'audit-logs', version: '1' })
export class AuditLogController {
  constructor(
    private readonly auditLogs: AuditLogQueryService,
    private readonly securityEvents: SecurityEventService,
  ) {}

  @Get()
  @Permission(ACTION_CODES.PLATFORM_AUDIT_VIEW)
  @ApiOperation({
    summary: 'List platform audit-trail entries, newest first, with filters (module, action, user, record, date range, search) and pagination (platform administrators only — SYSTEM_ADMIN, SUPER_ADMIN; never a business row)',
  })
  findAll(@Query() query: AuditLogQueryDto): Promise<AuditLogListResponse> {
    return this.auditLogs.list(query, AUDIT_SCOPE.PLATFORM);
  }

  // Registered BEFORE ':id' — Nest/Express match routes in declaration order, and 'export' would otherwise be
  // swallowed by the ':id' route (and fail ParseIntPipe) if it came after it. Same ordering already used by
  // MeterController's own '<resource>/export' routes (meter.controller.ts).
  @Get('export')
  @Permission(ACTION_CODES.PLATFORM_AUDIT_EXPORT)
  @ApiProduces('text/csv')
  @ApiOperation({
    summary:
      `Export matching audit-trail entries as CSV — same filters as GET /audit-logs, capped at ${MAX_AUDIT_EXPORT_ROWS} rows ` +
      '(narrow the filters if truncated; see the X-Audit-Export-Truncated response header) (platform administrators only)',
  })
  async exportCsv(@Query() query: AuditLogQueryDto, @CurrentUser() user: AuthenticatedUser | undefined, @Res() res: Response): Promise<void> {
    const { rows, truncated } = await this.auditLogs.exportRows(query, AUDIT_SCOPE.PLATFORM);
    const csv = toCsv<AuditLogExportRow>(
      [
        { header: 'id', value: (row) => row.id },
        { header: 'created_at', value: (row) => row.createdAt },
        { header: 'module', value: (row) => row.moduleName },
        { header: 'action', value: (row) => row.action },
        { header: 'entity_id', value: (row) => row.entityId },
        { header: 'performed_by_id', value: (row) => row.performedBy?.id },
        { header: 'performed_by_name', value: (row) => row.performedBy?.name },
        { header: 'performed_by_email', value: (row) => row.performedBy?.email },
        { header: 'ip_address', value: (row) => row.ipAddress },
        { header: 'user_agent', value: (row) => row.userAgent },
      ],
      rows,
    );

    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="audit-logs-export-${new Date().toISOString().slice(0, 10)}.csv"`,
      'X-Audit-Export-Truncated': String(truncated),
    });
    res.send(csv);

    // Who exported, when (the event row's own createdAt) and under what filters — never the row count or the
    // exported content itself, so the security trail stays small (AuditLogController's own doc / this route's
    // ApiOperation; SecurityEventService.record() never throws, so a failure here can never affect the
    // already-sent response above).
    void this.securityEvents.record({
      action: SECURITY_EVENT.AUDIT_EXPORTED,
      actorId: user?.sub ?? null,
      details: {
        filters: {
          moduleName: query.moduleName,
          action: query.action,
          performedBy: query.performedBy,
          entityId: query.entityId,
          dateFrom: query.dateFrom,
          dateTo: query.dateTo,
          search: query.search,
        },
      },
    });
  }

  @Get(':id')
  @Permission(ACTION_CODES.PLATFORM_AUDIT_VIEW)
  @ApiOperation({ summary: 'One platform audit-trail entry with its old and new values (secret-looking values masked) (SUPER_ADMIN only; a business entry is a 404)' })
  findOne(@Param('id', ParseIntPipe) id: number): Promise<AuditLogDetail> {
    return this.auditLogs.findOne(id, AUDIT_SCOPE.PLATFORM);
  }
}
