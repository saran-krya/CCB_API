import type { NextFunction, Request, Response } from 'express';
import { HttpMetricsMiddleware } from './http-metrics.middleware';
import type { MetricsService } from './metrics.service';

function buildReq(overrides: Record<string, unknown> = {}): Request {
  return {
    method: 'GET',
    baseUrl: '/api/v1/users',
    route: { path: '/:id' },
    path: '/api/v1/users/42',
    ...overrides,
  } as unknown as Request;
}

function buildRes(statusCode: number): Response & { emitFinish: () => void } {
  const handlers: Array<() => void> = [];
  const res = {
    statusCode,
    on: (event: string, cb: () => void) => {
      if (event === 'finish') handlers.push(cb);
      return res;
    },
    emitFinish: () => handlers.forEach((cb) => cb()),
  };
  return res as unknown as Response & { emitFinish: () => void };
}

describe('HttpMetricsMiddleware', () => {
  let metrics: { recordHttpRequest: jest.Mock };
  let middleware: HttpMetricsMiddleware;

  beforeEach(() => {
    metrics = { recordHttpRequest: jest.fn() };
    middleware = new HttpMetricsMiddleware(metrics as unknown as MetricsService);
  });

  it('records the matched route PATTERN (not the raw URL), method, status and a non-negative duration, on finish', () => {
    const req = buildReq();
    const res = buildRes(200);
    const next = jest.fn() as unknown as NextFunction;

    middleware.middleware()(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(metrics.recordHttpRequest).not.toHaveBeenCalled(); // not yet — only on finish

    res.emitFinish();

    expect(metrics.recordHttpRequest).toHaveBeenCalledTimes(1);
    const [method, route, statusCode, durationSeconds] = metrics.recordHttpRequest.mock.calls[0];
    expect(method).toBe('GET');
    expect(route).toBe('/api/v1/users/:id');
    expect(statusCode).toBe(200);
    expect(durationSeconds).toBeGreaterThanOrEqual(0);
  });

  it('falls back to the raw path when nothing matched a route (e.g. a 404 before routing)', () => {
    const req = buildReq({ route: undefined, path: '/api/v1/does-not-exist' });
    const res = buildRes(404);
    middleware.middleware()(req, res, jest.fn() as unknown as NextFunction);
    res.emitFinish();

    const [, route] = metrics.recordHttpRequest.mock.calls[0];
    expect(route).toBe('/api/v1/does-not-exist');
  });
});
