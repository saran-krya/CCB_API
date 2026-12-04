import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { FileSystemRawPayloadStorage } from './raw-payload-storage.service';

/**
 * The same bytes delivered more than once at the same moment (a sender that retries while its first attempt is still running, an overlapping pull) are stored ONCE and every delivery is told so:
 * they used to share one temp-file name, so all but the first failed with "ENOENT … rename" and the sender received a 500 for what is only a duplicate.
 */
describe('FileSystemRawPayloadStorage — concurrent deliveries of the same bytes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccb-raw-storage-'));
  const storage = new FileSystemRawPayloadStorage({ get: () => dir } as never);
  const content = Buffer.from(JSON.stringify([{ meter: 'M-1', date: '2026-11-18', kwh: 100.5 }]));
  const hash = createHash('sha256').update(content).digest('hex');
  const input = { sourceCode: 'concurrent-source', content, hash, extension: 'json', receivedAt: new Date('2026-12-01T06:00:00Z') };

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('twenty simultaneous writes all succeed, give the same reference and leave one intact file and no temp file behind', async () => {
    const refs = await Promise.all(Array.from({ length: 20 }, () => storage.put(input)));
    expect(new Set(refs.map((r) => r.ref)).size).toBe(1);
    expect(refs[0].ref).toBe(`concurrent-source/2026/12/01/${hash}.json`);
    expect(await storage.read(refs[0].ref)).toEqual(content);
    const folder = join(dir, 'concurrent-source', '2026', '12', '01');
    expect(readdirSync(folder)).toEqual([`${hash}.json`]);
    expect(readFileSync(join(folder, `${hash}.json`))).toEqual(content);
  });

  it('a later delivery of the same bytes is a no-op', async () => {
    const again = await storage.put(input);
    expect(again.ref).toBe(`concurrent-source/2026/12/01/${hash}.json`);
  });

  it('different bytes are stored under their own name', async () => {
    const other = Buffer.from('[]');
    const otherHash = createHash('sha256').update(other).digest('hex');
    const stored = await storage.put({ ...input, content: other, hash: otherHash });
    expect(stored.ref).toBe(`concurrent-source/2026/12/01/${otherHash}.json`);
    expect(await storage.read(stored.ref)).toEqual(other);
  });
});
