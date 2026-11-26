import { Column, Entity, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { ACTOR_KIND } from '../../../common/constants/auth.constants';
import { CoolingServiceAgreement } from './cooling-service-agreement.entity';

/** Append-only. Never mutate or reorder an existing entry; append exactly one row per transition. Modeled
 *  on `RegistrationWorkflowHistoryEntry`'s own append-only shape, but with actor attribution via this
 *  project's own `Actor`/`performedBy`+`actorType` convention (see `AuditLog`/`SyncExecution`) rather than
 *  that entry's older, pre-`Actor`-architecture free-text `actionBy` field. */
export enum CoolingServiceAgreementAction {
  CREATED = 'created',
  ACTIVATED = 'activated',
  SUSPENDED = 'suspended',
  RESUMED = 'resumed',
  TERMINATED = 'terminated',
  MIGRATED_FROM_UNIT_STATUS = 'migrated_from_unit_status',
}

@Entity('cooling_service_agreement_history')
export class CoolingServiceAgreementHistory extends BaseEntity {
  @ManyToOne(() => CoolingServiceAgreement, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'agreement_id', foreignKeyConstraintName: 'FK_csah_agreement' })
  agreement!: CoolingServiceAgreement;

  @Column({ name: 'action_type', type: 'enum', enum: CoolingServiceAgreementAction })
  actionType!: CoolingServiceAgreementAction;

  @Column({ name: 'performed_by', type: 'int', nullable: true })
  performedBy?: number | null;

  /** 'user' or 'system' -- null only for the migration-authored `migrated_from_unit_status` backfill rows,
   *  which predate any actor concept entirely (there was no request, no admin, no boot-time seed script
   *  involved -- just a raw SQL backfill), so neither value would be honest. Every row written by
   *  `CoolingServiceService` always sets this from the caller's real `Actor`. */
  @Column({ name: 'actor_type', type: 'enum', enum: Object.values(ACTOR_KIND), nullable: true })
  actorType?: (typeof ACTOR_KIND)[keyof typeof ACTOR_KIND] | null;

  @Column({ name: 'performed_at', type: 'datetime' })
  performedAt!: Date;

  @Column({ type: 'text', nullable: true })
  comments?: string | null;
}
