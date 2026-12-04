import {
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  legacyWebhookSignature,
  parseWebhookTimestamp,
  verifyWebhookSignature,
  webhookSignature,
  webhookToleranceSeconds,
} from './webhook-signature.util';

const SECRET = 'whsec_unit_test_only';
const BODY = Buffer.from('{"id":"p-1","fields":{"name":"Tower"}}');
const NOW = new Date('2026-11-29T10:00:00.000Z');
const seconds = (date: Date): string => String(Math.floor(date.getTime() / 1000));

describe('webhook signature (version 2)', () => {
  it('covers the timestamp, the event id and the exact bytes: changing any one of them changes the signature', () => {
    const base = webhookSignature(SECRET, '1795860000', 'evt-1', BODY);
    expect(webhookSignature(SECRET, '1795860001', 'evt-1', BODY)).not.toBe(base);
    expect(webhookSignature(SECRET, '1795860000', 'evt-2', BODY)).not.toBe(base);
    expect(webhookSignature(SECRET, '1795860000', 'evt-1', Buffer.from('{"id":"p-1"}'))).not.toBe(base);
    expect(webhookSignature('another-secret', '1795860000', 'evt-1', BODY)).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it('cannot be confused across fields: shifting a character between the event id and the body changes it', () => {
    expect(webhookSignature(SECRET, '1', 'a.b', Buffer.from('c'))).not.toBe(webhookSignature(SECRET, '1', 'a', Buffer.from('b.c')));
    expect(webhookSignature(SECRET, '1.a', 'b', Buffer.from('c'))).not.toBe(webhookSignature(SECRET, '1', 'a.b', Buffer.from('c')));
  });

  it('is not the legacy signature', () => {
    expect(webhookSignature(SECRET, seconds(NOW), 'evt-1', BODY)).not.toBe(legacyWebhookSignature(SECRET, BODY));
  });
});

describe('parseWebhookTimestamp', () => {
  it('reads Unix seconds, Unix milliseconds and ISO 8601 — nothing else', () => {
    expect(parseWebhookTimestamp('1795860000')?.toISOString()).toBe('2026-11-28T10:00:00.000Z');
    expect(parseWebhookTimestamp('1795860000000')?.toISOString()).toBe('2026-11-28T10:00:00.000Z');
    expect(parseWebhookTimestamp('2026-11-29T10:00:00Z')?.toISOString()).toBe('2026-11-29T10:00:00.000Z');
    expect(parseWebhookTimestamp(' 1795860000 ')?.getTime()).toBe(1795860000000);
    for (const bad of ['', 'now', '12345', '17958600000', '2026-11-29', '2026-13-99T00:00:00Z', '1.7958e9']) expect(parseWebhookTimestamp(bad)).toBeNull();
  });
});

describe('webhookToleranceSeconds', () => {
  it('is five minutes unless a sensible number is configured (30 seconds to an hour)', () => {
    expect(webhookToleranceSeconds({})).toBe(DEFAULT_WEBHOOK_TOLERANCE_SECONDS);
    expect(webhookToleranceSeconds({ WEBHOOK_TOLERANCE_SECONDS: '900' })).toBe(900);
    for (const bad of ['5', '99999', 'abc', '12.5', '']) expect(webhookToleranceSeconds({ WEBHOOK_TOLERANCE_SECONDS: bad })).toBe(DEFAULT_WEBHOOK_TOLERANCE_SECONDS);
  });
});

describe('verifyWebhookSignature', () => {
  const sign = (timestamp: string, eventId = 'evt-1') => webhookSignature(SECRET, timestamp, eventId, BODY);
  const verify = (over: Partial<Parameters<typeof verifyWebhookSignature>[0]> = {}) =>
    verifyWebhookSignature({ secret: SECRET, signatureHeader: sign(seconds(NOW)), eventId: 'evt-1', rawBody: BODY, timestampHeader: seconds(NOW), now: NOW, ...over });

  it('accepts a correct version-2 delivery, with or without the sha256= prefix, and returns the sender’s time', () => {
    const ok = verify();
    expect(ok).toEqual({ ok: true, version: 'v2', timestamp: new Date(NOW.getTime()) });
    expect(verify({ signatureHeader: `sha256=${sign(seconds(NOW))}` }).ok).toBe(true);
    expect(verify({ signatureHeader: `SHA256=${sign(seconds(NOW)).toUpperCase()}` }).ok).toBe(true);
  });

  it.each([
    ['a wrong secret', { secret: 'nope' }, 'bad_signature'],
    ['another event id', { eventId: 'evt-2' }, 'bad_signature'],
    ['another body', { rawBody: Buffer.from('{}') }, 'bad_signature'],
    ['a signature that is not hex', { signatureHeader: 'zzzz' }, 'bad_signature'],
    ['an empty signature', { signatureHeader: '' }, 'bad_signature'],
    ['a signature of the wrong length', { signatureHeader: 'abcd' }, 'bad_signature'],
    ['a timestamp that is not one', { timestampHeader: 'tomorrow' }, 'bad_timestamp'],
  ])('rejects %s', (_name, over, reason) => {
    expect(verify(over)).toEqual({ ok: false, reason });
  });

  it('rejects a genuine signature outside the window — in the past and in the future — but not at the edge', () => {
    const tooOld = seconds(new Date(NOW.getTime() - (DEFAULT_WEBHOOK_TOLERANCE_SECONDS + 1) * 1000));
    const tooNew = seconds(new Date(NOW.getTime() + (DEFAULT_WEBHOOK_TOLERANCE_SECONDS + 1) * 1000));
    const edge = seconds(new Date(NOW.getTime() - DEFAULT_WEBHOOK_TOLERANCE_SECONDS * 1000));
    expect(verify({ timestampHeader: tooOld, signatureHeader: sign(tooOld) })).toEqual({ ok: false, reason: 'stale_timestamp' });
    expect(verify({ timestampHeader: tooNew, signatureHeader: sign(tooNew) })).toEqual({ ok: false, reason: 'stale_timestamp' });
    expect(verify({ timestampHeader: edge, signatureHeader: sign(edge) }).ok).toBe(true);
  });

  it('checks the signature before the window, so a forged stale delivery says "bad_signature", not that it was genuine', () => {
    const tooOld = seconds(new Date(NOW.getTime() - 3600 * 1000));
    expect(verify({ timestampHeader: tooOld, signatureHeader: 'deadbeef' })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('honours a configured tolerance', () => {
    const tenMinutesAgo = seconds(new Date(NOW.getTime() - 600 * 1000));
    expect(verify({ timestampHeader: tenMinutesAgo, signatureHeader: sign(tenMinutesAgo), toleranceSeconds: 900 }).ok).toBe(true);
    expect(verify({ timestampHeader: tenMinutesAgo, signatureHeader: sign(tenMinutesAgo), toleranceSeconds: 300 }).ok).toBe(false);
  });

  describe('a delivery with no timestamp (the legacy signature)', () => {
    const legacy = { timestampHeader: undefined, signatureHeader: legacyWebhookSignature(SECRET, BODY) };

    it('is refused by default', () => {
      expect(verify(legacy)).toEqual({ ok: false, reason: 'legacy_refused' });
      expect(verify({ ...legacy, timestampHeader: '' })).toEqual({ ok: false, reason: 'legacy_refused' });
    });

    it('is accepted only when explicitly allowed, and still needs the right signature', () => {
      expect(verify({ ...legacy, allowLegacy: true })).toEqual({ ok: true, version: 'legacy', timestamp: null });
      expect(verify({ ...legacy, allowLegacy: true, signatureHeader: 'abcd' })).toEqual({ ok: false, reason: 'bad_signature' });
      expect(verify({ ...legacy, allowLegacy: true, rawBody: Buffer.from('{}') })).toEqual({ ok: false, reason: 'bad_signature' });
    });

    it('can never be used to dodge the timestamp: a version-2 signature without its timestamp does not verify as legacy', () => {
      expect(verify({ timestampHeader: undefined, allowLegacy: true, signatureHeader: sign(seconds(NOW)) }).ok).toBe(false);
    });
  });
});
