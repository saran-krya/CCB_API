import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** What kind of problem an alert is about. The dedupe key says WHICH one (`failed_batches:reading:12`). */
export enum IntegrationAlertType {
  /** The last run(s) of a source failed, the circuit is still closed. */
  SOURCE_FAILED = 'source_failed',
  /** The source has delivered nothing for longer than its schedule says it should. */
  SOURCE_STALE = 'source_stale',
  /** Too many failed runs in a row: polling stopped (the circuit breaker opened). */
  CIRCUIT_OPEN = 'circuit_open',
  /** The source refused our credentials: never retried, paused until a person tests the connection. */
  AUTH_FAILED = 'auth_failed',
  /** Batches that could not be processed (and were not retried successfully). */
  FAILED_BATCHES = 'failed_batches',
  /** Readings that arrived with a different value than the stored one and still wait for a reviewer. */
  OPEN_CONFLICTS = 'open_conflicts',
  /** Days for which a reading was expected from the source and did not arrive. */
  MISSING_READINGS = 'missing_readings',
  /** A master-data (integration source) synchronization failed or its circuit opened. */
  SYNC_FAILED = 'sync_failed',
  /** The unit conversion of a source's mapping was changed: its next readings deserve a look. */
  CONVERSION_CHANGED = 'conversion_changed',
}

export enum IntegrationAlertSeverity {
  CRITICAL = 'critical',
  HIGH = 'high',
  MEDIUM = 'medium',
  LOW = 'low',
}

export enum IntegrationAlertOrigin {
  READING_SOURCE = 'reading_source',
  INTEGRATION_SOURCE = 'integration_source',
  SYSTEM = 'system',
}

export enum IntegrationAlertStatus {
  OPEN = 'open',
  /** Somebody has seen it and is dealing with it: it stays visible, and no further e-mail is sent for it. */
  ACKNOWLEDGED = 'acknowledged',
  RESOLVED = 'resolved',
}

/**
 * One live problem of the meter integration — the in-app alert (and the record of the e-mail sent for it). Raised by the monitoring sweep from the CURRENT state of the sources, so
 * the same condition is never raised twice: `UNIQUE (dedupe_key, open_marker)` — `open_marker` is 1 while the alert is open or acknowledged and NULL once it is resolved —
 * guarantees one live alert per condition even when two sweeps race, and a recurrence after a resolution opens a NEW row (the old one stays as history).
 *
 * An alert resolves by itself ("auto_resolved") when the sweep finds the condition gone, or by a person with a note. Acknowledging stops the reminders.
 */
@Entity('integration_alerts')
@Index('UQ_ia_open_key', ['dedupeKey', 'openMarker'], { unique: true })
@Index('IDX_ia_status_severity', ['status', 'severity', 'lastSeenAt'])
@Index('IDX_ia_origin_source', ['origin', 'sourceId'])
export class IntegrationAlert {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'alert_type', type: 'varchar', length: 40 })
  alertType!: IntegrationAlertType;

  @Column({ type: 'varchar', length: 10 })
  severity!: IntegrationAlertSeverity;

  @Column({ type: 'varchar', length: 20 })
  origin!: IntegrationAlertOrigin;

  /** The reading source or integration source the alert is about (NULL for a system-wide one). */
  @Column({ name: 'source_id', type: 'int', nullable: true })
  sourceId!: number | null;

  @Column({ name: 'dedupe_key', type: 'varchar', length: 120 })
  dedupeKey!: string;

  /** 1 while open or acknowledged, NULL once resolved — what makes the unique key mean "one LIVE alert". */
  @Column({ name: 'open_marker', type: 'tinyint', nullable: true })
  openMarker!: number | null;

  @Column({ type: 'varchar', length: 160 })
  title!: string;

  @Column({ type: 'varchar', length: 1000 })
  message!: string;

  /** Names and numbers only — never a credential, a URL with a secret or a payload. */
  @Column({ type: 'json', nullable: true })
  details!: Record<string, unknown> | null;

  @Column({ type: 'varchar', length: 20, default: IntegrationAlertStatus.OPEN })
  status!: IntegrationAlertStatus;

  @Column({ name: 'first_seen_at', type: 'datetime', precision: 6 })
  firstSeenAt!: Date;

  @Column({ name: 'last_seen_at', type: 'datetime', precision: 6 })
  lastSeenAt!: Date;

  @Column({ type: 'int', unsigned: true, default: 1 })
  occurrences!: number;

  /** When the e-mail for this alert was last sent, and how many were sent (an alert is mailed when it opens and again only when its severity rises or a reminder is due). */
  @Column({ name: 'notified_at', type: 'datetime', precision: 6, nullable: true })
  notifiedAt!: Date | null;

  @Column({ name: 'notify_count', type: 'int', unsigned: true, default: 0 })
  notifyCount!: number;

  @Column({ name: 'acknowledged_by_id', type: 'int', nullable: true })
  acknowledgedById!: number | null;

  @Column({ name: 'acknowledged_at', type: 'datetime', precision: 6, nullable: true })
  acknowledgedAt!: Date | null;

  @Column({ name: 'acknowledgement_note', type: 'varchar', length: 500, nullable: true })
  acknowledgementNote!: string | null;

  @Column({ name: 'resolved_by_id', type: 'int', nullable: true })
  resolvedById!: number | null;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 6, nullable: true })
  resolvedAt!: Date | null;

  @Column({ name: 'resolution_note', type: 'varchar', length: 500, nullable: true })
  resolutionNote!: string | null;

  /** True when the sweep closed it because the condition cleared (no person did). */
  @Column({ name: 'auto_resolved', type: 'boolean', default: false })
  autoResolved!: boolean;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
