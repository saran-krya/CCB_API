import { StructuredLoggerService } from './structured-logger.service';
import type { RequestContextService } from '../context/request-context';

describe('StructuredLoggerService', () => {
  let requestContext: { get: jest.Mock };
  let stdoutSpy: jest.SpyInstance;
  let stderrSpy: jest.SpyInstance;

  beforeEach(() => {
    requestContext = { get: jest.fn().mockReturnValue(undefined) };
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
  });

  function build(env: Record<string, string | undefined> = { NODE_ENV: 'production' }): StructuredLoggerService {
    return new StructuredLoggerService(requestContext as unknown as RequestContextService, env);
  }

  function writtenLine(spy: jest.SpyInstance): unknown {
    expect(spy).toHaveBeenCalledTimes(1);
    const raw = spy.mock.calls[0][0] as string;
    expect(raw.endsWith('\n')).toBe(true);
    return JSON.parse(raw.slice(0, -1));
  }

  describe('JSON mode (production-like NODE_ENV)', () => {
    it('writes { timestamp, level, context, message } for a plain .log(message, context) call', () => {
      const logger = build();
      logger.log('Nest application successfully started', 'Bootstrap');

      const line = writtenLine(stdoutSpy) as Record<string, unknown>;
      expect(line.level).toBe('log');
      expect(line.context).toBe('Bootstrap');
      expect(line.message).toBe('Nest application successfully started');
      expect(typeof line.timestamp).toBe('string');
      expect(new Date(line.timestamp as string).toISOString()).toBe(line.timestamp);
      expect(line.requestId).toBeUndefined();
    });

    it('includes requestId when RequestContextService reports an active request', () => {
      requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9', userAgent: 'curl/8.0', requestId: 'abc-123' });
      const logger = build();

      logger.log('handled request', 'SomeController');

      const line = writtenLine(stdoutSpy) as Record<string, unknown>;
      expect(line.requestId).toBe('abc-123');
    });

    it('omits requestId gracefully when there is no active request context (a scheduled job, bootstrap, a script)', () => {
      requestContext.get.mockReturnValue(undefined);
      const logger = build();

      logger.warn('session-retention sweep starting', 'SessionRetentionScheduler');

      const line = writtenLine(stdoutSpy) as Record<string, unknown>;
      expect('requestId' in line).toBe(false);
    });

    it('writes error() to stderr and extracts an Error instance\'s stack separately from the message', () => {
      const logger = build();
      const err = new Error('db unreachable');

      logger.error('Backfill of critical defaults failed — server will still start', err, 'BootstrapService');

      const line = writtenLine(stderrSpy) as Record<string, unknown>;
      expect(line.level).toBe('error');
      expect(line.context).toBe('BootstrapService');
      expect(line.message).toContain('Backfill of critical defaults failed — server will still start');
      expect(line.stack).toBe(err.stack);
      expect(stdoutSpy).not.toHaveBeenCalled();
    });

    it('handles error(message) with no stack/context argument at all', () => {
      const logger = build();
      logger.error('[SMTP] Email sending failed');

      const line = writtenLine(stderrSpy) as Record<string, unknown>;
      expect(line.message).toBe('[SMTP] Email sending failed');
      expect(line.context).toBeUndefined();
      expect(line.stack).toBeUndefined();
    });

    it('routes debug() and verbose() to stdout with their own level', () => {
      const logger = build();

      logger.debug('Roles: 3 created, 2 already present', 'BootstrapService');
      expect((writtenLine(stdoutSpy) as Record<string, unknown>).level).toBe('debug');

      stdoutSpy.mockClear();
      logger.verbose('a verbose line', 'SomeService');
      expect((writtenLine(stdoutSpy) as Record<string, unknown>).level).toBe('verbose');
    });

    it('never throws on a circular object passed as the message', () => {
      const logger = build();
      const circular: Record<string, unknown> = {};
      circular.self = circular;

      expect(() => logger.log(circular, 'SomeService')).not.toThrow();
      expect(stdoutSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('pretty mode (NODE_ENV=development)', () => {
    it('writes one human-readable line, not JSON, and still works without throwing', () => {
      const logger = build({ NODE_ENV: 'development' });
      requestContext.get.mockReturnValue({ requestId: 'req-42' });

      logger.log('starting up', 'Bootstrap');

      expect(stdoutSpy).toHaveBeenCalledTimes(1);
      const raw = stdoutSpy.mock.calls[0][0] as string;
      expect(() => JSON.parse(raw)).toThrow();
      expect(raw).toContain('starting up');
      expect(raw).toContain('Bootstrap');
      expect(raw).toContain('req-42');
    });
  });

  describe('NODE_ENV=test is treated as production-like (JSON)', () => {
    it('emits JSON, not pretty text, under NODE_ENV=test', () => {
      const logger = build({ NODE_ENV: 'test' });
      logger.log('a test-env log line', 'Ctx');

      const line = writtenLine(stdoutSpy) as Record<string, unknown>;
      expect(line.message).toBe('a test-env log line');
    });
  });
});
