import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { createReadStream } from 'fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'fs/promises';
import { dirname, join, resolve, sep } from 'path';

/** Durable storage of the raw bytes a source delivered (decision D4). The reference it returns is relative to the storage root, so the same contract fits a
 *  mounted share or an object store behind another implementation. */
export interface RawPayloadStorage {
  readonly kind: string;
  put(input: { sourceCode: string; content: Buffer; hash: string; extension: string; receivedAt: Date }): Promise<{ ref: string }>;
  read(ref: string): Promise<Buffer>;
  openStream(ref: string): NodeJS.ReadableStream;
  exists(ref: string): Promise<boolean>;
  delete(ref: string): Promise<boolean>;
}

export const RAW_PAYLOAD_STORAGE = Symbol('RAW_PAYLOAD_STORAGE');

const SAFE_SEGMENT = /[^a-z0-9_-]/gi;
const SAFE_EXTENSION = /^[a-z0-9]{1,8}$/i;

/** Raw payloads on the server's file system, under READING_RAW_STORAGE_DIR (default `<working directory>/storage/reading-raw`):
 *  `<source code>/<yyyy>/<mm>/<dd>/<sha256>.<ext>`. Writes are atomic (temp file, then rename), and a name is its content hash, so a re-delivery is a no-op. */
@Injectable()
export class FileSystemRawPayloadStorage implements RawPayloadStorage {
  readonly kind = 'filesystem';
  private readonly logger = new Logger(FileSystemRawPayloadStorage.name);

  constructor(private readonly config: ConfigService) {}

  get root(): string {
    return resolve(this.config.get<string>('READING_RAW_STORAGE_DIR')?.trim() || join(process.cwd(), 'storage', 'reading-raw'));
  }

  /** Resolves a stored reference to an absolute path and refuses anything that would leave the storage root. */
  private pathOf(ref: string): string {
    if (!ref || ref.includes('\0')) throw new Error('Invalid raw payload reference.');
    const absolute = resolve(this.root, ...ref.split('/'));
    if (absolute !== this.root && !absolute.startsWith(this.root + sep)) throw new Error('Raw payload reference escapes the storage root.');
    return absolute;
  }

  async put(input: { sourceCode: string; content: Buffer; hash: string; extension: string; receivedAt: Date }): Promise<{ ref: string }> {
    const day = input.receivedAt.toISOString().slice(0, 10).split('-');
    const extension = SAFE_EXTENSION.test(input.extension) ? input.extension.toLowerCase() : 'bin';
    const ref = [input.sourceCode.replace(SAFE_SEGMENT, '_').slice(0, 50) || 'source', ...day, `${input.hash}.${extension}`].join('/');
    const target = this.pathOf(ref);
    try {
      await stat(target);
      return { ref }; // the same bytes are already stored
    } catch {
      /* not there yet */
    }
    await mkdir(dirname(target), { recursive: true });
    // a temp name of its own for every write: two deliveries of the same bytes at the same moment must not share one (the second rename would find nothing to rename)
    const temp = `${target}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    await writeFile(temp, input.content);
    try {
      await rename(temp, target);
    } catch (err) {
      await unlink(temp).catch(() => undefined);
      // another delivery of the same bytes got there first: a name is its content hash, so the file that is there is this one
      if (await stat(target).then(() => true, () => false)) return { ref };
      throw err;
    }
    return { ref };
  }

  read(ref: string): Promise<Buffer> {
    return readFile(this.pathOf(ref));
  }

  openStream(ref: string): NodeJS.ReadableStream {
    return createReadStream(this.pathOf(ref));
  }

  async exists(ref: string): Promise<boolean> {
    try {
      await stat(this.pathOf(ref));
      return true;
    } catch {
      return false;
    }
  }

  async delete(ref: string): Promise<boolean> {
    try {
      await unlink(this.pathOf(ref));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
      this.logger.warn(`Could not delete raw payload ${ref}: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }
}
