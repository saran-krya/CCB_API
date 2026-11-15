import { Controller, Get, Res, VERSION_NEUTRAL } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public } from '../common/decorators/public.decorator';
import { MetricsService } from './metrics.service';

/**
 * `GET /metrics` — Prometheus exposition format, for whatever Prometheus-compatible scraper an operator points
 * at this installation. Public, un-versioned and outside the `/api/v1` prefix (see main.ts), and exempt from
 * the request throttle — the EXACT same treatment `HealthController` already gives `/health/live` and
 * `/health/ready` (see its own doc comment): a monitoring agent has no account to sign in with, and getting
 * throttled mid-incident would hide the very metrics an operator needs during one. Nothing rendered here is a
 * secret — process metrics, request counts/latencies and the same up/down signal `/health/ready` already
 * answers without authentication.
 *
 * Excluded from Swagger (`@ApiExcludeEndpoint`): its response is Prometheus text format, not this API's JSON
 * envelope, and it is not a route an API consumer ever calls — only a metrics scraper.
 */
@Public()
@SkipThrottle()
@Controller({ path: 'metrics', version: VERSION_NEUTRAL })
export class MetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get()
  @ApiExcludeEndpoint()
  async scrape(@Res() res: Response): Promise<void> {
    const body = await this.metrics.render();
    // @Res() (not passthrough), the same reason HealthController uses it: Prometheus exposition text must reach
    // the scraper exactly as rendered, never wrapped in this application's ordinary { success, data } JSON envelope.
    res.status(200).set('Content-Type', this.metrics.contentType).send(body);
  }
}
