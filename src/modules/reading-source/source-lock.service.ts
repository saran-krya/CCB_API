import { Inject, Injectable, Optional } from '@nestjs/common';
import { createConnection } from 'mysql2/promise';
import { DataSource } from 'typeorm';

export interface SourceLock {
  release(): Promise<void>;
  /** Calls `callback` once if the lock is LOST while it is held — the connection that held it dropped, so another worker may now take the source and the holder must
   *  stop. (Not called for a normal release.) */
  onLost?(callback: () => void): void;
}

/** The slice of a database connection a lock needs — a seam, so the lock is tested without a database. */
export interface LockConnection {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  end(): Promise<void>;
  on(event: 'error' | 'end', listener: (err?: Error) => void): unknown;
}
export type LockConnectionFactory = () => Promise<LockConnection>;
export const LOCK_CONNECTION_FACTORY = Symbol('LOCK_CONNECTION_FACTORY');

/** How often an idle STREAM lock proves its connection is alive (the server closes idle connections after `wait_timeout`, which would drop the lock silently). */
export const LOCK_KEEPALIVE_MS = 30_000;

/**
 * MySQL advisory locks, one per source and purpose. A lock lives on the connection that took it and vanishes with it (also if the process dies), so a crashed run
 * can never leave a source locked. The name carries the database name because lock names are server-wide.
 *
 * Every lock gets its OWN connection, opened outside the application's connection pool: a lock can be held for hours (an MQTT session holds its source's lock for as
 * long as it listens), and a pooled connection pinned for that long is one fewer for everything else — with enough sources the pool would run dry and the worker
 * could not even store the readings it receives. A stream lock also pings its connection every 30 seconds and reports when it is lost, so the session stops
 * instead of running on without the protection it thinks it has.
 */
@Injectable()
export class SourceLockService {
  constructor(
    private readonly dataSource: DataSource,
    @Optional() @Inject(LOCK_CONNECTION_FACTORY) private readonly factory?: LockConnectionFactory,
  ) {}

  private connect(): Promise<LockConnection> {
    if (this.factory) return this.factory();
    const o = this.dataSource.options as { host?: string; port?: number; username?: string; password?: string; database?: string; charset?: string; ssl?: unknown; socketPath?: string };
    return createConnection({
      host: o.host,
      port: o.port,
      user: o.username,
      password: o.password,
      database: o.database,
      charset: o.charset,
      socketPath: o.socketPath,
      ssl: o.ssl as never,
      connectTimeout: 10_000,
    }) as unknown as Promise<LockConnection>;
  }

  /** Takes the lock, or returns null when someone else holds it. Throws when the lock cannot be taken at all (database trouble): a run must not go ahead unprotected. */
  async acquire(purpose: 'run' | 'stream' | 'import', sourceId: number): Promise<SourceLock | null> {
    const connection = await this.connect();
    const name = `ccb:reading-${purpose}:${sourceId}:`;
    let released = false;
    let lost = false;
    let keepalive: NodeJS.Timeout | null = null;
    const lostCallbacks: Array<() => void> = [];
    const markLost = (): void => {
      if (lost || released) return;
      lost = true;
      if (keepalive) clearInterval(keepalive);
      for (const callback of lostCallbacks.splice(0)) {
        try {
          callback();
        } catch {
          /* a listener must not break the others */
        }
      }
    };
    connection.on('error', markLost);
    connection.on('end', markLost);

    try {
      const rows = (await connection.query('SELECT GET_LOCK(CONCAT(?, DATABASE()), 0) AS got', [name])) as [Array<{ got: number | string | null }>, unknown];
      if (Number(rows[0]?.[0]?.got) !== 1) {
        released = true; // not held: the connection closing is not "a lost lock"
        await connection.end().catch(() => undefined);
        return null;
      }
    } catch (err) {
      released = true;
      await connection.end().catch(() => undefined);
      throw err;
    }

    if (purpose === 'stream') {
      keepalive = setInterval(() => void Promise.resolve(connection.query('SELECT 1')).catch(markLost), LOCK_KEEPALIVE_MS);
      keepalive.unref();
    }
    return {
      onLost: (callback) => {
        if (lost) callback();
        else lostCallbacks.push(callback);
      },
      release: async () => {
        if (released) return;
        released = true;
        if (keepalive) clearInterval(keepalive);
        try {
          await connection.query('SELECT RELEASE_LOCK(CONCAT(?, DATABASE()))', [name]);
        } catch {
          /* dropped with the connection anyway */
        } finally {
          await connection.end().catch(() => undefined);
        }
      },
    };
  }
}
