import { Controller, Get, Param, ParseIntPipe, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ROLES } from '../common/constants/global';
import { Roles } from '../common/decorators/roles.decorator';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../auth/interfaces/authenticated-user.interface';
import { SECURITY_EVENT } from './audit.constants';
import { SecurityEventService } from './security-event.service';
import { toCsv } from './audit-log.util';
import { AuditLogQueryService, MAX_AUDIT_EXPORT_ROWS } from './audit-log-query.service';
import { AuditLogQueryDto } from './dto/audit-log-query.dto';
import { AuditLogDetail, AuditLogExportRow, AuditLogListResponse } from './dto/audit-log-response.dto';

/**
 * The platform audit trail (SUPER_ADMIN only — `@Roles(SUPER_ADMIN)` rather than a delegable permission code, the same gate as
 * the System Settings routes: the trail spans every module and every user, so only the platform administrator reads it).
 * Read-only by design: there is no route that creates, edits or deletes an entry. Customer sessions are refused by default
 * (no @CustomerAccessible).
 */
@ApiBearerAuth()
@ApiTags('Audit Logs')
@Roles(ROLES.SUPER_ADMIN)
@Controller({ path: 'audit-logs', version: '1' })
export class AuditLogController {
  constructor(
    private readonly auditLogs: AuditLogQueryService,
    private readonly securityEvents: SecurityEventService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'List audit-trail entries, newest first, with filters (module, action, user, record, date range, search) and pagination (SUPER_ADMIN only)',
  })
  findAll(@Query() query: AuditLogQueryDto): Promise<AuditLogListResponse> {
    return this.auditLogs.list(query);
  }

  // Registered BEFORE ':id' — Nest/Express match routes in declaration order, and 'export' would otherwise be
  // swallowed by the ':id' route (and fail ParseIntPipe) if it came after it. Same ordering already used by
  // MeterController's own '<resource>/export' routes (meter.controller.ts).
  @Get('export')
  @ApiProduces('text/csv')
  @ApiOperation({
    summary:
      `Export matching audit-trail entries as CSV — same filters as GET /audit-logs, capped at ${MAX_AUDIT_EXPORT_ROWS} rows ` +
      '(narrow the filters if truncated; see the X-Audit-Export-Truncated response header) (SUPER_ADMIN only)',
  })
  async exportCsv(@Query() query: AuditLogQueryDto, @CurrentUser() user: AuthenticatedUser | undefined, @Res() res: Response): Promise<void> {
    const { rows, truncated } = await this.auditLogs.exportRows(query);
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
  @ApiOperation({ summary: 'One audit-trail entry with its old and new values (secret-looking values masked) (SUPER_ADMIN only)' })
  findOne(@Param('id', ParseIntPipe) id: number): Promise<AuditLogDetail> {
    return this.auditLogs.findOne(id);
  }
}
