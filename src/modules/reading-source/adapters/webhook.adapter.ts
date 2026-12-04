import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { ADAPTER_KEYS } from '../../reading-ingestion/reading-source.constants';
import { RawBatch } from '../../reading-ingestion/raw-payload.service';
import { AdapterDescriptor, AdapterError, ConfigIssue, ConnectionTestResult, PushInput, ReadingSourceAdapter, SourceContext } from './reading-source-adapter.interface';

export const WEBHOOK_DEFAULT_MAX_BODY_KB = 1024;
export const WEBHOOK_MAX_BODY_KB = 5120;
const DEFAULT_TOLERANCE_SECONDS = 300;

function signaturesMatch(expectedHex: string, providedHex: string): boolean {
  const expected = Buffer.from(expectedHex, 'hex');
  const provided = Buffer.from(providedHex, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

/**
 * Receives readings PUSHED to CCB (`POST /api/v1/reading-ingest/<source code>`). The sender proves itself with an HMAC-SHA256 of the exact request bytes
 * (`X-Signature`, hex, optionally `sha256=`-prefixed) made with the secret CCB generated for this source; an `X-Event-Id` makes a re-delivery idempotent (the same
 * event is processed once); an optional `X-Timestamp` bounds replay. The body is size-limited. Every way of failing to authenticate looks the same to the caller.
 * The signature scheme is plain HMAC: a sender that signs differently is not supported by this adapter and would need its own.
 */
@Injectable()
export class WebhookReadingAdapter implements ReadingSourceAdapter {
  readonly key = ADAPTER_KEYS.WEBHOOK;
  readonly mode = 'push' as const;

  describe(): AdapterDescriptor {
    return {
      key: this.key,
      label: 'Webhook (push)',
      description: 'The source POSTs readings to a CCB address. Requests are authenticated by an HMAC-SHA256 signature over the body with a secret CCB generates for this source.',
      mode: this.mode,
      supportedFormats: ['json', 'xml', 'csv'],
      configFields: [
        { name: 'requireEventId', advanced: true, label: 'Require an event id (X-Event-Id) — makes re-deliveries idempotent', type: 'boolean', default: true },
        { name: 'requireTimestamp', advanced: true, label: 'Require a fresh timestamp (X-Timestamp) — blocks replays', type: 'boolean', default: false },
        { name: 'toleranceSeconds', advanced: true, showWhen: { field: 'requireTimestamp', equals: true }, label: 'Timestamp tolerance (seconds)', type: 'number', default: DEFAULT_TOLERANCE_SECONDS },
        { name: 'maxBodyKB', advanced: true, label: 'Largest request body (KB)', type: 'number', default: WEBHOOK_DEFAULT_MAX_BODY_KB },
      ],
      secretFields: [],
      capabilities: { checkpoint: false, acknowledge: false, expectedDeliveries: true, testConnection: true },
      usesNetwork: false,
    };
  }

  validateConfig(config: Record<string, unknown>): ConfigIssue[] {
    const issues: ConfigIssue[] = [];
    for (const key of ['requireEventId', 'requireTimestamp'] as const) if (config[key] !== undefined && typeof config[key] !== 'boolean') issues.push({ path: key, message: `${key} must be true or false.` });
    if (config.toleranceSeconds !== undefined && (!Number.isInteger(config.toleranceSeconds) || (config.toleranceSeconds as number) < 30 || (config.toleranceSeconds as number) > 3600)) issues.push({ path: 'toleranceSeconds', message: 'The tolerance must be 30-3600 seconds.' });
    if (config.maxBodyKB !== undefined && (!Number.isInteger(config.maxBodyKB) || (config.maxBodyKB as number) < 1 || (config.maxBodyKB as number) > WEBHOOK_MAX_BODY_KB)) issues.push({ path: 'maxBodyKB', message: `The body limit must be 1-${WEBHOOK_MAX_BODY_KB} KB.` });
    return issues;
  }

  async testConnection(ctx: SourceContext): Promise<ConnectionTestResult> {
    const ready = typeof ctx.auth.webhookSecret === 'string' && ctx.auth.webhookSecret.length > 0;
    return {
      ok: ready,
      message: ready ? `Ready: the sender POSTs signed requests to /api/v1/reading-ingest/${ctx.source.code}.` : 'No webhook secret has been generated for this source yet — generate one and give it to the sender.',
      latencyMs: 0,
    };
  }

  maxBodyBytes(config: Record<string, unknown>): number {
    const kb = Number(config.maxBodyKB ?? WEBHOOK_DEFAULT_MAX_BODY_KB);
    return Math.min(WEBHOOK_MAX_BODY_KB, Number.isFinite(kb) && kb > 0 ? kb : WEBHOOK_DEFAULT_MAX_BODY_KB) * 1024;
  }

  receive(ctx: SourceContext, input: PushInput): RawBatch {
    const secret = typeof ctx.auth.webhookSecret === 'string' ? ctx.auth.webhookSecret : '';
    const signature = input.headers['x-signature'];
    // ONE identical refusal whatever is wrong with the credentials (no oracle for which part failed)
    const refuse = () => new AdapterError('auth', 'Unable to process this request.');
    if (!secret || !signature) throw refuse();
    const provided = signature.replace(/^sha256=/i, '').trim();
    if (!/^[0-9a-fA-F]{64}$/.test(provided) || !signaturesMatch(createHmac('sha256', secret).update(input.rawBody).digest('hex'), provided.toLowerCase())) throw refuse();

    if (ctx.config.requireTimestamp === true) {
      const raw = input.headers['x-timestamp'];
      const parsed = raw && /^\d{9,13}$/.test(raw) ? (raw.length > 11 ? Number(raw) : Number(raw) * 1000) : raw ? Date.parse(raw) : NaN;
      const tolerance = Number(ctx.config.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS) * 1000;
      if (Number.isNaN(parsed) || Math.abs(ctx.now().getTime() - parsed) > tolerance) throw refuse();
    }

    const maxBytes = this.maxBodyBytes(ctx.config);
    if (input.rawBody.length === 0) throw new AdapterError('permanent', 'The request body is empty.');
    if (input.rawBody.length > maxBytes) throw new AdapterError('permanent', 'The request body is too large.');

    const eventId = input.headers['x-event-id']?.trim() || null;
    if (!eventId && ctx.config.requireEventId !== false) throw new AdapterError('permanent', 'The X-Event-Id header is required (it makes a re-delivery idempotent).');
    return {
      batchKey: eventId ?? `push ${ctx.now().toISOString()}`,
      content: input.rawBody,
      contentType: (input.headers['content-type'] ?? 'application/json').split(';')[0].trim(),
      fileName: null,
      receivedAt: ctx.now(),
      externalEventId: eventId ? eventId.slice(0, 190) : null,
      sourceRefs: { transport: 'webhook', ...(eventId ? { eventId: eventId.slice(0, 190) } : {}) },
    };
  }
}
