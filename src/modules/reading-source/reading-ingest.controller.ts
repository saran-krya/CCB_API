import { Controller, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { INGEST_ROUTE, plainHeaders, rawBodyOf } from './reading-ingest-body';
import { PushReceipt, ReadingPushService } from './reading-push.service';

const intFromEnv = (name: string, fallback: number): number => {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** Per-IP limit of the webhook (on top of nothing else: it replaces the global one). A meter data server may legitimately push often, so the default is high;
 *  `READING_INGEST_THROTTLE_LIMIT` tunes it. Evaluated per request. */
const INGEST_RATE_LIMIT = { default: { limit: () => intFromEnv('READING_INGEST_THROTTLE_LIMIT', 1200), ttl: () => 60_000 } };

/**
 * The PUBLIC webhook of the reading source registry: `POST /api/v1/reading-ingest/<source code>`.
 *
 * A separate controller with NO `@Roles` / `@Permission` (the same reasoning as the master-data webhook controller: `RolesGuard` does not honour `@Public()`, and
 * a delivery has no staff session). The sender authenticates with an HMAC signature over the exact body bytes instead — see `WebhookReadingAdapter`. The body is
 * read as raw bytes by `readingIngestBodyReader` (mounted in `main.ts`), never through the validation pipe, because it is whatever the source sends (JSON, CSV, XML).
 *
 * Not in the Swagger document: it is not a route a person calls.
 */
@ApiExcludeController()
@Public()
@Controller({ path: INGEST_ROUTE, version: '1' })
export class ReadingIngestController {
  constructor(private readonly push: ReadingPushService) {}

  @Post(':code')
  @HttpCode(200)
  @Throttle(INGEST_RATE_LIMIT)
  ingest(@Param('code') code: string, @Req() req: Request): Promise<PushReceipt> {
    return this.push.receive(code, rawBodyOf(req), plainHeaders(req));
  }
}
