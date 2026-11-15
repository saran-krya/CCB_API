import type { Response } from 'express';
import { MetricsController } from './metrics.controller';
import type { MetricsService } from './metrics.service';

function buildRes(): Response & { _status?: number; _contentType?: string; _body?: string } {
  const res: Partial<Response> & { _status?: number; _contentType?: string; _body?: string } = {};
  res.status = jest.fn((code: number) => {
    res._status = code;
    return res as Response;
  }) as unknown as Response['status'];
  res.set = jest.fn((name: string, value: string) => {
    res._contentType = value;
    return res as Response;
  }) as unknown as Response['set'];
  res.send = jest.fn((body: string) => {
    res._body = body;
    return res as Response;
  }) as unknown as Response['send'];
  return res as Response & { _status?: number; _contentType?: string; _body?: string };
}

describe('MetricsController', () => {
  it('answers 200 with the registry content type and the rendered Prometheus exposition text', async () => {
    const metrics = {
      render: jest.fn().mockResolvedValue('ccb_database_up 1\nccb_redis_up 1\n'),
      contentType: 'text/plain; version=0.0.4; charset=utf-8',
    };
    const controller = new MetricsController(metrics as unknown as MetricsService);

    const res = buildRes();
    await controller.scrape(res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res._contentType).toBe('text/plain; version=0.0.4; charset=utf-8');
    expect(res._body).toContain('ccb_database_up 1');
  });
});
