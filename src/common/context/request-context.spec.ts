import type { NextFunction, Request, Response } from 'express';
import { REQUEST_ID_HEADER, RequestContextService } from './request-context';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('RequestContextService', () => {
  let service: RequestContextService;

  beforeEach(() => {
    service = new RequestContextService();
  });

  it('is undefined outside of any run() — the normal case for a cron job, a seed script, or a unit test', () => {
    expect(service.get()).toBeUndefined();
  });

  it('makes the store available to get() for the duration of run()s callback', () => {
    let seenInside: unknown;
    service.run({ ipAddress: '203.0.113.9', userAgent: 'curl/8.0' }, () => {
      seenInside = service.get();
    });

    expect(seenInside).toEqual({ ipAddress: '203.0.113.9', userAgent: 'curl/8.0' });
    expect(service.get()).toBeUndefined(); // gone again once run() returns
  });

  it('propagates across an async chain started inside run() (promises, setTimeout — the real shape a request takes)', async () => {
    const seen: (unknown | undefined)[] = [];
    await service.run({ ipAddress: '198.51.100.7' }, async () => {
      seen.push(service.get());
      await new Promise((resolve) => setTimeout(resolve, 0));
      seen.push(service.get());
      await Promise.resolve();
      seen.push(service.get());
    });

    expect(seen).toEqual([{ ipAddress: '198.51.100.7' }, { ipAddress: '198.51.100.7' }, { ipAddress: '198.51.100.7' }]);
  });

  it('keeps two concurrent run()s from seeing each other\'s store (two "requests" interleaved)', async () => {
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];

    await Promise.all([
      service.run({ ipAddress: 'A' }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        seenA.push(service.get());
      }),
      service.run({ ipAddress: 'B' }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        seenB.push(service.get());
      }),
    ]);

    expect(seenA).toEqual([{ ipAddress: 'A' }]);
    expect(seenB).toEqual([{ ipAddress: 'B' }]);
  });

  describe('middleware', () => {
    function buildReq(overrides: Record<string, unknown> = {}): Request {
      return { ip: '203.0.113.9', headers: { 'user-agent': 'Mozilla/5.0' }, ...overrides } as unknown as Request;
    }

    function buildRes(): Response {
      return { setHeader: jest.fn() } as unknown as Response;
    }

    it('runs next() inside a store built from req.ip, the User-Agent header, and a freshly generated request id', () => {
      let seenDuringNext: unknown;
      const next = jest.fn(() => {
        seenDuringNext = service.get();
      }) as unknown as NextFunction;

      service.middleware()(buildReq(), buildRes(), next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(seenDuringNext).toEqual({
        ipAddress: '203.0.113.9',
        userAgent: 'Mozilla/5.0',
        requestId: expect.stringMatching(UUID_PATTERN),
      });
    });

    it('omits userAgent when the request sent none, never throwing', () => {
      let seenDuringNext: unknown;
      const next = jest.fn(() => {
        seenDuringNext = service.get();
      }) as unknown as NextFunction;

      service.middleware()(buildReq({ headers: {} }), buildRes(), next);

      expect(seenDuringNext).toEqual({
        ipAddress: '203.0.113.9',
        userAgent: undefined,
        requestId: expect.stringMatching(UUID_PATTERN),
      });
    });

    it('sets the request id on the response as X-Request-Id, matching exactly what the store carries', () => {
      let seenRequestId: string | undefined;
      const next = jest.fn(() => {
        seenRequestId = service.get()?.requestId;
      }) as unknown as NextFunction;
      const res = buildRes();

      service.middleware()(buildReq(), res, next);

      expect(res.setHeader).toHaveBeenCalledTimes(1);
      expect(res.setHeader).toHaveBeenCalledWith(REQUEST_ID_HEADER, seenRequestId);
    });

    it('generates a different request id for each call (two requests never collide)', () => {
      const ids: (string | undefined)[] = [];
      const makeNext = () =>
        jest.fn(() => {
          ids.push(service.get()?.requestId);
        }) as unknown as NextFunction;

      service.middleware()(buildReq(), buildRes(), makeNext());
      service.middleware()(buildReq(), buildRes(), makeNext());

      expect(ids).toHaveLength(2);
      expect(ids[0]).toEqual(expect.stringMatching(UUID_PATTERN));
      expect(ids[1]).toEqual(expect.stringMatching(UUID_PATTERN));
      expect(ids[0]).not.toBe(ids[1]);
    });
  });
});
