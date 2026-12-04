import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
// TS/CJS interop import, exactly as sftp.service.ts does for the same library.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import SftpClient = require('ssh2-sftp-client');
import { createHash } from 'crypto';
import { SftpService } from '../../sftp/sftp.service';
import { ADAPTER_KEYS } from '../../reading-ingestion/reading-source.constants';
import { isSafeRegex } from '../../reading-ingestion/mapping/field-mapper';
import { resolveAllowedHost } from './network-guard';
import {
  AdapterDescriptor,
  AdapterError,
  BatchHandler,
  ConfigIssue,
  ConnectionTestResult,
  PollResult,
  ReadingSourceAdapter,
  requireText,
  SourceContext,
} from './reading-source-adapter.interface';

export interface SftpEntry {
  name: string;
  /** '-' = a regular file (the ssh2-sftp-client convention). */
  type: string;
  size: number;
}

export interface SftpConnectOptions {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  readyTimeout: number;
  /** Lower-case hex SHA-256 of the server's host key must equal this, when set. */
  hostKeySha256?: string;
}

/** The slice of an SFTP client the adapter needs — a seam so the adapter is tested without a server. */
export interface SftpTransport {
  connect(options: SftpConnectOptions): Promise<void>;
  list(path: string): Promise<SftpEntry[]>;
  get(path: string): Promise<Buffer>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  end(): Promise<void>;
  /** The SHA-256 (lower-case hex) of the host key the server presented in `connect`, when the transport can tell. */
  observedHostKey?(): string | null;
}

export type SftpTransportFactory = () => SftpTransport;
export const SFTP_TRANSPORT_FACTORY = Symbol('SFTP_TRANSPORT_FACTORY');

class Ssh2SftpTransport implements SftpTransport {
  private readonly client = new SftpClient();
  private observed: string | null = null;

  observedHostKey(): string | null {
    return this.observed;
  }

  async connect(options: SftpConnectOptions): Promise<void> {
    const config: Record<string, unknown> = {
      host: options.host,
      port: options.port,
      username: options.username,
      readyTimeout: options.readyTimeout,
      ...(options.password ? { password: options.password } : {}),
      ...(options.privateKey ? { privateKey: options.privateKey, passphrase: options.passphrase } : {}),
    };
    // The key the server presents is always noted (an unpinned connection reports it, so an administrator can pin it); it is only REFUSED when it differs from a pin.
    config.hostHash = 'sha256';
    config.hostVerifier = (hash: string) => {
      this.observed = hash.toLowerCase();
      return options.hostKeySha256 ? this.observed === options.hostKeySha256 : true;
    };
    await this.client.connect(config as never);
  }

  async list(path: string): Promise<SftpEntry[]> {
    return (await this.client.list(path)).map((f) => ({ name: f.name, type: f.type, size: f.size }));
  }

  async get(path: string): Promise<Buffer> {
    const data = await this.client.get(path);
    return Buffer.isBuffer(data) ? data : Buffer.from(data as never);
  }

  async mkdir(path: string): Promise<void> {
    await this.client.mkdir(path, true);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.client.rename(from, to);
  }

  async end(): Promise<void> {
    await this.client.end();
  }
}

export const defaultSftpTransportFactory: SftpTransportFactory = () => new Ssh2SftpTransport();

/** A fingerprint as an administrator writes it (`SHA256:base64`, plain base64 or hex) → lower-case hex, or null when it is none of those. */
export function normalizeHostKeyFingerprint(input: string): string | null {
  const text = input.trim().replace(/^SHA256:/i, '');
  if (/^[0-9a-fA-F]{64}$/.test(text)) return text.toLowerCase();
  if (/^[A-Za-z0-9+/]{43}=?$/.test(text)) return Buffer.from(text, 'base64').toString('hex');
  return null;
}

/** Lower-case hex SHA-256 → the `SHA256:<base64>` form OpenSSH and `ssh-keygen -l` print. */
export function formatHostKeyFingerprint(hex: string): string {
  return `SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`;
}

/** Largest file a source downloads unless it says otherwise: the whole file is held in memory (and stored raw), so an unbounded file is an unbounded allocation. */
export const SFTP_DEFAULT_MAX_FILE_MB = 50;
export const SFTP_MAX_FILE_MB_CEILING = 200;

const TEST_FILENAME = /[_-]TEST\.[A-Za-z0-9]+$/i;
const CONTENT_TYPES: Record<string, string> = {
  csv: 'text/csv',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  json: 'application/json',
  xml: 'application/xml',
};

export function classifySftpError(err: unknown, what: string): AdapterError {
  if (err instanceof AdapterError) return err;
  const message = err instanceof Error ? err.message : String(err);
  const level = (err as { level?: string })?.level;
  const code = (err as { code?: string })?.code;
  if (level === 'client-authentication' || /all configured authentication methods failed|authentication failed|permission denied \(publickey|invalid username or password/i.test(message)) {
    return new AdapterError('auth', `${what}: the SFTP server refused the credentials. The source is paused until an administrator tests the connection again.`);
  }
  // ssh2 words a refusal by the host-key check "Host denied (verification failed)"; it is a mistake in the pinned fingerprint (or a changed server), never a transient failure to retry
  if (/host key|host verification|hostverifier|host denied|verification failed/i.test(message) || level === 'client-socket' && /handshake/i.test(message)) {
    return new AdapterError('config', `${what}: the server's host key does not match the pinned fingerprint.`);
  }
  if (/no such file|not found/i.test(message) || code === '2') return new AdapterError('config', `${what}: the remote path does not exist.`);
  if (/permission denied/i.test(message) || code === '3') return new AdapterError('permanent', `${what}: permission denied on the remote path.`);
  if (code && ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE'].includes(code)) return new AdapterError('transient', `${what}: ${code}.`);
  if (/timed out|timeout|handshake/i.test(message)) return new AdapterError('transient', `${what}: the connection timed out.`);
  return new AdapterError('transient', `${what}: ${message.slice(0, 200)}`);
}

/**
 * Pulls reading files from an SFTP server: lists the remote folder, downloads each matching file as bytes, hands it over, and — once CCB has dealt with it —
 * moves it to `processed/`, `failed/` or `duplicate/` (dated folders next to the incoming one), exactly as the legacy job does. Connection details are
 * per source (credentials encrypted, optional host-key pinning, optional private key); a private / LAN server must be in the source's network allowlist.
 *
 * The LEGACY source (`config.useEnvironment`) is the original environment-configured SFTP ingestion: it is run by the nightly job, not by this adapter; here
 * it only answers `testConnection` — through the same `SftpService` the job uses.
 */
@Injectable()
export class SftpReadingAdapter implements ReadingSourceAdapter {
  readonly key = ADAPTER_KEYS.SFTP;
  readonly mode = 'pull' as const;
  private readonly logger = new Logger(SftpReadingAdapter.name);
  private readonly factory: SftpTransportFactory;

  constructor(
    @Optional() @Inject(SFTP_TRANSPORT_FACTORY) factory?: SftpTransportFactory,
    @Optional() private readonly legacy?: SftpService,
  ) {
    this.factory = factory ?? defaultSftpTransportFactory;
  }

  describe(): AdapterDescriptor {
    return {
      key: this.key,
      label: 'SFTP file drop',
      description: 'Polls an SFTP folder for reading files (CSV, Excel, JSON or XML) and moves each one to processed / failed / duplicate afterwards.',
      mode: this.mode,
      supportedFormats: ['csv', 'xlsx', 'json', 'xml'],
      configFields: [
        { name: 'host', connection: true, label: 'Host', type: 'text', required: true, placeholder: 'sftp.example.com' },
        { name: 'port', connection: true, label: 'Port', type: 'number', default: 22 },
        { name: 'remotePath', connection: true, label: 'Incoming folder', type: 'text', required: true, placeholder: '/incoming' },
        { name: 'filePattern', advanced: true, label: 'File name pattern (regular expression)', type: 'text', help: 'Only files whose name matches are taken. Default: files with the extension of the configured format.' },
        { name: 'maxFilesPerRun', advanced: true, label: 'Files per run (most)', type: 'number', default: 100 },
        { name: 'maxFileMB', advanced: true, label: 'Largest file (MB)', type: 'number', default: SFTP_DEFAULT_MAX_FILE_MB, help: `A larger file is not downloaded: it stays in the folder and is listed as skipped on the run (1-${SFTP_MAX_FILE_MB_CEILING}).` },
        { name: 'archive', advanced: true, label: 'Move handled files to processed / failed / duplicate', type: 'boolean', default: true },
        { name: 'archiveBase', advanced: true, showWhen: { field: 'archive', notEquals: false }, connection: true, label: 'Archive folder', type: 'text', help: 'Default: the folder that contains the incoming folder.' },
        { name: 'hostKeyFingerprint', connection: true, label: 'Server host-key fingerprint (SHA-256)', type: 'text', help: 'Recommended. When set, the connection is refused unless the server presents exactly this key (SHA256:… or hex). Test the connection once: it shows the fingerprint the server presents.' },
      ],
      secretFields: [
        { name: 'username', label: 'Username', type: 'text', required: true },
        { name: 'password', label: 'Password', type: 'text', help: 'A password, or a private key below.' },
        { name: 'privateKey', label: 'Private key (PEM)', type: 'textarea' },
        { name: 'passphrase', label: 'Key passphrase', type: 'text' },
      ],
      capabilities: { checkpoint: false, acknowledge: true, expectedDeliveries: true, testConnection: true },
      usesNetwork: true,
    };
  }

  validateConfig(config: Record<string, unknown>, auth: Record<string, unknown>): ConfigIssue[] {
    const issues: ConfigIssue[] = [];
    if (config.useEnvironment === true) return issues; // the legacy source: configured by the SFTP_* environment variables
    requireText(config, 'host', issues, 'Host');
    requireText(config, 'remotePath', issues, 'The incoming folder');
    if (config.port !== undefined && (!Number.isInteger(config.port) || (config.port as number) < 1 || (config.port as number) > 65535)) issues.push({ path: 'port', message: 'The port must be 1-65535.' });
    if (config.maxFilesPerRun !== undefined && (!Number.isInteger(config.maxFilesPerRun) || (config.maxFilesPerRun as number) < 1 || (config.maxFilesPerRun as number) > 1000)) issues.push({ path: 'maxFilesPerRun', message: 'Files per run must be 1-1000.' });
    if (config.maxFileMB !== undefined && (!Number.isInteger(config.maxFileMB) || (config.maxFileMB as number) < 1 || (config.maxFileMB as number) > SFTP_MAX_FILE_MB_CEILING)) issues.push({ path: 'maxFileMB', message: `The largest file must be 1-${SFTP_MAX_FILE_MB_CEILING} MB.` });
    if (config.filePattern !== undefined) {
      try {
        new RegExp(String(config.filePattern));
      } catch {
        issues.push({ path: 'filePattern', message: 'The file name pattern is not a valid regular expression.' });
      }
      if (String(config.filePattern).length > 120) issues.push({ path: 'filePattern', message: 'The file name pattern is longer than 120 characters.' });
      else if (!isSafeRegex(String(config.filePattern))) issues.push({ path: 'filePattern', message: 'The file name pattern repeats a group that can repeat or choose inside itself (for example (a|b)+ or (\\d+\\.?)+), which can make matching take far too long: write it without the repeated group.' });
    }
    if (config.hostKeyFingerprint !== undefined && config.hostKeyFingerprint !== '' && !normalizeHostKeyFingerprint(String(config.hostKeyFingerprint))) {
      issues.push({ path: 'hostKeyFingerprint', message: 'The fingerprint must be SHA256:<base64> or 64 hex characters.' });
    }
    if (typeof auth.username !== 'string' || auth.username.trim() === '') issues.push({ path: 'auth.username', message: 'A username is required.' });
    if (!auth.password && !auth.privateKey) issues.push({ path: 'auth.password', message: 'A password or a private key is required.' });
    return issues;
  }

  private async open(ctx: SourceContext): Promise<{ transport: SftpTransport; remotePath: string }> {
    const host = String(ctx.config.host);
    const port = Number(ctx.config.port ?? 22);
    const pinnedIp = await resolveAllowedHost(host, port, ctx.allowlist);
    const transport = this.factory();
    const fingerprint = typeof ctx.config.hostKeyFingerprint === 'string' && ctx.config.hostKeyFingerprint ? normalizeHostKeyFingerprint(ctx.config.hostKeyFingerprint) : null;
    try {
      await transport.connect({
        host: pinnedIp, // the address the guard validated: never re-resolved
        port,
        username: String(ctx.auth.username ?? ''),
        password: ctx.auth.password ? String(ctx.auth.password) : undefined,
        privateKey: ctx.auth.privateKey ? String(ctx.auth.privateKey) : undefined,
        passphrase: ctx.auth.passphrase ? String(ctx.auth.passphrase) : undefined,
        readyTimeout: 20_000,
        hostKeySha256: fingerprint ?? undefined,
      });
    } catch (err) {
      const observedHex = transport.observedHostKey?.() ?? null;
      await transport.end().catch(() => undefined);
      const classified = classifySftpError(err, `SFTP ${host}:${port}`);
      // a refused host key names the key the server DID present, so a key that was rotated on purpose can be checked and pinned again
      if (classified.kind === 'config' && fingerprint && observedHex && /host key/i.test(classified.message)) {
        throw new AdapterError('config', `${classified.message} The server presented ${formatHostKeyFingerprint(observedHex)}.`);
      }
      throw classified;
    }
    return { transport, remotePath: String(ctx.config.remotePath).replace(/\/+$/, '') || '/' };
  }

  async testConnection(ctx: SourceContext): Promise<ConnectionTestResult> {
    const started = Date.now();
    if (ctx.config.useEnvironment === true) {
      if (!this.legacy) return { ok: false, message: 'The environment-configured SFTP connection cannot be tested from here.', latencyMs: 0 };
      try {
        const files = await this.legacy.listFiles();
        return { ok: true, message: `Connected with the SFTP_* environment settings; ${files.length} entr${files.length === 1 ? 'y' : 'ies'} in the incoming folder.`, latencyMs: Date.now() - started };
      } catch (err) {
        return { ok: false, message: err instanceof Error ? err.message : 'The SFTP connection failed.', latencyMs: Date.now() - started };
      }
    }
    const { transport, remotePath } = await this.open(ctx);
    try {
      const entries = await transport.list(remotePath);
      const files = entries.filter((e) => e.type === '-').length;
      const pinned = typeof ctx.config.hostKeyFingerprint === 'string' && ctx.config.hostKeyFingerprint.trim() !== '';
      const observedHex = transport.observedHostKey?.() ?? null;
      const observed = observedHex ? formatHostKeyFingerprint(observedHex) : null;
      const hostKeyNote = pinned
        ? " The server's host key matches the pinned fingerprint."
        : observed
          ? ` The server presented the host key ${observed}. It is NOT pinned, so any server answering at this address would be trusted: enter this fingerprint (after checking it with whoever runs the server) to pin it.`
          : '';
      return { ok: true, message: `Connected. ${files} file${files === 1 ? '' : 's'} in ${remotePath}.${hostKeyNote}`, latencyMs: Date.now() - started, details: { files, hostKeyPinned: pinned, ...(observed ? { hostKeySha256: observed } : {}) } };
    } catch (err) {
      throw classifySftpError(err, `SFTP ${String(ctx.config.host)}`);
    } finally {
      await transport.end().catch(() => undefined);
    }
  }

  async poll(ctx: SourceContext, handle: BatchHandler): Promise<PollResult> {
    if (ctx.config.useEnvironment === true) throw new AdapterError('config', 'The legacy SFTP source is run by the nightly SFTP job, not by the source scheduler.');
    const { transport, remotePath } = await this.open(ctx);
    const skipped: string[] = [];
    try {
      let entries: SftpEntry[];
      try {
        entries = await transport.list(remotePath);
      } catch (err) {
        throw classifySftpError(err, `SFTP ${String(ctx.config.host)}`);
      }
      const format = ctx.mapping?.format ?? 'csv';
      const pattern = ctx.config.filePattern && isSafeRegex(String(ctx.config.filePattern)) ? new RegExp(String(ctx.config.filePattern)) : new RegExp(`\\.${format}$`, 'i');
      const limit = Number(ctx.config.maxFilesPerRun ?? 100);
      const maxFileBytes = Number(ctx.config.maxFileMB ?? SFTP_DEFAULT_MAX_FILE_MB) * 1024 * 1024;
      const archive = ctx.config.archive !== false;
      const archiveBase = String(ctx.config.archiveBase ?? '').replace(/\/+$/, '') || remotePath.replace(/\/[^/]+$/, '') || '';
      const files = entries.filter((e) => e.type === '-' && pattern.test(e.name)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, limit);

      for (const file of files) {
        if (TEST_FILENAME.test(file.name)) {
          // a file named *_TEST is never treated as real reading data (the incident guard of the legacy path applies to every SFTP source)
          skipped.push(`${file.name}: a _TEST file is never ingested`);
          continue;
        }
        const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
        if (file.size > maxFileBytes) {
          // never downloaded (the whole file would be held in memory): it stays where it is, and is named on the run until someone deals with it
          skipped.push(`${file.name}: ${megabytes(file.size)} is over the ${megabytes(maxFileBytes)} limit — not downloaded`);
          continue;
        }
        let content: Buffer;
        try {
          content = await transport.get(`${remotePath}/${file.name}`);
        } catch (err) {
          throw classifySftpError(err, `SFTP download of ${file.name}`);
        }
        if (content.length > maxFileBytes) {
          // the server listed a smaller size than it delivered
          skipped.push(`${file.name}: ${megabytes(content.length)} is over the ${megabytes(maxFileBytes)} limit — not processed`);
          continue;
        }
        const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
        const outcome = await handle({
          batchKey: file.name,
          content,
          contentType: CONTENT_TYPES[extension] ?? 'application/octet-stream',
          fileName: file.name,
          receivedAt: ctx.now(),
          sourceRefs: { transport: 'sftp', remotePath, size: String(file.size), sha256: createHash('sha256').update(content).digest('hex') },
        });
        if (archive) await this.move(transport, remotePath, archiveBase, file.name, outcome.status, ctx.now());
      }
      return { skipped };
    } finally {
      await transport.end().catch(() => undefined);
    }
  }

  private async move(transport: SftpTransport, remotePath: string, archiveBase: string, name: string, bucket: 'processed' | 'failed' | 'duplicate', now: Date): Promise<void> {
    const day = [String(now.getFullYear()), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('/');
    const destination = `${archiveBase}/${bucket}/${day}`;
    try {
      await transport.mkdir(destination);
      await transport.rename(`${remotePath}/${name}`, `${destination}/${name}`);
    } catch (err) {
      // the batch is already stored and processed; a failed move only means it is looked at again next time (and found to be a duplicate)
      this.logger.warn(`Could not move ${name} to ${bucket}/: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
