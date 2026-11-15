import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Not, Repository } from 'typeorm';
import { Actor, actorUserId } from '../../common/security/actor';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { StatusSource } from '../../common/entities/status-source.enum';
import { Unit, UnitStatus } from '../unit/entities/unit.entity';
import { CoolingServiceAgreement, CoolingServiceAgreementStatus } from './entities/cooling-service-agreement.entity';
import { CoolingServiceAgreementAction, CoolingServiceAgreementHistory } from './entities/cooling-service-agreement-history.entity';
import {
  CoolingServiceAgreementHistoryResponseDto,
  CoolingServiceAgreementResponseDto,
  CoolingServiceMismatchDto,
} from './dto/cooling-service-agreement.dto';

type TransitionName = 'activate' | 'suspend' | 'resume' | 'terminate';

interface TransitionRule {
  from: CoolingServiceAgreementStatus[];
  to: CoolingServiceAgreementStatus;
  action: CoolingServiceAgreementAction;
  /** Which timestamp column on the agreement row this transition writes. */
  field: 'activatedAt' | 'suspendedAt' | 'terminatedAt';
}

/** The full, enforced transition graph. Keyed by intention (not just by current-status lookup) so each
 *  public method validates against its OWN specific expected from-state(s) -- calling `resume` on a
 *  PENDING_ACTIVATION agreement is rejected with a precise message, not silently treated the same as
 *  `activate` just because both ultimately move to ACTIVE. `TERMINATED` has no entry on either side of
 *  `to` for any OTHER transition -- it never appears as a `from` anywhere, which is what makes it a dead
 *  end: there is no key here that lists TERMINATED as a valid starting state. */
const TRANSITIONS: Record<TransitionName, TransitionRule> = {
  activate: {
    from: [CoolingServiceAgreementStatus.PENDING_ACTIVATION],
    to: CoolingServiceAgreementStatus.ACTIVE,
    action: CoolingServiceAgreementAction.ACTIVATED,
    field: 'activatedAt',
  },
  suspend: {
    from: [CoolingServiceAgreementStatus.ACTIVE],
    to: CoolingServiceAgreementStatus.SUSPENDED,
    action: CoolingServiceAgreementAction.SUSPENDED,
    field: 'suspendedAt',
  },
  resume: {
    from: [CoolingServiceAgreementStatus.SUSPENDED],
    to: CoolingServiceAgreementStatus.ACTIVE,
    // Re-activating after a suspension is a RESUMED event, distinct from the agreement's original
    // ACTIVATED event -- both write the same `activatedAt` column (the most recent transition into
    // ACTIVE), but the full story ("first activated on X, suspended on Y, resumed on Z") is always
    // recoverable from the history table regardless of what the current snapshot row holds.
    action: CoolingServiceAgreementAction.RESUMED,
    field: 'activatedAt',
  },
  terminate: {
    from: [
      CoolingServiceAgreementStatus.PENDING_ACTIVATION,
      CoolingServiceAgreementStatus.ACTIVE,
      CoolingServiceAgreementStatus.SUSPENDED,
    ],
    to: CoolingServiceAgreementStatus.TERMINATED,
    action: CoolingServiceAgreementAction.TERMINATED,
    field: 'terminatedAt',
  },
};

/**
 * Phase 3's lifecycle engine. Every write here is a plain manual admin action -- there is no automatic
 * trigger from any Customer/tenancy event, and this service never writes `Unit.status`/`Unit.statusSource`
 * (full one-way decoupling). That is deliberate: coupling agreement transitions to tenant move-out/owner
 * liability is exactly the invented business rule this phase was told not to build.
 */
@Injectable()
export class CoolingServiceService {
  constructor(
    @InjectRepository(CoolingServiceAgreement) private readonly agreements: Repository<CoolingServiceAgreement>,
    @InjectRepository(CoolingServiceAgreementHistory) private readonly history: Repository<CoolingServiceAgreementHistory>,
    @InjectRepository(Unit) private readonly units: Repository<Unit>,
    private readonly audit: AuditService,
  ) {}

  async createAgreement(unitId: number, actor: Actor, comments?: string): Promise<CoolingServiceAgreementResponseDto> {
    const unit = await this.units.findOne({ where: { id: unitId } });
    if (!unit) throw new NotFoundException(ERROR_MESSAGES.UNIT_NOT_FOUND);

    const existing = await this.agreements.findOne({
      where: { unit: { id: unitId }, status: Not(CoolingServiceAgreementStatus.TERMINATED) },
    });
    if (existing) throw new ConflictException(ERROR_MESSAGES.COOLING_SERVICE_AGREEMENT_ALREADY_EXISTS);

    let agreementId: number;
    try {
      const result = await this.agreements.insert({
        unit: { id: unitId } as Unit,
        status: CoolingServiceAgreementStatus.PENDING_ACTIVATION,
      });
      agreementId = result.identifiers[0].id as number;
    } catch (error) {
      // The findOne check above is a fast, friendly early error -- this is the REAL guard: the
      // migration's generated-column unique index is what actually prevents two concurrent creates for
      // the same unit from both succeeding (see CoolingServiceAgreement's own doc comment).
      if (isDuplicateKeyError(error)) throw new ConflictException(ERROR_MESSAGES.COOLING_SERVICE_AGREEMENT_ALREADY_EXISTS);
      throw error;
    }

    await this.writeHistory(agreementId, CoolingServiceAgreementAction.CREATED, actor, comments);
    await this.audit.record(
      { moduleName: AUDIT_MODULE.COOLING_SERVICE_AGREEMENTS, entityId: agreementId, action: AUDIT_ACTION.CREATE, newValue: { unitId, status: CoolingServiceAgreementStatus.PENDING_ACTIVATION } },
      undefined,
      actor,
    );

    return this.toResponseDto(await this.findByIdOrThrow(agreementId));
  }

  async activate(id: number, actor: Actor, comments?: string): Promise<CoolingServiceAgreementResponseDto> {
    return this.transition(id, 'activate', actor, comments);
  }

  async suspend(id: number, actor: Actor, comments?: string): Promise<CoolingServiceAgreementResponseDto> {
    return this.transition(id, 'suspend', actor, comments);
  }

  async resume(id: number, actor: Actor, comments?: string): Promise<CoolingServiceAgreementResponseDto> {
    return this.transition(id, 'resume', actor, comments);
  }

  async terminate(id: number, actor: Actor, comments?: string): Promise<CoolingServiceAgreementResponseDto> {
    return this.transition(id, 'terminate', actor, comments);
  }

  /** Adversarial-review-confirmed fix: the original version read `agreement`, checked `rule.from`
   *  against that in-memory snapshot, then issued a blind `save()` with no precondition on the row it
   *  was about to overwrite -- a classic TOCTOU race. Two concurrent requests against the SAME
   *  agreement whose `from` sets overlap on its current status (e.g. `terminate` and `resume` both
   *  starting from SUSPENDED) could both pass the check, and whichever write committed last silently
   *  won, with the LOSING caller's response still claiming success and its own history/audit rows still
   *  being written -- meaning the system's own records could say "terminated" while the live row stayed
   *  ACTIVE and kept billing. Fixed the same way Phase 2's `SyncSourceLock` reclaim closes an analogous
   *  race: an atomic, conditional `UPDATE ... WHERE id = ? AND status = ?` -- it can only ever
   *  actually update 0 or 1 row. `affected === 0` means some OTHER request already changed this
   *  agreement's status after we read it, so this request fails loudly (ConflictException) instead of
   *  silently losing. No pessimistic lock or transaction wrapper needed -- the conditional UPDATE alone
   *  is the atomic guarantee. */
  private async transition(id: number, name: TransitionName, actor: Actor, comments?: string): Promise<CoolingServiceAgreementResponseDto> {
    const agreement = await this.findByIdOrThrow(id);
    const rule = TRANSITIONS[name];
    if (!rule.from.includes(agreement.status)) {
      throw new BadRequestException(
        `Cannot ${name} this agreement: it is currently ${agreement.status}, not ${rule.from.join(' or ')}.`,
      );
    }

    const now = new Date();
    const result = await this.agreements
      .createQueryBuilder()
      .update(CoolingServiceAgreement)
      .set({ status: rule.to, [rule.field]: now })
      .where('id = :id AND status = :expectedStatus', { id, expectedStatus: agreement.status })
      .execute();
    if ((result.affected ?? 0) === 0) {
      throw new ConflictException(ERROR_MESSAGES.COOLING_SERVICE_AGREEMENT_CONCURRENTLY_MODIFIED);
    }

    await this.writeHistory(id, rule.action, actor, comments);
    await this.audit.record(
      {
        moduleName: AUDIT_MODULE.COOLING_SERVICE_AGREEMENTS,
        entityId: id,
        action: rule.to === CoolingServiceAgreementStatus.ACTIVE ? AUDIT_ACTION.ACTIVATE : AUDIT_ACTION.DEACTIVATE,
        newValue: { status: rule.to },
      },
      undefined,
      actor,
    );

    // Re-fetched, not built from the pre-update `agreement` snapshot -- that snapshot is exactly what
    // this fix stopped trusting as the source of truth for what got persisted.
    return this.toResponseDto(await this.findByIdOrThrow(id));
  }

  async findCurrentForUnit(unitId: number): Promise<CoolingServiceAgreementResponseDto | null> {
    const agreement = await this.agreements.findOne({
      where: { unit: { id: unitId }, status: Not(CoolingServiceAgreementStatus.TERMINATED) },
      relations: { unit: true },
      order: { createdAt: 'DESC' },
    });
    return agreement ? this.toResponseDto(agreement) : null;
  }

  async findById(id: number): Promise<CoolingServiceAgreementResponseDto> {
    return this.toResponseDto(await this.findByIdOrThrow(id));
  }

  async findHistory(agreementId: number): Promise<CoolingServiceAgreementHistoryResponseDto[]> {
    await this.findByIdOrThrow(agreementId);
    const rows = await this.history.find({
      where: { agreement: { id: agreementId } },
      order: { performedAt: 'DESC' },
    });
    return rows.map((row) => ({
      id: row.id,
      agreementId,
      actionType: row.actionType,
      performedBy: row.performedBy ?? null,
      actorType: row.actorType ?? null,
      performedAt: row.performedAt.toISOString(),
      comments: row.comments ?? null,
    }));
  }

  /** Read-only. Units whose cooling-service agreement is still ACTIVE, but whose master `Unit.status` was
   *  last changed by an EXTERNAL sync and is no longer ACTIVE -- a sign the external system's view and this
   *  unit's billing eligibility may have drifted apart. Surfaced for a human to review and manually
   *  suspend/terminate if appropriate; never auto-resolved (see this service's own class doc comment). */
  async getMismatchReport(): Promise<CoolingServiceMismatchDto[]> {
    const rows = await this.units
      .createQueryBuilder('u')
      .innerJoin('cooling_service_agreements', 'csa', 'csa.unit_id = u.id AND csa.status = :active', {
        active: CoolingServiceAgreementStatus.ACTIVE,
      })
      .where('u.status_source = :external', { external: StatusSource.EXTERNAL })
      .andWhere('u.unit_status != :unitActive', { unitActive: UnitStatus.ACTIVE })
      .select([
        'u.id AS unitId',
        'u.unit_number AS unitNumber',
        'u.property_id AS propertyId',
        'u.unit_status AS unitStatus',
        'csa.id AS agreementId',
        'csa.status AS agreementStatus',
      ])
      .getRawMany();

    return rows.map((row) => ({
      unitId: Number(row.unitId),
      unitNumber: row.unitNumber,
      propertyId: Number(row.propertyId),
      unitStatus: row.unitStatus,
      agreementId: Number(row.agreementId),
      agreementStatus: row.agreementStatus,
    }));
  }

  private async findByIdOrThrow(id: number): Promise<CoolingServiceAgreement> {
    const agreement = await this.agreements.findOne({ where: { id }, relations: { unit: true } });
    if (!agreement) throw new NotFoundException(ERROR_MESSAGES.COOLING_SERVICE_AGREEMENT_NOT_FOUND);
    return agreement;
  }

  private async writeHistory(agreementId: number, actionType: CoolingServiceAgreementAction, actor: Actor, comments?: string): Promise<void> {
    await this.history.insert({
      agreement: { id: agreementId } as CoolingServiceAgreement,
      actionType,
      performedBy: actorUserId(actor) ?? null,
      actorType: actor.kind,
      performedAt: new Date(),
      comments: comments ?? null,
    });
  }

  private toResponseDto(agreement: CoolingServiceAgreement): CoolingServiceAgreementResponseDto {
    return {
      id: agreement.id,
      unitId: agreement.unit.id,
      status: agreement.status,
      activatedAt: agreement.activatedAt ? agreement.activatedAt.toISOString() : null,
      suspendedAt: agreement.suspendedAt ? agreement.suspendedAt.toISOString() : null,
      terminatedAt: agreement.terminatedAt ? agreement.terminatedAt.toISOString() : null,
      createdAt: agreement.createdAt.toISOString(),
      updatedAt: agreement.updatedAt.toISOString(),
    };
  }
}
