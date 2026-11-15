import { Column, Entity, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Unit } from '../../unit/entities/unit.entity';

/**
 * Phase 3 ("Cooling Service Lifecycle & Billing Eligibility" — see BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md
 * for the pre-existing, already-confirmed billing-readiness rules this phase does NOT reopen). This is the
 * new, first-class answer to "is this unit's cooling service currently active and billable" — a different
 * question from `Unit.status` (is this unit a live, non-archived master-data record), which is what the
 * three billing call sites used to check instead, for lack of anything better.
 *
 * `PENDING_ACTIVATION` is the state a newly-created agreement starts in (not yet billable);
 * `ACTIVE` is the only billable state; `SUSPENDED` is a reversible pause (resumable back to `ACTIVE`);
 * `TERMINATED` is a dead end — a unit needing cooling service again after termination gets a brand-new
 * agreement row, never a resurrection of the old one. See `CoolingServiceService`'s `VALID_TRANSITIONS`
 * for the full, enforced transition graph.
 */
export enum CoolingServiceAgreementStatus {
  PENDING_ACTIVATION = 'pending_activation',
  ACTIVE = 'active',
  SUSPENDED = 'suspended',
  TERMINATED = 'terminated',
}

/**
 * A unit may have multiple agreement rows over its lifetime (history is preserved, not overwritten), but
 * at most one NON-terminated agreement at any instant -- enforced at the DB level by the migration
 * (`1798500000000-CreateCoolingServiceAgreements.ts`) via a generated column, `active_unit_key` (NULL
 * whenever status = 'terminated', else `unit_id`), plus a unique index on it. MySQL's unique index treats
 * every NULL as distinct, so terminated rows never collide with each other; only two non-terminated rows
 * for the same unit ever would, and the second INSERT fails atomically with ER_DUP_ENTRY (caught and
 * converted to ConflictException by `CoolingServiceService.createAgreement`). Deliberately NOT mapped onto
 * this entity class (no `@Column`/`@Index` here) -- it is a pure DB-level enforcement mechanism the
 * application never reads or writes; `synchronize` is off project-wide, so TypeORM never needs to know
 * about it to keep the schema correct.
 */
@Entity('cooling_service_agreements')
export class CoolingServiceAgreement extends BaseEntity {
  @ManyToOne(() => Unit, { nullable: false })
  @JoinColumn({ name: 'unit_id' })
  unit!: Unit;

  @Column({
    name: 'status',
    type: 'enum',
    enum: CoolingServiceAgreementStatus,
    default: CoolingServiceAgreementStatus.PENDING_ACTIVATION,
  })
  status!: CoolingServiceAgreementStatus;

  @Column({ name: 'activated_at', type: 'datetime', nullable: true })
  activatedAt?: Date | null;

  @Column({ name: 'suspended_at', type: 'datetime', nullable: true })
  suspendedAt?: Date | null;

  @Column({ name: 'terminated_at', type: 'datetime', nullable: true })
  terminatedAt?: Date | null;
}
