import { BadRequestException, ServiceUnavailableException, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { createHmac } from 'crypto';
import { encryptSecret } from '../../common/utils/encryption.util';
import { PausedReason, ScheduleType, SourceHealth } from '../reading-ingestion/reading-source.constants';
import { WebhookReadingAdapter } from './adapters/webhook.adapter';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { PUSH_REFUSAL, ReadingPushService } from './reading-push.service';

const SECRET = 'a'.repeat(64);
const sign = (body: Buffer, secret = SECRET) => createHmac('sha256', secret).update(body).digest('hex');
const BODY = Buffer.from(JSON.stringify({ readings: [{ meter: 'M-1', date: '2026-11-10', kwh: 5, unit: 'kWh' }] }));

describe('ReadingPushService (the public webhook: authenticate first, reveal nothing, then process like any other source)', () => {
  let source: Record<string, unknown>;
  let others: Record<string, Record<string, unknown>>;
  let updates: Array<Record<string, unknown>>;
  let queries: number;
  let pipelineResult: Record<string, unknown> | Error;
  let service: ReadingPushService;
  let processBatch: jest.Mock;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });

  beforeEach(() => {
    source = {
      id: 5, code: 'hook-1', name: 'Hook', adapterKey: 'webhook', isLegacy: false, enabled: true, paused: false, pausedReason: null, config: {}, authConfigEncrypted: null, webhookSecretEncrypted: encryptSecret(SECRET),
      mapping: null, timezone: 'Asia/Dubai', networkAllowlist: null, checkpoint: null, healthStatus: SourceHealth.IDLE, lastAttemptAt: null, lastSuccessAt: null, lastFailureAt: null, lastError: null, lastMessageAt: null,
      consecutiveFailures: 0, scheduleType: ScheduleType.PUSH, scheduleValue: null, retryPolicy: null, breakerThreshold: 5, expectation: null, nextRunAt: null,
    };
    others = {
      'legacy-sftp': { ...source, id: 1, code: 'legacy-sftp', adapterKey: 'webhook', isLegacy: true },
      'puller-1': { ...source, id: 6, code: 'puller-1', adapterKey: 'rest_pull' },
      'broken-1': { ...source, id: 7, code: 'broken-1', webhookSecretEncrypted: 'not-a-valid-ciphertext' },
    };
    updates = [];
    queries = 0;
    pipelineResult = { kind: 'processed', payloadId: 11, rowsReceived: 3, readingsInserted: 2, readingsDuplicate: 0, readingsConflict: 1, rowsRejected: 0, anomaly: 0 };
    processBatch = jest.fn(async () => {
      if (pipelineResult instanceof Error) throw pipelineResult;
      return pipelineResult;
    });
    const sourcesRepo = {
      createQueryBuilder: () => ({
        addSelect: () => ({
          where: (_sql: string, params: { code: string }) => ({
            getOne: async () => {
              queries += 1;
              return params.code === source.code ? source : (others[params.code] ?? null);
            },
          }),
        }),
      }),
      findOne: jest.fn(async ({ where }: { where: { code: string } }) => {
        queries += 1;
        return where.code === source.code ? source : (others[where.code] ?? null);
      }),
      update: jest.fn(async (_id: number, patch: Record<string, unknown>) => void updates.push(patch)),
    };
    const registry = new ReadingSourceAdapterRegistry([new WebhookReadingAdapter(), { key: 'rest_pull', mode: 'pull' } as never]);
    service = new ReadingPushService(sourcesRepo as never, registry, { processBatch } as never);
  });

  const deliver = (code = 'hook-1', body = BODY, headers: Record<string, string | undefined> = {}) =>
    service.receive(code, body, { 'x-signature': sign(body), 'x-event-id': 'evt-1', 'content-type': 'application/json', ...headers });

  describe('bodyLimitFor (how much the body reader may buffer before the sender has been authenticated)', () => {
    beforeEach(() => jest.useFakeTimers({ now: new Date('2026-11-20T10:00:00.000Z') }));
    afterEach(() => jest.useRealTimers());

    it('is the size the source accepts — its own limit, the default otherwise — and never more than the server ceiling', async () => {
      expect(await service.bodyLimitFor('hook-1')).toBe(1024 * 1024); // the default of a webhook source
      jest.setSystemTime(new Date('2026-11-20T10:02:00.000Z')); // past the short memory
      source.config = { maxBodyKB: 64 };
      expect(await service.bodyLimitFor('hook-1')).toBe(64 * 1024);
      jest.setSystemTime(new Date('2026-11-20T10:04:00.000Z'));
      source.config = { maxBodyKB: 999_999 }; // not something validation lets through, but the reader must not trust it
      expect(await service.bodyLimitFor('hook-1')).toBe(5 * 1024 * 1024);
      jest.setSystemTime(new Date('2026-11-20T10:06:00.000Z'));
      source.config = { maxBodyKB: 'lots' };
      expect(await service.bodyLimitFor('hook-1')).toBe(1024 * 1024);
    });

    it('is null — read nothing — for a code that is not a push source: unknown, malformed, the legacy source, a pull source', async () => {
      for (const code of ['nobody', 'legacy-sftp', 'puller-1']) expect(await service.bodyLimitFor(code)).toBeNull();
      const before = queries;
      for (const code of ['', 'UPPER', 'a', '../etc', 'x'.repeat(80)]) expect(await service.bodyLimitFor(code)).toBeNull();
      expect(queries).toBe(before); // a malformed code never reaches the database
    });

    it('asks the database once for a code for a while — a flood of requests (or of random codes) costs no query each — and an unknown code is forgotten sooner than a known one', async () => {
      await service.bodyLimitFor('hook-1');
      await service.bodyLimitFor('nobody');
      const first = queries;
      for (let i = 0; i < 20; i += 1) {
        await service.bodyLimitFor('hook-1');
        await service.bodyLimitFor('nobody');
      }
      expect(queries).toBe(first);
      jest.setSystemTime(new Date('2026-11-20T10:00:06.000Z')); // 6 s: "unknown" is asked again (the source may have been created a moment ago), "known" is not
      await service.bodyLimitFor('hook-1');
      await service.bodyLimitFor('nobody');
      expect(queries).toBe(first + 1);
      others.nobody = { ...source, id: 9, code: 'nobody' };
      jest.setSystemTime(new Date('2026-11-20T10:00:12.000Z'));
      expect(await service.bodyLimitFor('nobody')).toBe(1024 * 1024);
    });
  });

  it('a signed delivery becomes a batch of the source and goes through the shared pipeline (no run record: pushes have none)', async () => {
    const receipt = await deliver();
    expect(receipt).toEqual({ status: 'processed', batchId: 11, rowsReceived: 3, readingsInserted: 2, readingsDuplicate: 0, readingsConflict: 1, rowsRejected: 0 });
    const [passedSource, run, batch] = processBatch.mock.calls[0];
    expect(passedSource).toBe(source);
    expect(run).toBeNull();
    expect(batch).toMatchObject({ batchKey: 'evt-1', externalEventId: 'evt-1', contentType: 'application/json' });
    expect(Buffer.compare(batch.content, BODY)).toBe(0);
  });

  it('the delivery is the source\'s heartbeat: it sets the last message time and clears the failure streak', async () => {
    source.consecutiveFailures = 2;
    source.lastError = 'earlier';
    await deliver();
    expect(updates[0]).toMatchObject({ consecutiveFailures: 0, lastError: null, healthStatus: SourceHealth.HEALTHY });
    expect(updates[0].lastMessageAt).toBeInstanceOf(Date);
    expect(updates[0].lastSuccessAt).toBeInstanceOf(Date);
  });

  it('a re-delivery is reported as a duplicate and is still a successful delivery', async () => {
    pipelineResult = { kind: 'duplicate', payloadId: 11, rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, rowsRejected: 0 };
    expect((await deliver()).status).toBe('duplicate');
    expect(updates[0]).toMatchObject({ consecutiveFailures: 0 });
  });

  it('a batch that cannot be processed answers 422 and counts as a failed delivery (degraded, never paused)', async () => {
    pipelineResult = { kind: 'failed', payloadId: 11, rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, rowsRejected: 0, message: 'The payload holds no readings.' };
    await expect(deliver()).rejects.toThrow(UnprocessableEntityException);
    expect(updates[0]).toMatchObject({ consecutiveFailures: 1, lastError: 'The payload holds no readings.', healthStatus: SourceHealth.DEGRADED });
    for (let i = 0; i < 9; i += 1) await deliver().catch(() => undefined);
    // ten bad deliveries in a row, past the breaker threshold (5): a push source is never paused by them
    expect(source.consecutiveFailures).toBe(10);
    expect(source.paused).toBe(false);
    expect(updates.every((u) => !('paused' in u))).toBe(true);
  });

  it('a delivery whose bytes are still being processed by another delivery answers 503 (retry later) — never "duplicate", and it is not a failure of the source', async () => {
    pipelineResult = { kind: 'failed', retryable: true, payloadId: 11, rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, rowsRejected: 0, message: 'Another delivery of these bytes is being processed — try again shortly.' };
    await expect(deliver()).rejects.toThrow(ServiceUnavailableException);
    expect(updates).toEqual([]); // the health of the source is untouched
  });

  it('an event id reused with different content is a 422 that names the problem (and counts as a failed delivery)', async () => {
    pipelineResult = { kind: 'failed', payloadId: 11, rowsReceived: 0, readingsInserted: 0, readingsDuplicate: 0, readingsConflict: 0, rowsRejected: 0, message: 'This event id was already received with different content. Send the corrected content under a new event id.' };
    await expect(deliver()).rejects.toThrow(/different content/);
    expect(updates[0]).toMatchObject({ consecutiveFailures: 1 });
  });

  it('an unexpected processing error is rethrown (the sender retries) and recorded', async () => {
    pipelineResult = new Error('database is down');
    await expect(deliver()).rejects.toThrow('database is down');
    expect(updates[0]).toMatchObject({ consecutiveFailures: 1, lastError: 'database is down' });
  });

  describe('what an unauthenticated caller can learn: nothing', () => {
    const refusal = async (promise: Promise<unknown>) => {
      const err = await promise.then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(UnauthorizedException);
      expect((err as UnauthorizedException).message).toBe(PUSH_REFUSAL);
    };

    it('an unknown source, a malformed code, the legacy source and a pull source are refused identically', async () => {
      await refusal(deliver('no-such-source'));
      await refusal(deliver('NOT A CODE!'));
      await refusal(deliver('legacy-sftp'));
      await refusal(deliver('puller-1'));
      expect(queries).toBe(3); // the malformed code never reaches the database
      expect(processBatch).not.toHaveBeenCalled();
    });

    it('a wrong signature, a missing signature and a signature of another body are refused identically', async () => {
      await refusal(deliver('hook-1', BODY, { 'x-signature': 'f'.repeat(64) }));
      await refusal(deliver('hook-1', BODY, { 'x-signature': undefined }));
      await refusal(deliver('hook-1', BODY, { 'x-signature': sign(Buffer.from('another body')) }));
      await refusal(deliver('hook-1', BODY, { 'x-signature': 'not hex' }));
      expect(processBatch).not.toHaveBeenCalled();
    });

    it('a source whose secret cannot be read refuses like any other failure (and is logged, not reported)', async () => {
      await refusal(deliver('broken-1'));
    });

    it('a source with no webhook secret yet refuses everyone', async () => {
      source.webhookSecretEncrypted = null;
      await refusal(deliver());
    });
  });

  describe('state is revealed only AFTER the sender proved itself', () => {
    it('a disabled source answers 503 to a verified sender — and 401 to anyone else', async () => {
      source.enabled = false;
      await expect(deliver()).rejects.toThrow(ServiceUnavailableException);
      await expect(deliver('hook-1', BODY, { 'x-signature': 'f'.repeat(64) })).rejects.toThrow(UnauthorizedException);
      expect(processBatch).not.toHaveBeenCalled();
    });

    it('a paused source answers 503 to a verified sender (it should retry later)', async () => {
      source.paused = true;
      source.pausedReason = PausedReason.MANUAL;
      await expect(deliver()).rejects.toThrow(ServiceUnavailableException);
      expect(processBatch).not.toHaveBeenCalled();
    });

    it('a problem with the request itself (no event id) is a 400 — only for a verified sender', async () => {
      await expect(deliver('hook-1', BODY, { 'x-event-id': undefined })).rejects.toThrow(BadRequestException);
      await expect(deliver('hook-1', Buffer.alloc(0), { 'x-signature': sign(Buffer.alloc(0)) })).rejects.toThrow(BadRequestException);
    });
  });

  it('observing the delivery can never fail it (a health write that throws is swallowed)', async () => {
    const failing = new ReadingPushService(
      { createQueryBuilder: () => ({ addSelect: () => ({ where: () => ({ getOne: async () => source }) }) }), update: jest.fn(async () => { throw new Error('write failed'); }) } as never,
      new ReadingSourceAdapterRegistry([new WebhookReadingAdapter()]),
      { processBatch } as never,
    );
    await expect(failing.receive('hook-1', BODY, { 'x-signature': sign(BODY), 'x-event-id': 'evt-9' })).resolves.toMatchObject({ status: 'processed' });
  });
});
