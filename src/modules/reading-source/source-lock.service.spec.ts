import { LOCK_KEEPALIVE_MS, LockConnection, SourceLockService } from './source-lock.service';

class FakeConnection implements LockConnection {
  queries: Array<{ sql: string; params?: unknown[] }> = [];
  ended = 0;
  /** What GET_LOCK answers: 1 = taken, 0 = someone else holds it. */
  got: number | null = 1;
  failQueries: Error | null = null;
  private listeners: Record<string, Array<(err?: Error) => void>> = {};
  on(event: 'error' | 'end', listener: (err?: Error) => void) {
    (this.listeners[event] ??= []).push(listener);
  }
  emit(event: 'error' | 'end') {
    for (const listener of this.listeners[event] ?? []) listener(new Error(event));
  }
  async query(sql: string, params?: unknown[]) {
    this.queries.push({ sql, params });
    if (this.failQueries) throw this.failQueries;
    return /GET_LOCK/.test(sql) ? [[{ got: this.got }], []] : [[], []];
  }
  async end() {
    this.ended += 1;
  }
}

describe('SourceLockService (advisory locks on their own connection, never a pooled one)', () => {
  let connection: FakeConnection;
  let opened: number;
  let service: SourceLockService;
  // the application's pool must never be touched: any use of the data source fails the test
  const poolGuard = new Proxy({}, { get: () => { throw new Error('the lock must not use the application connection pool'); } });

  beforeEach(() => {
    connection = new FakeConnection();
    opened = 0;
    service = new SourceLockService(poolGuard as never, async () => {
      opened += 1;
      return connection;
    });
  });

  it('takes the lock on a connection of its own (database-scoped name) and gives it back on release', async () => {
    const lock = await service.acquire('run', 7);
    expect(lock).not.toBeNull();
    expect(opened).toBe(1);
    expect(connection.queries[0]).toEqual({ sql: 'SELECT GET_LOCK(CONCAT(?, DATABASE()), 0) AS got', params: ['ccb:reading-run:7:'] });
    await lock!.release();
    expect(connection.queries[1]).toEqual({ sql: 'SELECT RELEASE_LOCK(CONCAT(?, DATABASE()))', params: ['ccb:reading-run:7:'] });
    expect(connection.ended).toBe(1);
    await lock!.release(); // idempotent
    expect(connection.ended).toBe(1);
  });

  it('answers null — and closes its connection — when someone else holds the lock', async () => {
    connection.got = 0;
    expect(await service.acquire('stream', 7)).toBeNull();
    expect(connection.ended).toBe(1);
  });

  it('throws — and closes its connection — when the lock cannot be taken at all: a run must not go ahead unprotected', async () => {
    connection.failQueries = new Error('database down');
    await expect(service.acquire('run', 7)).rejects.toThrow('database down');
    expect(connection.ended).toBe(1);
    const unreachable = new SourceLockService(poolGuard as never, async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(unreachable.acquire('run', 7)).rejects.toThrow('ECONNREFUSED');
  });

  describe('a stream lock is held for hours', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('pings its connection while idle (so the server does not close it unnoticed), and a pull run lock does not', async () => {
      const stream = await service.acquire('stream', 8);
      await jest.advanceTimersByTimeAsync(LOCK_KEEPALIVE_MS * 3);
      expect(connection.queries.filter((q) => q.sql === 'SELECT 1')).toHaveLength(3);
      await stream!.release();
      await jest.advanceTimersByTimeAsync(LOCK_KEEPALIVE_MS * 3);
      expect(connection.queries.filter((q) => q.sql === 'SELECT 1')).toHaveLength(3); // stopped with the release
      expect(jest.getTimerCount()).toBe(0);

      connection.queries = [];
      const run = await service.acquire('run', 9);
      await jest.advanceTimersByTimeAsync(LOCK_KEEPALIVE_MS * 3);
      expect(connection.queries.filter((q) => q.sql === 'SELECT 1')).toHaveLength(0);
      await run!.release();
    });

    it('tells its holder once when the lock is lost — a failed ping, or the connection ending — and never for a normal release', async () => {
      const stream = await service.acquire('stream', 8);
      const lost = jest.fn();
      stream!.onLost!(lost);
      connection.failQueries = new Error('MySQL server has gone away');
      await jest.advanceTimersByTimeAsync(LOCK_KEEPALIVE_MS);
      expect(lost).toHaveBeenCalledTimes(1);
      connection.emit('end');
      await jest.advanceTimersByTimeAsync(LOCK_KEEPALIVE_MS * 2);
      expect(lost).toHaveBeenCalledTimes(1); // once
      const late = jest.fn();
      stream!.onLost!(late);
      expect(late).toHaveBeenCalledTimes(1); // a listener that arrives after the loss is told at once
      await stream!.release(); // releasing a dead connection is harmless
      expect(jest.getTimerCount()).toBe(0);

      const second = new FakeConnection();
      const again = new SourceLockService(poolGuard as never, async () => second);
      const held = await again.acquire('stream', 8);
      const notified = jest.fn();
      held!.onLost!(notified);
      await held!.release();
      second.emit('end');
      expect(notified).not.toHaveBeenCalled();
    });

    it('a connection error event is a lost lock too', async () => {
      const stream = await service.acquire('stream', 8);
      const lost = jest.fn();
      stream!.onLost!(lost);
      connection.emit('error');
      expect(lost).toHaveBeenCalledTimes(1);
      await stream!.release();
    });
  });
});
