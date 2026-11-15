import { Injectable, Logger } from '@nestjs/common';
import * as client from 'prom-client';
import { HealthService } from '../health/health.service';
import { TaskRunLogQueryService } from '../task-run-log/task-run-log-query.service';
import { TaskRunStatus } from '../task-run-log/entities/task-run.enums';
import type { TaskRunLogQueryDto } from '../task-run-log/dto/task-run-log-query.dto';

/** How long the per-task "recent runs" gauge is reused before it is recomputed — the same reasoning as
 *  HealthService's HEALTH_MIGRATION_CACHE_MS: a monitor scraping /metrics every 15-30s should not turn into one
 *  `COUNT(*)` query per distinct task name per scrape. */
export const TASK_RUN_GAUGE_CACHE_MS = 60_000;

/** Today, in the SERVER's own time zone (not UTC) — matches TaskRunLogQueryDto's own `dateFrom`/`dateTo`
 *  semantics ("YYYY-MM-DD, server time zone, matches startedAt"), and TaskRunLogQueryService's own `parseDay`. */
function today(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

interface TaskRunCount {
  taskName: string;
  status: TaskRunStatus;
  count: number;
}

/**
 * Builds and renders this instance's Prometheus exposition text (`GET /metrics` — MetricsController). A
 * dedicated `client.Registry` per instance (not the library's global default registry) so nothing here can
 * collide with — or leak into — another instance of this service created elsewhere (a second Nest application
 * context in the same process, a unit test that instantiates this class more than once): prom-client throws if
 * the SAME metric name is registered twice on one registry, and the global default registry is shared process-
 * wide.
 *
 * Exposes, as asked by Phase 6 ("health monitoring, metrics ..."):
 *  - prom-client's own default Node.js process metrics (event loop lag, memory, CPU, GC, …).
 *  - `ccb_http_requests_total` / `ccb_http_request_duration_seconds` — recorded by HttpMetricsMiddleware, one
 *    data point per finished HTTP response, labeled by method/route-PATTERN/status code.
 *  - `ccb_database_up` / `ccb_redis_up` — the exact up/down signal `HealthService.ready()` already computes
 *    (and already logs a transition for, docs/OPERATIONS.md §4 "Database/Redis-down alerting") — reused here
 *    through its own PUBLIC `ready()` method, never re-probed or re-implemented.
 *  - `ccb_task_run_recent_total` — today's succeeded/failed run count per task name, read from
 *    `TaskRunLogQueryService.list()` (its existing, unmodified public API: each count is that call's own
 *    `pagination.total`, a true count unaffected by `limit`) — best-effort: a table that does not exist yet
 *    (migration not applied) or a transient DB error leaves the gauge at its last known value rather than
 *    failing the whole scrape.
 */
@Injectable()
export class MetricsService {
  private readonly logger = new Logger(MetricsService.name);
  private readonly registry = new client.Registry();

  private readonly httpRequestsTotal: client.Counter<'method' | 'route' | 'status_code'>;
  private readonly httpRequestDurationSeconds: client.Histogram<'method' | 'route' | 'status_code'>;
  private readonly databaseUp: client.Gauge;
  private readonly redisUp: client.Gauge;
  private readonly taskRunRecentTotal: client.Gauge<'task_name' | 'status'>;

  private taskRunCache: { at: number; value: TaskRunCount[] } | null = null;

  constructor(
    private readonly health: HealthService,
    private readonly taskRunLogs: TaskRunLogQueryService,
  ) {
    client.collectDefaultMetrics({ register: this.registry });

    this.httpRequestsTotal = new client.Counter({
      name: 'ccb_http_requests_total',
      help: 'Total number of HTTP requests, by method, matched route pattern and response status code.',
      labelNames: ['method', 'route', 'status_code'],
      registers: [this.registry],
    });
    this.httpRequestDurationSeconds = new client.Histogram({
      name: 'ccb_http_request_duration_seconds',
      help: 'HTTP request duration in seconds, by method, matched route pattern and response status code.',
      labelNames: ['method', 'route', 'status_code'],
      registers: [this.registry],
    });
    this.databaseUp = new client.Gauge({
      name: 'ccb_database_up',
      help: 'Whether the database dependency answered its last readiness probe (1 = up, 0 = down) — the same signal GET /health/ready and its down/recovery log lines already use.',
      registers: [this.registry],
    });
    this.redisUp = new client.Gauge({
      name: 'ccb_redis_up',
      help: 'Whether Redis answered its last readiness probe (1 = up, 0 = down). Redis is optional for this application — 0 means "degraded", not necessarily "unavailable".',
      registers: [this.registry],
    });
    this.taskRunRecentTotal = new client.Gauge({
      name: 'ccb_task_run_recent_total',
      help: 'Number of task_run_logs rows for today (server time zone), by task name and outcome (succeeded/failed) — scheduled-job runs and outbound e-mail attempts alike.',
      labelNames: ['task_name', 'status'],
      registers: [this.registry],
    });
  }

  /** Called by HttpMetricsMiddleware once per finished response. */
  recordHttpRequest(method: string, route: string, statusCode: number, durationSeconds: number): void {
    const labels = { method, route, status_code: String(statusCode) };
    this.httpRequestsTotal.inc(labels);
    this.httpRequestDurationSeconds.observe(labels, durationSeconds);
  }

  get contentType(): string {
    return this.registry.contentType;
  }

  /** The full Prometheus exposition text for this instance — MetricsController's whole job. */
  async render(): Promise<string> {
    await Promise.all([this.refreshDependencyGauges(), this.refreshTaskRunGauges()]);
    return this.registry.metrics();
  }

  /** Reuses HealthService.ready() verbatim (itself cached for HEALTH_CACHE_MS, so this costs nothing extra on
   *  top of whatever `/health/ready` polling is already doing) rather than probing the database/Redis again. */
  private async refreshDependencyGauges(): Promise<void> {
    const { body } = await this.health.ready();
    if (!body.checks) return; // shutting down: nothing was probed: leave the gauges at their last known value.
    this.databaseUp.set(body.checks.database === 'up' ? 1 : 0);
    this.redisUp.set(body.checks.redis === 'up' ? 1 : 0);
  }

  private async refreshTaskRunGauges(): Promise<void> {
    const now = Date.now();
    if (this.taskRunCache && now - this.taskRunCache.at < TASK_RUN_GAUGE_CACHE_MS) {
      this.applyTaskRunGauges(this.taskRunCache.value);
      return;
    }
    try {
      const counts = await this.loadTaskRunCounts();
      this.taskRunCache = { at: now, value: counts };
      this.applyTaskRunGauges(counts);
    } catch (err) {
      // task_run_logs does not exist yet (migration 1797400000000-AddTaskRunLog not applied) or a transient DB
      // error — this gauge is best-effort observability, never a reason to fail the whole /metrics scrape.
      this.logger.warn(`[metrics] could not refresh ccb_task_run_recent_total — leaving previous values: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async loadTaskRunCounts(): Promise<TaskRunCount[]> {
    const day = today();
    const { meta } = await this.taskRunLogs.list({ page: 1, limit: 1 } as TaskRunLogQueryDto);
    const statuses = [TaskRunStatus.SUCCEEDED, TaskRunStatus.FAILED];

    const counts = await Promise.all(
      meta.taskNames.flatMap((option) =>
        statuses.map(async (status) => {
          const { pagination } = await this.taskRunLogs.list({
            page: 1,
            limit: 1,
            taskName: option.value,
            status,
            dateFrom: day,
            dateTo: day,
          } as TaskRunLogQueryDto);
          return { taskName: option.value, status, count: pagination.total };
        }),
      ),
    );
    return counts;
  }

  private applyTaskRunGauges(counts: TaskRunCount[]): void {
    for (const { taskName, status, count } of counts) {
      this.taskRunRecentTotal.set({ task_name: taskName, status }, count);
    }
  }
}
