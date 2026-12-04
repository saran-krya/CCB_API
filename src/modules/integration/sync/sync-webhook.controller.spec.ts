import { BadRequestException, ConflictException, Logger, RawBodyRequest, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { createHash, createHmac } from 'node:crypto';
import { SyncWebhookController } from './sync-webhook.controller';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { WebhookEventStatus } from '../entities/webhook-event.entity';
import { encryptSecret } from '../../../common/utils/encryption.util';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { webhookSignature } from './webhook-signature.util';

/**
 * Phase 2's inbound webhook endpoint (see the controller's own doc comment for why it is `@Public()` —
 * HMAC signature verification instead of a bearer token/JWT check). `ENCRYPTION_KEY` is set/restored the
 * same way integration-source.service.spec.ts already does, for the same reason: `webhookSecretEncrypted`
 * is encrypted with the real `encryptSecret`/`decryptSecret` (AES-256-GCM) — deliberately NOT mocked here,
 * so the signature tests below exercise the real decrypt-then-HMAC path the controller actually runs in
 * production, not a stand-in for it.
 *
 * The controller is instantiated directly (`new SyncWebhookController(...)`), bypassing Nest's DI/HTTP
 * pipeline entirely — `handleWebhook` is a plain async method and is called as one.
 */
describe('SyncWebhookController — Phase 2 inbound webhook endpoint', () => {
  let sourcesRepo: { findOne: jest.Mock };
  let webhookEventsRepo: { findOne: jest.Mock; save: jest.Mock; create: jest.Mock };
  let orchestrator: { processWebhookEvent: jest.Mock };
  let controller: SyncWebhookController;
  let originalKey: string | undefined;

  const SOURCE_ID_PARAM = '42';
  const SOURCE_ID = 42;
  const ENTITY_TYPE = MappedEntityType.PROPERTY;
  const SECRET = 'whsec_test_only_1f8f7c3e9a';

  let originalLegacy: string | undefined;

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 3).toString('base64');
    // The tests of the original behaviour below sign the original way (the raw body alone), which is accepted only while this switch is on; the version-2 block at the end turns it off.
    originalLegacy = process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE;
    process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE = 'true';
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
    if (originalLegacy === undefined) delete process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE;
    else process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE = originalLegacy;
  });

  beforeEach(() => {
    sourcesRepo = { findOne: jest.fn() };
    webhookEventsRepo = {
      findOne: jest.fn(),
      // A bare `jest.fn()` resolves to `undefined`, which would make the controller's own
      // `let event = await this.webhookEvents.save(...)` produce `undefined` and crash on the very next
      // `event.status = ...` with a TypeError that has nothing to do with whatever a given test is actually
      // checking. Defaulted to "resolves with whatever was handed to it" — the same shape a real TypeORM
      // repository's `save` has for an entity that doesn't yet have an id — so every test below is actually
      // exercising the controller's own logic, not the mock's plumbing.
      save: jest.fn(async (entity) => entity),
      create: jest.fn((entity) => entity),
    };
    orchestrator = { processWebhookEvent: jest.fn() };
    controller = new SyncWebhookController(sourcesRepo as never, webhookEventsRepo as never, orchestrator as never, new ProviderProfileRegistry());
  });

  /** A real, correctly-encrypted source row — the only way to produce a genuine HMAC signature is to go
   *  through the real `encryptSecret`/`decryptSecret` round trip. */
  function enabledSource(secret: string, overrides: Record<string, unknown> = {}) {
    return {
      id: SOURCE_ID,
      enabled: true,
      supportedEntities: [ENTITY_TYPE],
      webhookSecretEncrypted: encryptSecret(secret),
      ...overrides,
    };
  }

  function sign(secret: string, rawBody: Buffer): string {
    return createHmac('sha256', secret).update(rawBody).digest('hex');
  }

  function buildSignedRequest(secret: string, payload: Record<string, unknown> = { foo: 'bar', n: 1 }) {
    const rawBody = Buffer.from(JSON.stringify(payload));
    return { payload, rawBody, signature: sign(secret, rawBody) };
  }

  function req(rawBody: Buffer): RawBodyRequest<Request> {
    return { rawBody } as unknown as RawBodyRequest<Request>;
  }

  describe('provider profiles — a source whose provider cannot run accepts no delivery', () => {
    it.each([
      ['a planned provider', 'salesforce_crm', null],
      ['an unknown provider', 'acme_pms', null],
      ['a profile version the registry does not hold', 'custom_pms', 9],
    ])('answers a correctly signed delivery for %s with the same uniform 401, stores no event and calls nothing', async (_label, providerKey, profileVersion) => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET, { providerKey, profileVersion }));

      const error = await controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-profile', signature, req(rawBody), payload).catch((e) => e);

      expect(error).toBeInstanceOf(UnauthorizedException);
      // the very answer of a source that does not exist or is disabled: a sender learns nothing about the source or its provider
      expect((error as UnauthorizedException).message).toBe('Unable to process this webhook.');
      expect((error as UnauthorizedException).getStatus()).toBe(401);
      expect(webhookEventsRepo.save).not.toHaveBeenCalled();
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
    });

    it('reads the provider of the source it is asked about', async () => {
      sourcesRepo.findOne.mockResolvedValue(null);
      await controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-1', 'deadbeef', req(Buffer.from('{}')), {}).catch(() => undefined);
      expect(sourcesRepo.findOne).toHaveBeenCalledWith(expect.objectContaining({ select: expect.objectContaining({ sourceType: true, providerKey: true, profileVersion: true }) }));
    });

    it.each([
      ['a system-category provider', { providerKey: 'custom_pms', profileVersion: 1 }],
      ['the default provider', { providerKey: 'generic_rest_api', profileVersion: null }],
      ['a source that predates provider profiles', { providerKey: null, profileVersion: null }],
    ])('still accepts a signed delivery for %s', async (_label, binding) => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET, binding));
      orchestrator.processWebhookEvent.mockResolvedValue({ id: 77 });

      await expect(controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-ok', signature, req(rawBody), payload)).resolves.toEqual({ status: 'processed', executionId: 77 });
      expect(orchestrator.processWebhookEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe('entity type validation', () => {
    it('throws BadRequestException for an entity type that is not a MappedEntityType value, and never even looks up the source', async () => {
      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, 'not-a-real-entity-type', 'evt-1', 'deadbeef', req(Buffer.from('{}')), {}),
      ).rejects.toThrow(BadRequestException);

      expect(sourcesRepo.findOne).not.toHaveBeenCalled();
    });
  });

  describe('required headers', () => {
    it('throws BadRequestException when X-Webhook-Event-Id is missing', async () => {
      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, undefined, 'deadbeef', req(Buffer.from('{}')), {}),
      ).rejects.toThrow(BadRequestException);

      expect(sourcesRepo.findOne).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when X-Signature is missing', async () => {
      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-1', undefined, req(Buffer.from('{}')), {}),
      ).rejects.toThrow(UnauthorizedException);

      expect(sourcesRepo.findOne).not.toHaveBeenCalled();
    });
  });

  describe('source lookup and authorization preconditions', () => {
    it('throws UnauthorizedException (not NotFoundException) when no source matches the id', async () => {
      sourcesRepo.findOne.mockResolvedValue(null);

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-1', 'deadbeef', req(Buffer.from('{}')), {}),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when the source is disabled', async () => {
      sourcesRepo.findOne.mockResolvedValue({ id: SOURCE_ID, enabled: false, webhookSecretEncrypted: encryptSecret(SECRET) });

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-1', 'deadbeef', req(Buffer.from('{}')), {}),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when the source has no webhook secret configured (null)', async () => {
      sourcesRepo.findOne.mockResolvedValue({ id: SOURCE_ID, enabled: true, webhookSecretEncrypted: null });

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-1', 'deadbeef', req(Buffer.from('{}')), {}),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('throws UnauthorizedException when the source has no webhook secret configured (undefined)', async () => {
      sourcesRepo.findOne.mockResolvedValue({ id: SOURCE_ID, enabled: true, webhookSecretEncrypted: undefined });

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-1', 'deadbeef', req(Buffer.from('{}')), {}),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('never distinguishes "no such source" / "disabled" / "unconfigured" / "bad signature" by status or message — closing the enumeration oracle', async () => {
      // Before this fix, a caller with no valid secret at all could still tell these four cases apart (a
      // 404 for "no such source", two differently-worded 401s, and a distinct 401 for a bad signature) --
      // enough to enumerate which source ids exist, which are enabled, and which are even webhook-capable,
      // all without ever knowing a real secret. Asserting every case collapses to the exact same
      // {status, message} is the actual regression test for that fix; asserting "throws UnauthorizedException"
      // alone (as the tests above do) would not have caught the original, now-fixed bug.
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      const wrongSignature = (signature[0] === '0' ? '1' : '0') + signature.slice(1);

      const scenarios: Array<[string, () => unknown, string]> = [
        ['no such source', () => sourcesRepo.findOne.mockResolvedValue(null), signature],
        ['disabled source', () => sourcesRepo.findOne.mockResolvedValue({ id: SOURCE_ID, enabled: false, webhookSecretEncrypted: encryptSecret(SECRET) }), signature],
        ['unconfigured source', () => sourcesRepo.findOne.mockResolvedValue({ id: SOURCE_ID, enabled: true, webhookSecretEncrypted: null }), signature],
        ['bad signature', () => sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET)), wrongSignature],
      ];

      const observed: Array<{ status: number; message: string }> = [];
      for (const [, setUp, sig] of scenarios) {
        setUp();
        try {
          await controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-oracle', sig, req(rawBody), payload);
          throw new Error('expected handleWebhook to reject');
        } catch (error) {
          expect(error).toBeInstanceOf(UnauthorizedException);
          const e = error as UnauthorizedException;
          observed.push({ status: e.getStatus(), message: e.message });
        }
      }

      expect(new Set(observed.map((o) => `${o.status}:${o.message}`)).size).toBe(1);
    });
  });

  describe('raw body availability — must fail closed, never re-serialize and verify against that', () => {
    it('rejects with UnauthorizedException and logs loudly when req.rawBody is missing, instead of falling back to JSON.stringify(payload)', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const payload = { foo: 'bar', n: 1 };
        // Deliberately signs the JSON.stringify(payload) bytes -- if the controller still had the old
        // fail-OPEN fallback (`req.rawBody ?? Buffer.from(JSON.stringify(payload))`), this exact signature
        // would VERIFY successfully despite rawBody being absent, silently proving the weaker guarantee is
        // back. The fix must reject this before ever reaching signature comparison at all.
        const rawBodyShapedSignature = sign(SECRET, Buffer.from(JSON.stringify(payload)));
        sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
        const reqWithoutRawBody = { rawBody: undefined } as unknown as RawBodyRequest<Request>;

        await expect(
          controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-no-rawbody', rawBodyShapedSignature, reqWithoutRawBody, payload),
        ).rejects.toThrow(UnauthorizedException);

        expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
        expect(webhookEventsRepo.findOne).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('HMAC signature verification — the core security boundary of this controller', () => {
    it('throws UnauthorizedException for a wrong signature (one hex character flipped) and NEVER calls orchestrator.processWebhookEvent', async () => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      const flippedChar = signature[0] === '0' ? '1' : '0';
      const wrongSignature = flippedChar + signature.slice(1);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-sig-wrong', wrongSignature, req(rawBody), payload),
      ).rejects.toThrow(UnauthorizedException);

      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
      // Fails fast: a bad signature must reject before even touching the duplicate-detection lookup.
      expect(webhookEventsRepo.findOne).not.toHaveBeenCalled();
    });

    it('throws UnauthorizedException when the signature was computed over a different payload than the one actually delivered', async () => {
      const payload = { foo: 'bar', n: 1 };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const signatureForADifferentPayload = sign(SECRET, Buffer.from(JSON.stringify({ foo: 'DIFFERENT', n: 999 })));
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-sig-wrong-2', signatureForADifferentPayload, req(rawBody), payload),
      ).rejects.toThrow(UnauthorizedException);

      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
    });

    it('succeeds (no signature-related rejection) when the signature is correct', async () => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
      webhookEventsRepo.findOne.mockResolvedValue(null);
      orchestrator.processWebhookEvent.mockResolvedValue({ id: 1 });

      const result = await controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-sig-ok', signature, req(rawBody), payload);

      expect(result.status).toBe('processed');
    });

    it.each([
      ['no prefix', (sig: string) => sig],
      ['a "sha256=" prefix', (sig: string) => `sha256=${sig}`],
    ])('accepts the correct signature with %s', async (_label, decorate) => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
      webhookEventsRepo.findOne.mockResolvedValue(null);
      orchestrator.processWebhookEvent.mockResolvedValue({ id: 2 });

      const result = await controller.handleWebhook(
        SOURCE_ID_PARAM,
        ENTITY_TYPE,
        'evt-sig-prefix',
        decorate(signature),
        req(rawBody),
        payload,
      );

      expect(result).toEqual({ status: 'processed', executionId: 2 });
    });

    it.each([
      'totally-not-hex-at-all!!',
      'abcd1234',
      '1234abc',
      'g'.repeat(64),
    ])(
      'rejects a garbage/malformed signature header (%j) cleanly as UnauthorizedException — never an uncaught exception from the comparison itself',
      async (badSignature) => {
        const { payload, rawBody } = buildSignedRequest(SECRET);
        sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));

        await expect(
          controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-garbage', badSignature, req(rawBody), payload),
        ).rejects.toThrow(UnauthorizedException);

        expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
      },
    );
  });

  describe('replay / duplicate delivery detection', () => {
    it('returns a duplicate status and does NOT call orchestrator.processWebhookEvent when (source, externalEventId) was already recorded', async () => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
      webhookEventsRepo.findOne.mockResolvedValue({ id: 5, externalEventId: 'evt-dup', source: { id: SOURCE_ID }, payloadHash: createHash('sha256').update(rawBody).digest('hex') });

      const result = await controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-dup', signature, req(rawBody), payload);

      expect(result).toEqual(expect.objectContaining({ status: 'duplicate' }));
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
      expect(webhookEventsRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('happy path — new event, successful processing', () => {
    it('saves a processed event with a processedAt timestamp and returns the execution id', async () => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
      webhookEventsRepo.findOne.mockResolvedValue(null);
      orchestrator.processWebhookEvent.mockResolvedValue({ id: 123 });

      // `save` mutates and returns the SAME `event` object across both calls (exactly like the real
      // controller/TypeORM pattern it mirrors), so `mock.calls[0][0]` and `mock.calls[1][0]` are the same
      // reference by the time the flow finishes — inspecting it only after the fact would just show the
      // final state twice. Snapshot each call's state (shallow clone) at the moment `save` is actually
      // invoked, so the first call's snapshot captures the real pre-processing 'received' write.
      const savedSnapshots: Record<string, unknown>[] = [];
      webhookEventsRepo.save.mockImplementation(async (entity: Record<string, unknown>) => {
        savedSnapshots.push({ ...entity });
        return entity;
      });

      const result = await controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-happy', signature, req(rawBody), payload);

      expect(result).toEqual({ status: 'processed', executionId: 123 });
      expect(orchestrator.processWebhookEvent).toHaveBeenCalledWith(SOURCE_ID, ENTITY_TYPE, payload);

      expect(savedSnapshots).toHaveLength(2);
      expect(savedSnapshots[0].status).toBe(WebhookEventStatus.RECEIVED);
      expect(savedSnapshots[1].status).toBe(WebhookEventStatus.PROCESSED);
      expect(savedSnapshots[1].processedAt).toBeInstanceOf(Date);
    });
  });

  describe('failure path — orchestrator rejects', () => {
    it('saves the event as failed with the captured error message and re-throws as BadRequestException, rather than swallowing the error', async () => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
      webhookEventsRepo.findOne.mockResolvedValue(null);
      orchestrator.processWebhookEvent.mockRejectedValue(new Error('downstream adapter exploded'));

      await expect(
        controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, 'evt-fail', signature, req(rawBody), payload),
      ).rejects.toThrow(BadRequestException);

      expect(webhookEventsRepo.save).toHaveBeenCalledTimes(2);
      const finalSaveArg = webhookEventsRepo.save.mock.calls[1][0];
      expect(finalSaveArg.status).toBe(WebhookEventStatus.FAILED);
      expect(finalSaveArg.errorMessage).toBe('downstream adapter exploded');
      expect(finalSaveArg.processedAt).toBeInstanceOf(Date);
    });
  });

  describe('version 2 signature — event id and timestamp are signed, a captured delivery cannot be replayed', () => {
    const nowSeconds = (): string => String(Math.floor(Date.now() / 1000));
    const v2 = (rawBody: Buffer, eventId: string, timestamp: string = nowSeconds(), secret: string = SECRET) => ({ timestamp, signature: webhookSignature(secret, timestamp, eventId, rawBody) });
    const GENERIC_401 = 'Unable to process this webhook.';

    beforeEach(() => {
      delete process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE; // the default: only version 2
      delete process.env.WEBHOOK_TOLERANCE_SECONDS;
      sourcesRepo.findOne.mockResolvedValue(enabledSource(SECRET));
      webhookEventsRepo.findOne.mockResolvedValue(null);
      orchestrator.processWebhookEvent.mockResolvedValue({ id: 901 });
    });
    afterEach(() => {
      process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE = 'true'; // back to what the rest of the file expects
      delete process.env.WEBHOOK_TOLERANCE_SECONDS;
    });

    const deliver = (rawBody: Buffer, payload: Record<string, unknown>, eventId: string, signature: string, timestamp?: string) =>
      controller.handleWebhook(SOURCE_ID_PARAM, ENTITY_TYPE, eventId, signature, req(rawBody), payload, timestamp);

    it('accepts a delivery signed over the timestamp, the event id and the exact bytes, and records the sender\'s timestamp', async () => {
      const payload = { id: 'p-1', fields: { name: 'Tower' } };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const { timestamp, signature } = v2(rawBody, 'evt-v2');

      await expect(deliver(rawBody, payload, 'evt-v2', signature, timestamp)).resolves.toEqual({ status: 'processed', executionId: 901 });

      const received = webhookEventsRepo.create.mock.calls[0][0];
      expect(received.eventTimestamp).toBeInstanceOf(Date);
      expect(Math.abs((received.eventTimestamp as Date).getTime() - Number(timestamp) * 1000)).toBeLessThan(1000);
    });

    it('accepts a millisecond or an ISO 8601 timestamp as well as seconds', async () => {
      const payload = { id: 'p-1', fields: {} };
      const rawBody = Buffer.from(JSON.stringify(payload));
      for (const [index, timestamp] of [String(Date.now()), new Date().toISOString()].entries()) {
        const eventId = `evt-ts-${index}`;
        const { signature } = v2(rawBody, eventId, timestamp);
        await expect(deliver(rawBody, payload, eventId, signature, timestamp)).resolves.toMatchObject({ status: 'processed' });
      }
    });

    it('refuses a delivery with no timestamp — the legacy signature (the body alone) is off unless WEBHOOK_ALLOW_LEGACY_SIGNATURE=true', async () => {
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      const error = await deliver(rawBody, payload, 'evt-legacy', signature).catch((e) => e);
      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(error.message).toBe(GENERIC_401);
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
    });

    it('still accepts the legacy signature when the switch is on, and says so in the log', async () => {
      process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE = 'true';
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const { payload, rawBody, signature } = buildSignedRequest(SECRET);
      await expect(deliver(rawBody, payload, 'evt-legacy-on', signature)).resolves.toMatchObject({ status: 'processed' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('legacy signature'));
      warn.mockRestore();
    });

    it('refuses a captured delivery replayed under a NEW event id: the id is inside the signature, so a new one breaks it', async () => {
      const payload = { id: 'p-1', fields: { name: 'Tower' } };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const captured = v2(rawBody, 'evt-original');

      const error = await deliver(rawBody, payload, 'evt-replayed-as-new', captured.signature, captured.timestamp).catch((e) => e);

      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(error.message).toBe(GENERIC_401);
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
    });

    it('refuses a genuine delivery whose timestamp is outside the window (stale or far in the future), with the same answer as a forged one', async () => {
      const payload = { id: 'p-1', fields: {} };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const tenMinutesAgo = String(Math.floor(Date.now() / 1000) - 600);
      const anHourAhead = String(Math.floor(Date.now() / 1000) + 3600);
      for (const timestamp of [tenMinutesAgo, anHourAhead]) {
        const { signature } = v2(rawBody, 'evt-window', timestamp);
        const error = await deliver(rawBody, payload, 'evt-window', signature, timestamp).catch((e) => e);
        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(error.message).toBe(GENERIC_401);
      }
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
    });

    it('lets the window be widened by WEBHOOK_TOLERANCE_SECONDS (a sender whose clock drifts), within sensible bounds', async () => {
      const payload = { id: 'p-1', fields: {} };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const tenMinutesAgo = String(Math.floor(Date.now() / 1000) - 600);
      const { signature } = v2(rawBody, 'evt-wide', tenMinutesAgo);
      process.env.WEBHOOK_TOLERANCE_SECONDS = '900';
      await expect(deliver(rawBody, payload, 'evt-wide', signature, tenMinutesAgo)).resolves.toMatchObject({ status: 'processed' });
      process.env.WEBHOOK_TOLERANCE_SECONDS = '5'; // below the minimum: ignored, the default five minutes applies
      const { signature: second } = v2(rawBody, 'evt-narrow', tenMinutesAgo);
      await expect(deliver(rawBody, payload, 'evt-narrow', second, tenMinutesAgo)).rejects.toThrow(UnauthorizedException);
    });

    it.each(['yesterday', '12345', '2026-13-45T99:00:00Z', '1e12'])('refuses a timestamp that is not one (%s)', async (timestamp) => {
      const payload = { id: 'p-1', fields: {} };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const { signature } = v2(rawBody, 'evt-bad-ts', timestamp);
      await expect(deliver(rawBody, payload, 'evt-bad-ts', signature, timestamp)).rejects.toThrow(UnauthorizedException);
    });

    it('refuses a signature made with the wrong secret, or over a different body, with the one answer', async () => {
      const payload = { id: 'p-1', fields: {} };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const wrongSecret = v2(rawBody, 'evt-x', undefined, 'someone-elses-secret');
      const otherBody = v2(Buffer.from(JSON.stringify({ id: 'p-2' })), 'evt-x');
      for (const bad of [wrongSecret, otherBody]) {
        const error = await deliver(rawBody, payload, 'evt-x', bad.signature, bad.timestamp).catch((e) => e);
        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(error.message).toBe(GENERIC_401);
      }
    });

    it('answers a repeat of the same event with the same body as a duplicate — nothing is processed twice', async () => {
      const payload = { id: 'p-1', fields: { name: 'Tower' } };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const { timestamp, signature } = v2(rawBody, 'evt-twice');
      webhookEventsRepo.findOne.mockResolvedValue({ id: 5, externalEventId: 'evt-twice', payloadHash: createHash('sha256').update(rawBody).digest('hex') });

      await expect(deliver(rawBody, payload, 'evt-twice', signature, timestamp)).resolves.toMatchObject({ status: 'duplicate' });
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
    });

    it('refuses — and does not process — the same event id arriving with a DIFFERENT, genuinely signed body', async () => {
      const first = Buffer.from(JSON.stringify({ id: 'p-1', fields: { name: 'Tower' } }));
      const changed = { id: 'p-1', fields: { name: 'Tower (changed)' } };
      const changedRaw = Buffer.from(JSON.stringify(changed));
      const { timestamp, signature } = v2(changedRaw, 'evt-reused');
      webhookEventsRepo.findOne.mockResolvedValue({ id: 5, externalEventId: 'evt-reused', payloadHash: createHash('sha256').update(first).digest('hex') });

      await expect(deliver(changedRaw, changed, 'evt-reused', signature, timestamp)).rejects.toThrow(ConflictException);
      await expect(deliver(changedRaw, changed, 'evt-reused', signature, timestamp)).rejects.toThrow(/different payload/);
      expect(orchestrator.processWebhookEvent).not.toHaveBeenCalled();
      expect(webhookEventsRepo.save).not.toHaveBeenCalled();
    });

    it('never puts the secret or the signature into the log when it refuses', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const payload = { id: 'p-1', fields: {} };
      const rawBody = Buffer.from(JSON.stringify(payload));
      const { timestamp, signature } = v2(rawBody, 'evt-log', undefined, 'wrong-secret');
      await deliver(rawBody, payload, 'evt-log', signature, timestamp).catch(() => undefined);
      const logged = debug.mock.calls.map((call) => String(call[0])).join('\n');
      expect(logged).toMatch(/rejected: bad_signature/);
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain(signature);
      debug.mockRestore();
    });
  });

});
