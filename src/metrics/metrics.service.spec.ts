import type { HealthService, ReadinessReport } from '../health/health.service';
import type { TaskRunLogQueryService } from '../task-run-log/task-run-log-query.service';
import { TaskRunStatus } from '../task-run-log/entities/task-run.enums';
import { MetricsService, TASK_RUN_GAUGE_CACHE_MS } from './metrics.service';

type Fake<T> = { [K in keyof T]?: jest.Mock };

const readyOk: ReadinessReport = {
  httpStatus: 200,
  body: { status: 'ok', checks: { database: 'up', redis: 'up', migrations: 'current' } },
};

function emptyTaskRunPage() {
  return { items: [], pagination: { page: 1, limit: 1, total: 0, totalPages: 0 }, meta: { taskNames: [] } };
}

describe('MetricsService', () => {
  let health: Fake<HealthService>;
  let taskRunLogs: Fake<TaskRunLogQueryService>;
  let service: MetricsService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-14T10:00:00Z'));
    health = { ready: jest.fn().mockResolvedValue(readyOk) };
    taskRunLogs = { list: jest.fn().mockResolvedValue(emptyTaskRunPage()) };
    service = new MetricsService(health as unknown as HealthService, taskRunLogs as unknown as TaskRunLogQueryService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('renders Prometheus exposition text containing the default process metrics and every custom metric name', async () => {
    const text = await service.render();
    expect(text).toContain('# HELP process_cpu_user_seconds_total');
    expect(text).toContain('ccb_http_requests_total');
    expect(text).toContain('ccb_http_request_duration_seconds');
    expect(text).toContain('ccb_database_up');
    expect(text).toContain('ccb_redis_up');
    expect(text).toContain('ccb_task_run_recent_total');
  });

  it('exposes the registry content type matching the rendered text (Prometheus exposition format)', async () => {
    await service.render();
    expect(service.contentType).toMatch(/^text\/plain/);
  });

  it('reuses HealthService.ready() (never probes the database/Redis itself) and reflects it as 1/0 gauges', async () => {
    const text = await service.render();
    expect(health.ready).toHaveBeenCalledTimes(1);
    expect(text).toMatch(/ccb_database_up 1/);
    expect(text).toMatch(/ccb_redis_up 1/);
  });

  it('reports redis down as 0 while the database stays up (degraded, not unavailable)', async () => {
    health.ready!.mockResolvedValue({
      httpStatus: 200,
      body: { status: 'degraded', checks: { database: 'up', redis: 'down', migrations: 'current' } },
    });
    const text = await service.render();
    expect(text).toMatch(/ccb_database_up 1/);
    expect(text).toMatch(/ccb_redis_up 0/);
  });

  it('reports the database as down when /health/ready says so', async () => {
    health.ready!.mockResolvedValue({
      httpStatus: 503,
      body: { status: 'unavailable', reason: 'database-down', checks: { database: 'down', redis: 'up', migrations: 'current' } },
    });
    const text = await service.render();
    expect(text).toMatch(/ccb_database_up 0/);
  });

  it('leaves the dependency gauges at their last known value while shutting down (nothing was probed)', async () => {
    await service.render(); // up, up
    health.ready!.mockResolvedValue({ httpStatus: 503, body: { status: 'unavailable', reason: 'shutting-down' } });
    const text = await service.render();
    expect(text).toMatch(/ccb_database_up 1/);
    expect(text).toMatch(/ccb_redis_up 1/);
  });

  it('records an HTTP request as both a counter increment and a histogram observation', async () => {
    service.recordHttpRequest('GET', '/api/v1/users/:id', 200, 0.042);
    const text = await service.render();
    expect(text).toContain('ccb_http_requests_total{method="GET",route="/api/v1/users/:id",status_code="200"} 1');
    expect(text).toMatch(/ccb_http_request_duration_seconds_count\{method="GET",route="\/api\/v1\/users\/:id",status_code="200"\} 1/);
  });

  it('turns today\'s task_run_logs rows into a per-task/status gauge, using pagination.total (not the fetched row count)', async () => {
    taskRunLogs.list!.mockImplementation(async (query: any) => {
      // The first call (no taskName) asks only for the distinct-task-name list.
      if (!query.taskName) {
        return { items: [], pagination: { page: 1, limit: 1, total: 0, totalPages: 0 }, meta: { taskNames: [{ value: 'session-retention:sweep', label: 'session-retention:sweep' }] } };
      }
      if (query.taskName === 'session-retention:sweep' && query.status === TaskRunStatus.SUCCEEDED) {
        return { items: [], pagination: { page: 1, limit: 1, total: 7, totalPages: 7 }, meta: { taskNames: [] } };
      }
      return { items: [], pagination: { page: 1, limit: 1, total: 0, totalPages: 0 }, meta: { taskNames: [] } };
    });

    const text = await service.render();
    expect(text).toContain('ccb_task_run_recent_total{task_name="session-retention:sweep",status="succeeded"} 7');
    expect(text).toContain('ccb_task_run_recent_total{task_name="session-retention:sweep",status="failed"} 0');
  });

  it('caches the task-run gauge for TASK_RUN_GAUGE_CACHE_MS before asking the database again', async () => {
    await service.render();
    await service.render();
    expect(taskRunLogs.list).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(TASK_RUN_GAUGE_CACHE_MS + 1);
    await service.render();
    expect(taskRunLogs.list).toHaveBeenCalledTimes(2);
  });

  it('never fails the scrape when task_run_logs cannot be queried (migration not applied yet, or a transient error)', async () => {
    taskRunLogs.list!.mockRejectedValue(new Error("Table 'ccb.task_run_logs' doesn't exist"));
    await expect(service.render()).resolves.toContain('ccb_database_up');
  });
});
