import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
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
 * The SQL of the generated column `active_unit_key` (see `CoolingServiceAgreement` below) -- the exact text TypeORM keeps for it in `typeorm_metadata`.
 * It is the expression the table was created with in `1798500000000-CreateCoolingServiceAgreements.ts`; the migration
 * `1798600000000-RegisterCoolingServiceGeneratedColumn.ts` repeats it as its own constant, and a spec keeps all three identical.
 */
export const ACTIVE_UNIT_KEY_EXPRESSION = "CASE WHEN `status` <> 'terminated' THEN `unit_id` ELSE NULL END";

/**
 * A unit may have multiple agreement rows over its lifetime (history is preserved, not overwritten), but
 * at most one NON-terminated agreement at any instant -- enforced at the DB level by the migration
 * (`1798500000000-CreateCoolingServiceAgreements.ts`) via a generated column, `active_unit_key` (NULL
 * whenever status = 'terminated', else `unit_id`), plus a unique index on it. MySQL's unique index treats
 * every NULL as distinct, so terminated rows never collide with each other; only two non-terminated rows
 * for the same unit ever would, and the second INSERT fails atomically with ER_DUP_ENTRY (caught and
 * converted to ConflictException by `CoolingServiceService.createAgreement`).
 *
 * The migration is what creates the column, but it IS mapped here -- the application never reads or writes it
 * (`select`, `insert` and `update` are all off); TypeORM just has to know it exists. That is required, not
 * cosmetic: on a developer machine `synchronize` is ON by default (`resolveDatabaseBehaviour`) and runs after the
 * migrations on every start, and the schema sync (1) cannot load a table that has a generated column no entity
 * declares -- it fails with "Table 'typeorm_metadata' doesn't exist" and the API never starts -- and (2) would
 * DROP an unmapped column together with its unique index, silently removing this guard. Mapped, sync keeps the
 * column and the index, and `1798600000000-RegisterCoolingServiceGeneratedColumn.ts` registers the existing
 * column's expression once so that sync finds nothing left to change. The foreign key is mapped the way the
 * migration made it (`FK_csa_unit`, ON DELETE CASCADE) for the same reason.
 */
@Entity('cooling_service_agreements')
@Index('UQ_csa_active_unit', ['activeUnitKey'], { unique: true })
export class CoolingServiceAgreement extends BaseEntity {
  @ManyToOne(() => Unit, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'unit_id', foreignKeyConstraintName: 'FK_csa_unit' })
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

  /** NULL once the agreement is terminated, else `unit_id`; the unique index on it allows one non-terminated agreement per unit.
   *  Computed by the database: the application never reads, inserts or updates it (it is left out of default selects, inserts and updates;
   *  TypeORM itself reads it back right after an INSERT, which is harmless). */
  @Column({
    name: 'active_unit_key',
    type: 'int',
    nullable: true,
    insert: false,
    update: false,
    select: false,
    generatedType: 'VIRTUAL',
    asExpression: ACTIVE_UNIT_KEY_EXPRESSION,
  })
  activeUnitKey?: number | null;
}
