import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { IntegrationSource } from './integration-source.entity';

export enum WebhookEventStatus {
  RECEIVED = 'received',
  PROCESSED = 'processed',
  FAILED = 'failed',
  DUPLICATE = 'duplicate',
}

/**
 * Phase 2 — one row per inbound webhook call to `POST /integration-sources/:id/webhook`, BEFORE processing
 * starts. Written first with `status: 'received'`, independent of whether processing then succeeds, so
 * "event processing history" and duplicate-event detection do not depend on processing having gone well.
 *
 * `(source, externalEventId)` is unique: a second delivery of the same event (the universal "at-least-once"
 * webhook retry guarantee most providers make) is detected here BEFORE any write touches a CCB entity, and
 * is recorded as `status: 'duplicate'` rather than silently reprocessed or silently dropped — "idempotency" /
 * "duplicate-event prevention" from the spec.
 */
@Entity('webhook_events')
@Index('UQ_webhook_events_source_external_event', ['source', 'externalEventId'], { unique: true })
export class WebhookEvent extends BaseEntity {
  @ManyToOne(() => IntegrationSource, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'source_id' })
  source!: IntegrationSource;

  /** The provider's own event/delivery id. Required — a provider with no stable event id cannot be
   *  deduplicated and is not a candidate for webhook ingestion (it must use polling sync instead). */
  @Column({ name: 'external_event_id', type: 'varchar', length: 190 })
  externalEventId!: string;

  /** SHA-256 of the raw payload — lets a future investigation confirm two deliveries really were identical,
   *  without storing the payload itself (which may contain the external system's own sensitive data). */
  @Column({ name: 'payload_hash', type: 'varchar', length: 64 })
  payloadHash!: string;

  @Column({ name: 'received_at', type: 'datetime', precision: 6 })
  receivedAt!: Date;

  /** The time the SENDER stamped on the delivery (and signed): a delivery whose timestamp is outside the accepted window, or older than the record it would change, is refused. NULL on a delivery that predates signed timestamps. */
  @Column({ name: 'event_timestamp', type: 'datetime', precision: 6, nullable: true })
  eventTimestamp?: Date | null;

  @Column({ name: 'processed_at', type: 'datetime', precision: 6, nullable: true })
  processedAt?: Date | null;

  @Column({ type: 'enum', enum: WebhookEventStatus, default: WebhookEventStatus.RECEIVED })
  status!: WebhookEventStatus;

  @Column({ name: 'error_message', type: 'varchar', length: 500, nullable: true })
  errorMessage?: string | null;
}
