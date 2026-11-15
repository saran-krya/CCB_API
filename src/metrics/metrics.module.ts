import { Module } from '@nestjs/common';
import { HealthModule } from '../health/health.module';
import { HttpMetricsMiddleware } from './http-metrics.middleware';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

/**
 * `HealthModule` is imported explicitly for `HealthService` (not `@Global()`, unlike `RedisService` /
 * `TaskRunLogQueryService` — see HealthModule's own doc comment and TaskRunLogModule's `@Global()` reasoning).
 * `TaskRunLogQueryService` needs no import here: `TaskRunLogModule` is `@Global()` and already registered once
 * from `AppModule`, exactly the same reasoning HealthModule's own comment gives for `RedisService`.
 *
 * `HttpMetricsMiddleware` is exported so `main.ts` can resolve it with `app.get(...)` and mount it as plain
 * Express middleware, the same pattern already used there for `RequestContextService` and
 * `AccessDeniedAuditService`.
 */
@Module({
  imports: [HealthModule],
  controllers: [MetricsController],
  providers: [MetricsService, HttpMetricsMiddleware],
  exports: [HttpMetricsMiddleware],
})
export class MetricsModule {}
