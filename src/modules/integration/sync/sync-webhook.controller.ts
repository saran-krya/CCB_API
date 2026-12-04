import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Headers,
  HttpCode,
  Logger,
  Param,
  Post,
  RawBodyRequest,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request } from 'express';
import { createHash } from 'node:crypto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Public } from '../../../common/decorators/public.decorator';
import { decryptSecret } from '../../../common/utils/encryption.util';
import { verifyWebhookSignature, webhookToleranceSeconds } from './webhook-signature.util';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSource } from '../entities/integration-source.entity';
import { WebhookEvent, WebhookEventStatus } from '../entities/webhook-event.entity';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { SyncOrchestratorService } from './sync-orchestrator.service';

/**
 * Phase 2's inbound webhook endpoint — deliberately a SEPARATE controller, not a route added to
 * `IntegrationSourceController`: that class carries a class-level `@Roles(...ADMINISTRATOR_ROLES)`, and
 * `RolesGuard` does not consult `@Public()` at all (verified by reading its own source — it only asks
 * "does ROLES_KEY exist on this handler/class", inherited via `getAllAndOverride` regardless of `@Public()`
 * on the method). A webhook delivery carries no staff session, so it would be rejected by `RolesGuard`
 * before `@Public()` could ever help — this controller has NO `@Roles` anywhere, at class or method level,
 * so `RolesGuard` finds nothing to require and lets it through; `@Public()` is what makes `JwtAuthGuard`
 * skip the (nonexistent) bearer token check. Authentication here is HMAC signature verification instead —
 * the same shape GitHub/Stripe-style webhooks use, not a weaker substitute for it.
 *
 * `@ApiExcludeController` — this is not a route a human calls from the console UI; it does not belong in the
 * Swagger document SUPER_ADMIN-authenticated routes are documented in.
 */
@ApiExcludeController()
@Public()
@Controller({ path: 'integration-sources', version: '1' })
export class SyncWebhookController {
  private readonly logger = new Logger(SyncWebhookController.name);

  constructor(
    @InjectRepository(IntegrationSource) private readonly sources: Repository<IntegrationSource>,
    @InjectRepository(WebhookEvent) private readonly webhookEvents: Repository<WebhookEvent>,
    private readonly orchestrator: SyncOrchestratorService,
    private readonly profiles: ProviderProfileRegistry,
  ) {}

  @Post(':id/webhook/:entityType')
  @HttpCode(200)
  async handleWebhook(
    @Param('id') idParam: string,
    @Param('entityType') entityTypeParam: string,
    @Headers('x-webhook-event-id') externalEventId: string | undefined,
    @Headers('x-signature') signatureHeader: string | undefined,
    @Req() req: RawBodyRequest<Request>,
    @Body() payload: Record<string, unknown>,
    @Headers('x-webhook-timestamp') timestampHeader?: string,
  ): Promise<{ status: string; message?: string; executionId?: number }> {
    const id = Number(idParam);
    if (!Number.isInteger(id)) throw new BadRequestException('Invalid source id.');
    if (!Object.values(MappedEntityType).includes(entityTypeParam as MappedEntityType)) {
      throw new BadRequestException(`Unknown entity type "${entityTypeParam}".`);
    }
    const entityType = entityTypeParam as MappedEntityType;

    if (!externalEventId) {
      throw new BadRequestException('Missing X-Webhook-Event-Id header — required for duplicate-delivery detection.');
    }
    if (!signatureHeader) throw new UnauthorizedException('Missing X-Signature header.');

    const source = await this.sources.findOne({
      where: { id },
      select: { id: true, enabled: true, sourceType: true, providerKey: true, profileVersion: true, supportedEntities: true, webhookSecretEncrypted: true },
    });
    // Deliberately ONE identical rejection — same status, same message — for every way this request can
    // fail to authenticate: unknown source id, disabled source, unconfigured source, and (below) a bad
    // signature. Before this fix, each had its own distinct status/message (404 "not found" vs. two
    // differently-worded 401s vs. a third for a bad signature), which let a caller enumerate which source
    // ids exist, are enabled, and have webhooks configured WITHOUT ever knowing a valid secret — none of
    // that is information any unauthenticated caller should be able to extract. Collapsing them removes the
    // oracle: every rejection in this method looks exactly the same from the outside.
    // A source whose provider profile cannot run (planned, unknown, a version the registry no longer holds) is one more way a delivery is not accepted — the same answer, so a sender learns nothing about
    // which sources exist or what their provider is. (`processWebhookEvent` refuses it again below: nothing reaches the engine without passing the profile check.)
    if (!source || !source.enabled || !source.webhookSecretEncrypted || !this.profiles.resolve(source).executable) {
      throw new UnauthorizedException('Unable to process this webhook.');
    }

    // `rawBody` is only absent if `main.ts`'s global `{ rawBody: true }` has regressed or this route is
    // somehow reached through a path that bypasses it -- a real server misconfiguration, never something a
    // legitimate caller can trigger (since the option is unconditional, not per-route). The ONLY correct
    // response to "we cannot verify this signature" is to fail closed, the same as a wrong signature would
    // -- re-deriving the bytes via `JSON.stringify(payload)` and verifying against THAT would silently
    // downgrade the check to "does the HMAC match our own re-serialization", which is a materially weaker,
    // unintended guarantee than "does it match the exact bytes the sender actually signed". Logged loudly
    // (unlike an ordinary bad signature, which is routine and caller-caused) because this specific path
    // means OUR OWN config is broken, not the caller's.
    if (!req.rawBody) {
      this.logger.error(`Webhook for source ${id}: req.rawBody is missing -- check main.ts's rawBody:true config. Rejecting rather than verifying against a re-serialized payload.`);
      throw new UnauthorizedException('Unable to process this webhook.');
    }

    // The signature covers the exact bytes, the event id and the sender's timestamp (see webhook-signature.util.ts); a delivery signed the old way (the body alone) is accepted only while the legacy switch is on.
    // One identical 401 for every way this fails — the reason goes to the log only.
    const secret = decryptSecret(source.webhookSecretEncrypted);
    const verified = verifyWebhookSignature({
      secret,
      signatureHeader,
      eventId: externalEventId,
      rawBody: req.rawBody,
      timestampHeader,
      toleranceSeconds: webhookToleranceSeconds(),
      allowLegacy: process.env.WEBHOOK_ALLOW_LEGACY_SIGNATURE === 'true',
    });
    if (!verified.ok) {
      // Routine and caller-caused (a wrong key, a replayed capture, a clock that drifted): a debug line, never the secret or any part of the delivery.
      this.logger.debug(`Webhook for source ${id} rejected: ${verified.reason}.`);
      throw new UnauthorizedException('Unable to process this webhook.');
    }
    if (verified.version === 'legacy') this.logger.warn(`Webhook for source ${id} was accepted with the legacy signature (no timestamp, event id not signed): upgrade the sender, then unset WEBHOOK_ALLOW_LEGACY_SIGNATURE.`);

    const payloadHash = createHash('sha256').update(req.rawBody).digest('hex');
    const existingEvent = await this.webhookEvents.findOne({ where: { source: { id }, externalEventId } });
    if (existingEvent) {
      // The same event id with a DIFFERENT (genuinely signed) body is not a retry of that event: say so, never process it, never pretend it was the same.
      if (existingEvent.payloadHash !== payloadHash) {
        throw new ConflictException('This event id was already received with a different payload; it was not processed. Send the change under a new event id.');
      }
      return { status: 'duplicate', message: 'This event was already received and will not be reprocessed.' };
    }

    let event = await this.webhookEvents.save(this.webhookEvents.create({
      source: { id } as IntegrationSource,
      externalEventId,
      payloadHash,
      receivedAt: new Date(),
      eventTimestamp: verified.timestamp,
      status: WebhookEventStatus.RECEIVED,
    }));

    try {
      const execution = await this.orchestrator.processWebhookEvent(id, entityType, payload ?? {});
      event.status = WebhookEventStatus.PROCESSED;
      event.processedAt = new Date();
      await this.webhookEvents.save(event);
      return { status: 'processed', executionId: execution.id };
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 500) : 'Unknown error processing this webhook.';
      event.status = WebhookEventStatus.FAILED;
      event.errorMessage = message;
      event.processedAt = new Date();
      await this.webhookEvents.save(event);
      throw new BadRequestException(message);
    }
  }

}
