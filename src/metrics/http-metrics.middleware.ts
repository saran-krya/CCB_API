import { Injectable } from '@nestjs/common';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { MetricsService } from './metrics.service';

/**
 * Records one Prometheus observation (`ccb_http_requests_total`, `ccb_http_request_duration_seconds`) per
 * finished HTTP response — plain Express middleware, mounted once in main.ts, the EARLIEST middleware in the
 * chain so its duration covers as much of the request's real processing time as possible.
 *
 * Deliberately a separate, independent piece rather than built into `RequestContextService`'s own middleware
 * (a parallel Phase 6 task owns that file) or `AccessDeniedAuditService`'s (a narrower, security-specific
 * concern) — but it is the SAME shape as both: start on entry, read the FINAL response state on `res.on('finish')`,
 * because that is the only point at which the status code (and, for an unmatched route, nothing new) is settled.
 *
 * Route label: the matched route PATTERN (e.g. `/api/v1/users/:id`), never the raw URL — exactly
 * `AccessDeniedAuditService.routeOf()`'s own reasoning (see its doc comment): a raw id/email in the label would
 * give Prometheus one time series per distinct value ever requested, growing without bound for as long as the
 * instance runs. A request that never reached routing (rare — before the body parser, a malformed request) falls
 * back to the raw path, the same accepted trade-off `AccessDeniedAuditService` already makes.
 */
@Injectable()
export class HttpMetricsMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  middleware(): RequestHandler {
    return (req: Request, res: Response, next: NextFunction): void => {
      const start = process.hrtime.bigint();

      res.on('finish', () => {
        const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
        this.metrics.recordHttpRequest(req.method, this.routeOf(req), res.statusCode, durationSeconds);
      });

      next();
    };
  }

  private routeOf(req: Request): string {
    const base = req.baseUrl ?? '';
    const matched = (req as Request & { route?: { path?: string } }).route?.path;
    return matched !== undefined ? `${base}${matched}` : req.path;
  }
}
