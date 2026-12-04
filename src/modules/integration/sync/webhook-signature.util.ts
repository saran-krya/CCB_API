import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * How an inbound webhook delivery is authenticated — the whole of it, in one place, so it can be tested without a server.
 *
 * VERSION 2 (the default, and the only one accepted unless the legacy switch is on):
 *   X-Webhook-Event-Id:   the provider's own id of this delivery
 *   X-Webhook-Timestamp:  when the SENDER signed it (Unix seconds, Unix milliseconds or an ISO 8601 time)
 *   X-Signature:          hex (optionally `sha256=` in front) of HMAC-SHA256(secret, `${timestamp}\n${eventId}\n` + rawBody)   — a newline cannot occur in a header value, so the three parts cannot be confused
 * The signature covers the timestamp AND the event id as well as the exact bytes of the body. Why that matters:
 *   - an event id outside the signature lets whoever captured one delivery replay its body and signature under a NEW event id and beat the duplicate detection; inside it, a new id breaks the signature;
 *   - a timestamp inside the signature, checked against a short window, makes a captured delivery useless after minutes, not for ever.
 *
 * LEGACY (HMAC over the raw body only, no timestamp): accepted only while `WEBHOOK_ALLOW_LEGACY_SIGNATURE=true` is set, for a sender that cannot be upgraded yet. It has neither protection above, which is why it
 * is off by default. Every rejection looks the same from outside (the caller answers one 401); the `reason` here is for the log.
 */
export const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const MIN_TOLERANCE_SECONDS = 30;
const MAX_TOLERANCE_SECONDS = 3600;

export type WebhookRejection = 'bad_signature' | 'bad_timestamp' | 'stale_timestamp' | 'legacy_refused';
export type WebhookVerification = { ok: true; version: 'v2' | 'legacy'; timestamp: Date | null } | { ok: false; reason: WebhookRejection };

/** The version-2 signature of one delivery. Also what a sender computes (and what the tests sign with). */
export function webhookSignature(secret: string, timestamp: string, eventId: string, rawBody: Buffer): string {
  // A newline separates the two header fields from the body: it cannot appear in an HTTP header value, so no character can be moved between the event id and the body to forge another delivery.
  return createHmac('sha256', secret).update(`${timestamp}\n${eventId}\n`).update(rawBody).digest('hex');
}

/** The original signature: the raw body alone. */
export function legacyWebhookSignature(secret: string, rawBody: Buffer): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

/** The moment a timestamp header names: Unix seconds (10 digits), Unix milliseconds (13 digits) or an ISO 8601 time. Anything else is not a timestamp. */
export function parseWebhookTimestamp(raw: string): Date | null {
  const text = raw.trim();
  if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1000);
  if (/^\d{13}$/.test(text)) return new Date(Number(text));
  if (/^\d{4}-\d{2}-\d{2}T/.test(text) && !Number.isNaN(Date.parse(text))) return new Date(text);
  return null;
}

/** The accepted distance between the sender's clock and ours, in seconds: `WEBHOOK_TOLERANCE_SECONDS` when it is a sensible number, else five minutes. */
export function webhookToleranceSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.WEBHOOK_TOLERANCE_SECONDS);
  return Number.isInteger(value) && value >= MIN_TOLERANCE_SECONDS && value <= MAX_TOLERANCE_SECONDS ? value : DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
}

/** Constant-time comparison: a secret must never be discoverable by measuring how long a wrong signature takes to be rejected. */
function equalHex(expectedHex: string, providedHex: string): boolean {
  if (!/^[0-9a-f]*$/i.test(providedHex)) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const provided = Buffer.from(providedHex, 'hex');
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

export interface WebhookVerifyInput {
  secret: string;
  signatureHeader: string;
  eventId: string;
  rawBody: Buffer;
  timestampHeader?: string;
  now?: Date;
  toleranceSeconds?: number;
  allowLegacy?: boolean;
}

export function verifyWebhookSignature(input: WebhookVerifyInput): WebhookVerification {
  const provided = input.signatureHeader.replace(/^sha256=/i, '').trim();
  const now = input.now ?? new Date();

  if (input.timestampHeader === undefined || input.timestampHeader === '') {
    if (!input.allowLegacy) return { ok: false, reason: 'legacy_refused' };
    return equalHex(legacyWebhookSignature(input.secret, input.rawBody), provided) ? { ok: true, version: 'legacy', timestamp: null } : { ok: false, reason: 'bad_signature' };
  }

  const timestamp = parseWebhookTimestamp(input.timestampHeader);
  if (!timestamp) return { ok: false, reason: 'bad_timestamp' };
  // The signature is checked BEFORE the window, so a stale-but-genuine delivery and a forged one are rejected alike from outside; the reason is only for the log.
  if (!equalHex(webhookSignature(input.secret, input.timestampHeader.trim(), input.eventId, input.rawBody), provided)) return { ok: false, reason: 'bad_signature' };
  const toleranceMs = (input.toleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS) * 1000;
  if (Math.abs(now.getTime() - timestamp.getTime()) > toleranceMs) return { ok: false, reason: 'stale_timestamp' };
  return { ok: true, version: 'v2', timestamp };
}
