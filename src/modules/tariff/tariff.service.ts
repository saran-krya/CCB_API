import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AttributeService } from '../attribute/attribute.service';
import { AuditService } from '../../audit/audit.service';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort } from '../../common/utils/sort.util';
import { BUSINESS_CODE_PREFIXES, generateBusinessCode } from '../../common/utils/business-code.util';
import {
  assertNotSelfReview,
  nextMajorVersion,
} from '../../common/utils/versioning.util';
import { LovService } from '../lov/lov.service';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { WorkflowType } from '../workflow/dto/workflow.dto';
import { WorkflowOrchestrationService } from '../workflow/workflow-orchestration.service';
import {
  CreateTariffDto,
  RejectTariffDto,
  TARIFF_SEARCH_COLUMNS,
  TARIFF_SORT_COLUMNS,
  TariffConflictQueryDto,
  TariffQueryDto,
  TariffTierDto,
  UpdateTariffDto,
} from './dto/tariff.dto';
import { TariffMaster } from './entities/tariff-master.entity';
import { TariffTier } from './entities/tariff-tier.entity';
import {
  TariffApplicability,
  TariffPenaltyType,
  TariffRateType,
  TariffStatus,
  TariffVersion,
} from './entities/tariff-version.entity';
import { TARIFF_FIELD_METADATA } from './tariff-field-metadata';
import {
  ACTIVE_LOCKED_TARIFF_FIELDS,
  DEFAULT_VAT_RATE_FALLBACK,
  EDITABLE_TARIFF_STATUSES,
  LOCKABLE_TARIFF_FIELD_LABELS,
  LOCKABLE_TARIFF_FIELDS,
  SUBMITTABLE_TARIFF_STATUSES,
  TARIFF_AUDIT_MODULE_NAME,
  TARIFF_REJECTION_REASON_LOV_CATEGORY,
  TARIFF_UNIT_TYPE_COMMERCIAL,
  TARIFF_UNIT_TYPE_LOV_CATEGORY,
  TARIFF_UNIT_TYPE_RESIDENTIAL,
  TariffAuditAction,
  TariffValidationIssue,
} from './tariff.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { ISO_DATE_LENGTH } from '../../common/constants/time.constants';
import { LOCK_MODE } from '../../common/constants/database.constants';
import { ATTRIBUTE_KEY } from '../attribute/attribute.constants';

const VERSION_RESPONSE_RELATIONS = [
  'master',
  'submittedBy',
  'approvedBy',
  'tiers',
  'properties',
  'properties.community',
  'units',
  'units.property',
  'units.property.community',
  'parentVersion',
];

@Injectable()
export class TariffService {
  constructor(
    @InjectRepository(TariffMaster) private readonly masters: Repository<TariffMaster>,
    @InjectRepository(TariffVersion) private readonly versions: Repository<TariffVersion>,
    @InjectRepository(Property) private readonly propertyRepo: Repository<Property>,
    @InjectRepository(Unit) private readonly unitRepo: Repository<Unit>,
    private readonly dataSource: DataSource,
    private readonly auditService: AuditService,
    private readonly attributeService: AttributeService,
    private readonly lovService: LovService,
    private readonly workflowOrchestration: WorkflowOrchestrationService,
  ) {
    // Registers this service's own approve() as the AUTO_APPROVE handler for TARIFF workflows —
    // see WorkflowOrchestrationService.registerAutoApproveHandler's own doc comment for why this
    // direction (domain -> workflow) replaced an earlier forwardRef()-based module import.
    this.workflowOrchestration.registerAutoApproveHandler(WorkflowType.TARIFF, (id) => this.approve(id, undefined, true).then(() => undefined));
  }

  async checkConflict(query: TariffConflictQueryDto) {
    const qb = this.versions
      .createQueryBuilder('version')
      .leftJoinAndSelect('version.master', 'master')
      .leftJoinAndSelect('version.properties', 'properties')
      .leftJoinAndSelect('version.units', 'units')
      .where('version.propertyType = :propertyType', { propertyType: query.propertyType })
      .andWhere('version.status IN (:...statuses)', {
        statuses: [TariffStatus.ACTIVE, TariffStatus.PENDING, TariffStatus.REQUEST_FOR_CORRECTION],
      });

    if (query.excludeId) {
      qb.andWhere('version.id != :excludeId', { excludeId: query.excludeId });
    }
    if (query.effectiveFrom) {
      qb.andWhere('(version.effective_to IS NULL OR version.effective_to >= :from)', {
        from: query.effectiveFrom,
      });
    }
    if (query.effectiveTo) {
      qb.andWhere('(version.effective_from IS NULL OR version.effective_from <= :to)', {
        to: query.effectiveTo,
      });
    }

    const candidates = await qb.getMany();
    if (!candidates.length) {
      return { status: 'no-conflict' as const, conflictingTariff: null };
    }

    const queryPropertyIds = new Set(query.propertyIds ?? []);
    const queryUnitIds = new Set(query.unitIds ?? []);

    let unitPropertyIds = new Set<number>();
    if (query.applicability === TariffApplicability.UNIT && queryUnitIds.size) {
      const units = await this.unitRepo.find({
        where: { id: In([...queryUnitIds]) },
        relations: ['property'],
      });
      unitPropertyIds = new Set(units.map((u) => u.property.id));
    }

    const isExactMatch = (v: TariffVersion): boolean => {
      if (v.applicability !== query.applicability) return false;
      if (v.applicability === TariffApplicability.GLOBAL) return true;
      if (v.applicability === TariffApplicability.PROPERTY) {
        const existingIds = new Set(v.properties.map((p) => p.id));
        return existingIds.size === queryPropertyIds.size && [...existingIds].every((id) => queryPropertyIds.has(id));
      }
      const existingIds = new Set(v.units.map((u) => u.id));
      return existingIds.size === queryUnitIds.size && [...existingIds].every((id) => queryUnitIds.has(id));
    };

    const isBroaderScope = (v: TariffVersion): boolean => {
      if (query.applicability === TariffApplicability.GLOBAL) return false;
      if (v.applicability === TariffApplicability.GLOBAL) return true;
      if (v.applicability === TariffApplicability.PROPERTY && query.applicability === TariffApplicability.UNIT) {
        return v.properties.some((p) => unitPropertyIds.has(p.id));
      }
      return false;
    };

    const exact = candidates.find(isExactMatch);
    if (exact) {
      return { status: 'exact-conflict' as const, conflictingTariff: this.toConflictSummary(exact) };
    }

    const override = candidates.find(isBroaderScope);
    if (override) {
      return { status: 'override-warning' as const, conflictingTariff: this.toConflictSummary(override) };
    }

    return { status: 'no-conflict' as const, conflictingTariff: null };
  }

  private toConflictSummary(version: TariffVersion) {
    return {
      id: version.id,
      code: version.master?.businessCode ?? null,
      name: version.name,
      applicability: version.applicability,
    };
  }

  async getFilterMetadata() {
    const [properties, unitTypes, activeLockedFields, defaultVat] = await Promise.all([
      this.propertyRepo.find({
        relations: ['community'],
        order: { name: SORT_ORDER.ASC },
      }),
      this.lovService.findByCategory(TARIFF_UNIT_TYPE_LOV_CATEGORY),
      this.getActiveLockedFields(),
      this.getDefaultVat(),
    ]);

    return {
      statuses: Object.values(TariffStatus).map((value) => ({ value, label: this.labelize(value) })),
      propertyTypes: unitTypes.map((v) => ({ value: v.code, label: v.label })),
      rateTypes: Object.values(TariffRateType).map((value) => ({ value, label: this.labelize(value) })),
      applicabilities: Object.values(TariffApplicability).map((value) => ({ value, label: this.labelize(value) })),
      properties: properties.map((property) => ({
        id: property.id,
        name: property.name,
        communityName: property.community?.name ?? null,
      })),
      fieldMetadata: TARIFF_FIELD_METADATA,
      activeLockedFields,
      defaultVat,
      lockableFields: ACTIVE_LOCKED_TARIFF_FIELDS.map((field) => ({
        value: field,
        label: LOCKABLE_TARIFF_FIELD_LABELS[field] ?? field,
      })),
    };
  }

  async getStats() {
    const [statusCounts, total] = await Promise.all([
      this.versions
        .createQueryBuilder('version')
        .select('version.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .groupBy('version.status')
        .getRawMany<{ status: TariffStatus; count: string }>(),
      this.versions.count(),
    ]);
    const countFor = (status: TariffStatus) => Number(statusCounts.find((row) => row.status === status)?.count ?? 0);
    const active = countFor(TariffStatus.ACTIVE);
    const pending = countFor(TariffStatus.PENDING);
    const inactive = countFor(TariffStatus.INACTIVE);
    const rejected = countFor(TariffStatus.REJECTED);
    const draft = countFor(TariffStatus.DRAFT);
    const requestForCorrection = countFor(TariffStatus.REQUEST_FOR_CORRECTION);
    const deprecated = countFor(TariffStatus.DEPRECATED);
    const expired = countFor(TariffStatus.EXPIRED);

    const rawBreakdown = await this.versions
      .createQueryBuilder('version')
      .select('version.applicability', 'applicability')
      .addSelect('version.property_type', 'propertyType')
      .addSelect('COUNT(*)', 'count')
      .where('version.status = :status', { status: TariffStatus.ACTIVE })
      .groupBy('version.applicability')
      .addGroupBy('version.property_type')
      .getRawMany<{ applicability: string; propertyType: string; count: string }>();

    const applicabilityBreakdown = Object.values(TariffApplicability).map((applicability) => {
      const row = { applicability: this.labelize(applicability), residential: 0, commercial: 0 };
      rawBreakdown
        .filter((entry) => entry.applicability === applicability)
        .forEach((entry) => {
          if (entry.propertyType === TARIFF_UNIT_TYPE_RESIDENTIAL) row.residential = Number(entry.count);
          if (entry.propertyType === TARIFF_UNIT_TYPE_COMMERCIAL) row.commercial = Number(entry.count);
        });
      return row;
    });

    return {
      total,
      active,
      pending,
      inactive,
      rejected,
      draft,
      requestForCorrection,
      deprecated,
      expired,
      statusDistribution: [
        { key: 'draft', label: 'Draft', value: draft },
        { key: 'pending', label: 'Pending', value: pending },
        { key: 'requestForCorrection', label: 'Request for Correction', value: requestForCorrection },
        { key: 'active', label: 'Active', value: active },
        { key: 'inactive', label: 'Inactive', value: inactive },
        { key: 'deprecated', label: 'Deprecated', value: deprecated },
        { key: 'expired', label: 'Expired', value: expired },
        { key: 'rejected', label: 'Rejected', value: rejected },
      ],
      applicabilityBreakdown,
    };
  }

  async findAll(query: TariffQueryDto) {
    const qb = this.versions
      .createQueryBuilder('version')
      .leftJoinAndSelect('version.master', 'master')
      .leftJoinAndSelect('version.submittedBy', 'submittedBy')
      .leftJoinAndSelect('version.approvedBy', 'approvedBy')
      .leftJoinAndSelect('version.properties', 'properties');

    applySearch(qb, TARIFF_SEARCH_COLUMNS, query.search);
    if (query.status) qb.andWhere('version.status = :status', { status: query.status });
    if (query.propertyType) {
      qb.andWhere('version.property_type = :propertyType', { propertyType: query.propertyType });
    }
    if (query.rateType) qb.andWhere('version.rate_type = :rateType', { rateType: query.rateType });
    if (query.applicability) {
      qb.andWhere('version.applicability = :applicability', { applicability: query.applicability });
    }

    // ORDER BY only ever from the allowlist (TARIFF_SORT_COLUMNS); `version.id` keeps pages stable when many rows share the sort value.
    applySort(qb, TARIFF_SORT_COLUMNS, query, { key: 'createdAt' }, 'version.id');

    const result = await paginate(qb, query);

    const counts = await this.getRelationCounts(result.items.map((v) => v.id));

    return {
      ...result,
      items: result.items.map((version) => this.mapToResponse(version, false, counts.get(version.id))),
    };
  }

  private async getRelationCounts(versionIds: number[]): Promise<Map<number, { tierCount: number; unitCount: number }>> {
    if (!versionIds.length) return new Map();
    const rows = await this.dataSource.query(
      `SELECT v.id,
              COUNT(DISTINCT t.id) AS tierCount,
              COUNT(DISTINCT u.unit_id) AS unitCount
       FROM tariff_versions v
       LEFT JOIN tariff_tiers t ON t.tariff_id = v.id
       LEFT JOIN tariff_units u ON u.tariff_id = v.id
       WHERE v.id IN (?)
       GROUP BY v.id`,
      [versionIds],
    );
    return new Map(rows.map((r: any) => [Number(r.id), { tierCount: Number(r.tierCount), unitCount: Number(r.unitCount) }]));
  }

  async findOne(id: number) {
    const version = await this.versions.findOne({
      where: { id },
      relations: VERSION_RESPONSE_RELATIONS,
    });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
    return this.mapToResponse(version, true);
  }

  async getVersionHistory(id: number) {
    const version = await this.versions.findOne({ where: { id } });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);

    const lineage = await this.versions.find({
      where: { masterId: version.masterId },
      relations: ['submittedBy', 'approvedBy'],
      order: { id: SORT_ORDER.ASC },
    });

    return lineage.map((v) => ({
      id: v.id,
      version: v.version,
      status: v.status,
      isCurrent: v.id === version.id,
      effectiveFrom: v.effectiveFrom,
      effectiveTo: v.effectiveTo,
      submittedBy: this.formatUserName(v.submittedBy),
      submittedOn: v.submittedOn,
      approvedBy: this.formatUserName(v.approvedBy),
      approvalDate: v.approvalDate,
      createdAt: v.createdAt,
    }));
  }


  private async assertValidUnitType(propertyType: string): Promise<void> {
    const validValues = await this.lovService.findByCategory(TARIFF_UNIT_TYPE_LOV_CATEGORY);
    if (!validValues.some((v) => v.code === propertyType)) {
      throw new BadRequestException(
        `"${propertyType}" is not a configured unit type. Add it under Lookup Field Master (TARIFF_UNIT_TYPE) first.`,
      );
    }
  }

  private async assertValidRejectionReason(rejectionReason: string): Promise<void> {
    const validValues = await this.lovService.findByCategory(TARIFF_REJECTION_REASON_LOV_CATEGORY);
    if (!validValues.some((v) => v.code === rejectionReason)) {
      throw new BadRequestException(
        `"${rejectionReason}" is not a configured rejection reason. Add it under Lookup Field Master (TARIFF_REJECTION_REASON) first.`,
      );
    }
  }

  private assertTiersValid(tiers: TariffTierDto[]): TariffTierDto[] {
    const sorted = [...tiers].sort((a, b) => a.minKwh - b.minKwh);
    sorted.forEach((tier, index) => {
      const isLast = index === sorted.length - 1;
      if (!isLast && (tier.maxKwh === null || tier.maxKwh === undefined)) {
        throw new BadRequestException(
          `Tier ${index + 1} (${tier.minKwh}–${tier.maxKwh ?? '∞'} kWh) must have a maximum — only the last tier may be open-ended.`,
        );
      }
      if (index > 0) {
        const previous = sorted[index - 1];
        if (tier.minKwh < (previous.maxKwh ?? 0)) {
          throw new BadRequestException(
            `Tier ${index + 1}'s minimum (${tier.minKwh} kWh) overlaps tier ${index}'s range (up to ${previous.maxKwh} kWh).`,
          );
        }
      }
    });
    return sorted;
  }

  async create(dto: CreateTariffDto, actorId?: number) {
    await this.assertValidUnitType(dto.propertyType);
    const sortedTiers = dto.rateType === TariffRateType.TIERED && dto.tiers && dto.tiers.length > 0
      ? this.assertTiersValid(dto.tiers)
      : undefined;

    const defaultVat = await this.getDefaultVat();

    const savedId = await this.dataSource.transaction(async (manager) => {
      let master = await manager.save(TariffMaster, manager.create(TariffMaster, {}));
      master.businessCode = generateBusinessCode(BUSINESS_CODE_PREFIXES.TARIFF, master.id);
      master = await manager.save(TariffMaster, master);

      const version = manager.create(TariffVersion, {
        masterId: master.id,
        name: dto.name,
        status: TariffStatus.DRAFT,
        version: '1.0',
        propertyType: dto.propertyType,
        rateType: dto.rateType,
        applicability: dto.applicability,
        flatRate: dto.rateType === TariffRateType.FLAT ? dto.flatRate : null,
        billingServiceFee: dto.billingServiceFee ?? 0,
        activationFee: dto.activationFee ?? 0,
        securityDeposit: dto.securityDeposit ?? 0,
        ownerLeaseoutSecurityDeposit: dto.ownerLeaseoutSecurityDeposit ?? 0,
        latePaymentPenaltyType: dto.latePaymentPenaltyType ?? TariffPenaltyType.FLAT,
        latePaymentPenalty: dto.latePaymentPenalty ?? 0,
        disconnectionFee: dto.disconnectionFee ?? 0,
        reconnectionFee: dto.reconnectionFee ?? 0,
        tamperingPenalty: dto.tamperingPenalty ?? 0,
        bouncedChequeFee: dto.bouncedChequeFee ?? 0,
        nocFee: dto.nocFee ?? 0,
        moveOutFee: dto.moveOutFee ?? 0,
        meterVerificationFee: dto.meterVerificationFee ?? 0,
        meterRentalEnabled: dto.meterRentalEnabled ?? false,
        meterRentalFee: dto.meterRentalFee ?? 0,
        vat: dto.vat ?? defaultVat,
        vatRegistrationNumber: dto.vatRegistrationNumber ?? null,
        vatApplicableFees: dto.vatApplicableFees ?? null,
        effectiveFrom: dto.effectiveFrom ?? null,
        effectiveTo: dto.effectiveTo ?? null,
        description: dto.description ?? null,
      });

      if (dto.applicability === TariffApplicability.PROPERTY && dto.propertyIds?.length) {
        version.properties = await this.findPropertiesOrFail(manager, dto.propertyIds);
      }
      if (dto.applicability === TariffApplicability.UNIT && dto.unitIds?.length) {
        version.units = await this.findUnitsOrFail(manager, dto.unitIds);
      }

      const saved = await manager.save(TariffVersion, version);

      if (sortedTiers) {
        const tierRows = sortedTiers.map((tier, index) =>
          manager.create(TariffTier, {
            version: saved,
            tierOrder: index + 1,
            minKwh: tier.minKwh,
            maxKwh: tier.maxKwh ?? null,
            ratePerKwh: tier.ratePerKwh,
          }),
        );
        await manager.save(TariffTier, tierRows);
      }

      await this.audit(TariffAuditAction.CREATE, saved.id, null, saved, actorId);

      return saved.id;
    });

    return this.findOne(savedId);
  }

  async update(id: number, dto: UpdateTariffDto, actorId?: number) {
    const version = await this.versions.findOne({
      where: { id },
      relations: ['tiers', 'properties', 'units', 'submittedBy'],
    });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);

    if (!EDITABLE_TARIFF_STATUSES.has(version.status)) {
      throw new BadRequestException(
        version.status === TariffStatus.PENDING
          ? 'A tariff awaiting approval is read-only — approve, reject, or wait for a decision.'
          : version.status === TariffStatus.ACTIVE
            ? 'An approved tariff is read-only — deprecate it or create a new version to make changes.'
            : `A tariff with status "${this.labelize(version.status)}" is read-only and cannot be edited.`,
      );
    }

    if (dto.propertyType) {
      await this.assertValidUnitType(dto.propertyType);
    }

    const rateType = dto.rateType ?? version.rateType;
    const sortedTiers = rateType === TariffRateType.TIERED && dto.tiers
      ? this.assertTiersValid(dto.tiers)
      : undefined;

    const oldValue = { ...version };

    await this.dataSource.transaction(async (manager) => {
      const applicability = dto.applicability ?? version.applicability;

      Object.assign(version, {
        name: dto.name ?? version.name,
        propertyType: dto.propertyType ?? version.propertyType,
        rateType,
        applicability,
        flatRate: rateType === TariffRateType.FLAT ? dto.flatRate ?? version.flatRate : null,
        billingServiceFee: dto.billingServiceFee ?? version.billingServiceFee,
        activationFee: dto.activationFee ?? version.activationFee,
        securityDeposit: dto.securityDeposit ?? version.securityDeposit,
        ownerLeaseoutSecurityDeposit: dto.ownerLeaseoutSecurityDeposit ?? version.ownerLeaseoutSecurityDeposit,
        latePaymentPenaltyType: dto.latePaymentPenaltyType ?? version.latePaymentPenaltyType,
        latePaymentPenalty: dto.latePaymentPenalty ?? version.latePaymentPenalty,
        disconnectionFee: dto.disconnectionFee ?? version.disconnectionFee,
        reconnectionFee: dto.reconnectionFee ?? version.reconnectionFee,
        tamperingPenalty: dto.tamperingPenalty ?? version.tamperingPenalty,
        bouncedChequeFee: dto.bouncedChequeFee ?? version.bouncedChequeFee,
        nocFee: dto.nocFee ?? version.nocFee,
        moveOutFee: dto.moveOutFee ?? version.moveOutFee,
        meterVerificationFee: dto.meterVerificationFee ?? version.meterVerificationFee,
        meterRentalEnabled: dto.meterRentalEnabled ?? version.meterRentalEnabled,
        meterRentalFee: dto.meterRentalFee ?? version.meterRentalFee,
        vat: dto.vat ?? version.vat,
        vatRegistrationNumber: dto.vatRegistrationNumber ?? version.vatRegistrationNumber,
        vatApplicableFees: dto.vatApplicableFees ?? version.vatApplicableFees,
        effectiveFrom: dto.effectiveFrom ?? version.effectiveFrom,
        effectiveTo: dto.effectiveTo ?? version.effectiveTo,
        description: dto.description ?? version.description,
      });

      if (applicability === TariffApplicability.PROPERTY && dto.propertyIds) {
        version.properties = await this.findPropertiesOrFail(manager, dto.propertyIds);
      } else if (applicability !== TariffApplicability.PROPERTY) {
        version.properties = [];
      }
      if (applicability === TariffApplicability.UNIT && dto.unitIds) {
        version.units = await this.findUnitsOrFail(manager, dto.unitIds);
      } else if (applicability !== TariffApplicability.UNIT) {
        version.units = [];
      }

      const saved = await manager.save(TariffVersion, version);

      if (sortedTiers) {
        await manager.delete(TariffTier, { version: { id } });
        const tierRows = sortedTiers.map((tier, index) =>
          manager.create(TariffTier, {
            version: saved,
            tierOrder: index + 1,
            minKwh: tier.minKwh,
            maxKwh: tier.maxKwh ?? null,
            ratePerKwh: tier.ratePerKwh,
          }),
        );
        await manager.save(TariffTier, tierRows);
      } else if (rateType === TariffRateType.FLAT) {
        await manager.delete(TariffTier, { version: { id } });
      }

      await this.audit(
        TariffAuditAction.UPDATE,
        id,
        oldValue,
        { ...saved, changeReason: dto.changeReason ?? null },
        actorId,
      );
    });

    return this.findOne(id);
  }

  async submit(id: number, actorId?: number) {
    const version = await this.versions.findOne({
      where: { id },
      relations: ['tiers', 'properties', 'units'],
    });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
    if (!SUBMITTABLE_TARIFF_STATUSES.has(version.status)) {
      throw new BadRequestException('Only a draft, corrected, or rejected tariff can be submitted for approval');
    }

    const issues = this.getValidationIssues(version);
    if (issues.length) {
      throw new BadRequestException({
        message: 'This tariff is incomplete and cannot be submitted for approval yet.',
        issues,
      });
    }

    const conflict = await this.checkConflict({
      propertyType: version.propertyType,
      applicability: version.applicability,
      propertyIds: version.properties?.map((p) => p.id),
      unitIds: version.units?.map((u) => u.id),
      effectiveFrom: version.effectiveFrom ?? undefined,
      effectiveTo: version.effectiveTo ?? undefined,
      excludeId: version.id,
    } as TariffConflictQueryDto);
    if (conflict.status === 'exact-conflict') {
      throw new BadRequestException(
        `Cannot submit for approval — "${conflict.conflictingTariff?.name}" already covers this exact scope and date range.`,
      );
    }

    const oldValue = { ...version };
    version.status = TariffStatus.PENDING;
    version.submittedOn = new Date().toISOString().slice(0, ISO_DATE_LENGTH);
    if (actorId) version.submittedBy = { id: actorId } as any;
    version.rejectionReason = null;
    version.rejectionNotes = null;

    // Wrapped in a transaction so the Workflow instance (if TARIFF has an ACTIVE definition) is
    // created atomically with the status flip — a workflow instance must never exist without its
    // corresponding tariff actually being PENDING, or vice versa. startInstance() itself is a
    // complete no-op when no ACTIVE definition exists, so a tariff with Workflow not configured
    // behaves exactly as before this engine existed (see WorkflowOrchestrationService's own doc
    // comment on this backward-compatibility guarantee).
    await this.dataSource.transaction(async (manager) => {
      const saved = await manager.save(TariffVersion, version);
      await this.workflowOrchestration.startInstance(WorkflowType.TARIFF, id, actorId, manager);
      await this.audit(TariffAuditAction.SUBMIT, id, oldValue, saved, actorId, manager);
    });

    return this.findOne(id);
  }

  // `isSystemActor` — true ONLY when called from WorkflowSlaSchedulerService's AUTO_APPROVE path
  // (never from the controller — the HTTP layer never passes a 3rd argument here). Threads straight
  // through to assertCanAct, which is the only place this flag changes behavior (skips the human
  // role-match; see that method's own doc comment). Everything else in this method — the row lock,
  // the PENDING-status check, self-review (a no-op anyway when actorId is undefined), the ACTIVE
  // transition at the final level, the audit call — runs completely unchanged, so a system-triggered
  // approval produces byte-for-byte the same domain state a human final approval would.
  async approve(id: number, actorId?: number, isSystemActor = false) {
    return this.dataSource.transaction(async (manager) => {
      // Workflow's OWN check first — "is this your turn" — before any domain-specific logic runs,
      // so a wrong-level/wrong-role call fails fast without touching domain state (requirement §5).
      // This is NOT a replacement for PermissionGuard's own "can this role ever approve a Tariff"
      // check, which has already run, unconditionally, before this controller method was even
      // entered — assertCanAct only ever compares roles against the configured level, it never
      // re-queries role_permissions itself (see that method's own doc comment).
      const workflowContext = await this.workflowOrchestration.assertCanAct(WorkflowType.TARIFF, id, actorId, manager, isSystemActor);

      const version = await manager
        .createQueryBuilder(TariffVersion, 'v')
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .leftJoinAndSelect('v.submittedBy', 'submittedBy')
        .where('v.id = :id', { id })
        .getOne();
      if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
      if (version.status !== TariffStatus.PENDING) {
        throw new BadRequestException('Only pending tariffs can be approved');
      }
      assertNotSelfReview(version.submittedBy?.id, actorId, 'approved');

      const oldValue = { ...version };

      // The domain's own terminal transition (PENDING -> ACTIVE) only runs at the workflow's FINAL
      // level — see WorkflowOrchestrationService's own doc comment and the architecture design's
      // state-machine section. An intermediate-level approval records progress in the workflow
      // instance only; the tariff itself stays PENDING until the last configured approver acts.
      // When no workflow is configured (workflowContext.instance === null), isFinalLevel is always
      // true, so this branch always runs — byte-for-byte the pre-engine behavior.
      if (workflowContext.isFinalLevel) {
        version.status = TariffStatus.ACTIVE;
        if (actorId) version.approvedBy = { id: actorId } as any;
        version.approvalDate = new Date().toISOString().slice(0, ISO_DATE_LENGTH);
      }
      const saved = await manager.save(TariffVersion, version);

      await this.workflowOrchestration.recordApproval(
        workflowContext, actorId,
        isSystemActor ? 'Auto-approved by system — SLA breach, no human action taken on this level.' : undefined,
        manager,
      );
      await this.audit(TariffAuditAction.APPROVE, id, oldValue, saved, actorId, manager);
      return saved.id;
    }).then((savedId) => this.findOne(savedId));
  }

  async reject(id: number, dto: RejectTariffDto, actorId?: number) {
    return this.dataSource.transaction(async (manager) => {
      const workflowContext = await this.workflowOrchestration.assertCanAct(WorkflowType.TARIFF, id, actorId, manager);

      const version = await manager
        .createQueryBuilder(TariffVersion, 'v')
        .setLock(LOCK_MODE.PESSIMISTIC_WRITE)
        .leftJoinAndSelect('v.submittedBy', 'submittedBy')
        .where('v.id = :id', { id })
        .getOne();
      if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
      if (version.status !== TariffStatus.PENDING) {
        throw new BadRequestException('Only pending tariffs can be rejected');
      }
      await this.assertValidRejectionReason(dto.rejectionReason);
      assertNotSelfReview(version.submittedBy?.id, actorId, 'rejected');

      const oldValue = { ...version };
      // A rejection at ANY level ends the whole workflow journey immediately — never a partial
      // "send back to a lower level" (requirement §12: do not invent new rejection semantics; the
      // existing domain REJECTED status already means exactly this).
      version.status = TariffStatus.REJECTED;
      version.rejectionReason = dto.rejectionReason;
      version.rejectionNotes = dto.rejectionNotes;
      if (actorId) version.approvedBy = { id: actorId } as any;
      version.approvalDate = new Date().toISOString().slice(0, ISO_DATE_LENGTH);
      const saved = await manager.save(TariffVersion, version);

      await this.workflowOrchestration.recordRejection(workflowContext, actorId, dto.rejectionNotes ?? dto.rejectionReason, manager);
      await this.audit(TariffAuditAction.REJECT, id, oldValue, saved, actorId, manager);
      return saved.id;
    }).then((savedId) => this.findOne(savedId));
  }

  async deactivate(id: number, actorId?: number) {
    const version = await this.versions.findOne({ where: { id } });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
    if (version.status !== TariffStatus.ACTIVE) {
      throw new BadRequestException('Only an active tariff can be deactivated — a pending one is locked until it is approved or rejected.');
    }
    const oldValue = { ...version };
    version.status = TariffStatus.INACTIVE;
    const saved = await this.versions.save(version);
    await this.audit(TariffAuditAction.DEACTIVATE, id, oldValue, saved, actorId);
    return this.findOne(id);
  }

  async reactivate(id: number, actorId?: number) {
    const version = await this.versions.findOne({ where: { id }, relations: ['properties', 'units'] });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
    if (version.status !== TariffStatus.INACTIVE) {
      throw new BadRequestException('Only inactive tariffs can be reactivated');
    }

    const conflictCheckEnabled = (await this.attributeService.getValueByKey(ATTRIBUTE_KEY.TARIFF_REACTIVATION_CONFLICT_CHECK)) !== 'false';
    if (conflictCheckEnabled) {
      const result = await this.checkConflict({
        propertyType: version.propertyType,
        applicability: version.applicability,
        propertyIds: version.properties?.map((p) => p.id),
        unitIds: version.units?.map((u) => u.id),
        effectiveFrom: version.effectiveFrom ?? undefined,
        effectiveTo: version.effectiveTo ?? undefined,
        excludeId: version.id,
      } as TariffConflictQueryDto);
      if (result.status === 'exact-conflict') {
        throw new BadRequestException(
          `Cannot reactivate — "${result.conflictingTariff?.name}" already covers this exact scope and date range.`,
        );
      }
    }

    const oldValue = { ...version };
    version.status = TariffStatus.ACTIVE;
    const saved = await this.versions.save(version);
    await this.audit(TariffAuditAction.REACTIVATE, id, oldValue, saved, actorId);
    return this.findOne(id);
  }

  async deprecate(id: number, actorId?: number) {
    const version = await this.versions.findOne({ where: { id } });
    if (!version) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
    if (version.status !== TariffStatus.ACTIVE) {
      throw new BadRequestException('Only active tariffs can be deprecated');
    }
    const oldValue = { ...version };
    version.status = TariffStatus.DEPRECATED;
    const saved = await this.versions.save(version);
    await this.audit(TariffAuditAction.DEPRECATE, id, oldValue, saved, actorId);
    return this.findOne(id);
  }

  async newVersion(id: number, actorId?: number) {
    const source = await this.versions.findOne({
      where: { id },
      relations: ['tiers', 'properties', 'units'],
    });
    if (!source) throw new NotFoundException(ERROR_MESSAGES.TARIFF_NOT_FOUND);
    if (source.status !== TariffStatus.ACTIVE) {
      throw new BadRequestException('A new version can only be created from an active tariff');
    }

    const newId = await this.dataSource.transaction(async (manager) => {
      const clone = manager.create(TariffVersion, {
        masterId: source.masterId,
        name: source.name,
        status: TariffStatus.DRAFT,
        version: nextMajorVersion(source.version),
        parentVersion: { id: source.id } as TariffVersion,
        propertyType: source.propertyType,
        rateType: source.rateType,
        applicability: source.applicability,
        flatRate: source.flatRate,
        billingServiceFee: source.billingServiceFee,
        activationFee: source.activationFee,
        securityDeposit: source.securityDeposit,
        ownerLeaseoutSecurityDeposit: source.ownerLeaseoutSecurityDeposit,
        latePaymentPenaltyType: source.latePaymentPenaltyType,
        latePaymentPenalty: source.latePaymentPenalty,
        disconnectionFee: source.disconnectionFee,
        reconnectionFee: source.reconnectionFee,
        tamperingPenalty: source.tamperingPenalty,
        bouncedChequeFee: source.bouncedChequeFee,
        nocFee: source.nocFee,
        moveOutFee: source.moveOutFee,
        meterVerificationFee: source.meterVerificationFee,
        meterRentalEnabled: source.meterRentalEnabled,
        meterRentalFee: source.meterRentalFee,
        vat: source.vat,
        vatRegistrationNumber: source.vatRegistrationNumber,
        vatApplicableFees: source.vatApplicableFees,
        effectiveFrom: null,
        effectiveTo: source.effectiveTo,
        description: source.description,
        properties: source.properties,
        units: source.units,
      });

      const saved = await manager.save(TariffVersion, clone);

      if (source.rateType === TariffRateType.TIERED && source.tiers?.length) {
        const tierRows = source.tiers.map((tier) =>
          manager.create(TariffTier, {
            version: saved,
            tierOrder: tier.tierOrder,
            minKwh: tier.minKwh,
            maxKwh: tier.maxKwh,
            ratePerKwh: tier.ratePerKwh,
          }),
        );
        await manager.save(TariffTier, tierRows);
      }

      await this.audit(
        TariffAuditAction.CREATE_VERSION,
        saved.id,
        { sourceId: source.id, sourceVersion: source.version },
        saved,
        actorId,
      );

      return saved.id;
    });

    return this.findOne(newId);
  }

  private async audit(
    action: TariffAuditAction,
    entityId: number,
    oldValue: unknown,
    newValue: unknown,
    actorId?: number,
    manager?: EntityManager,
  ): Promise<void> {
    await this.auditService.record(
      {
        moduleName: TARIFF_AUDIT_MODULE_NAME,
        entityId,
        action,
        oldValue,
        newValue,
        performedBy: actorId,
      },
      manager,
    );
  }

  private async getActiveLockedFields(): Promise<(keyof UpdateTariffDto)[]> {
    const raw = await this.attributeService.getValueByKey(ATTRIBUTE_KEY.TARIFF_ACTIVE_LOCKED_FIELDS);
    if (!raw?.trim()) return ACTIVE_LOCKED_TARIFF_FIELDS;

    const fields = raw
      .split(',')
      .map((field) => field.trim())
      .filter((field): field is keyof UpdateTariffDto => LOCKABLE_TARIFF_FIELDS.has(field));

    return fields.length ? fields : ACTIVE_LOCKED_TARIFF_FIELDS;
  }

  private async getDefaultVat(): Promise<number> {
    const value = await this.attributeService.getValueByKey(ATTRIBUTE_KEY.TARIFF_DEFAULT_VAT_RATE);
    const parsed = value !== null ? Number(value) : NaN;
    return Number.isFinite(parsed) ? parsed : DEFAULT_VAT_RATE_FALLBACK;
  }

  private async findPropertiesOrFail(manager: EntityManager, propertyIds: number[]): Promise<Property[]> {
    const properties = await manager.findBy(Property, { id: In(propertyIds) });
    const foundIds = new Set(properties.map((p) => p.id));
    const missingIds = propertyIds.filter((id) => !foundIds.has(id));
    if (missingIds.length) {
      throw new BadRequestException(`Property not found: ${missingIds.join(', ')}`);
    }
    return properties;
  }

  private async findUnitsOrFail(manager: EntityManager, unitIds: number[]): Promise<Unit[]> {
    const units = await manager.findBy(Unit, { id: In(unitIds) });
    const foundIds = new Set(units.map((u) => u.id));
    const missingIds = unitIds.filter((id) => !foundIds.has(id));
    if (missingIds.length) {
      throw new BadRequestException(`Unit not found: ${missingIds.join(', ')}`);
    }
    return units;
  }

  private getValidationIssues(
    version: TariffVersion,
    counts?: { tierCount: number; unitCount: number },
  ): TariffValidationIssue[] {
    const issues: Array<{ field: string; message: string }> = [];
    const hasTiers = counts ? counts.tierCount > 0 : !!version.tiers?.length;
    const hasUnits = counts ? counts.unitCount > 0 : !!version.units?.length;

    if (!version.name?.trim()) {
      issues.push({ field: 'name', message: 'Tariff name is required.' });
    }

    if (!version.effectiveFrom) {
      issues.push({ field: 'effectiveFrom', message: 'Effective from date is required.' });
    }

    if (version.rateType === TariffRateType.FLAT) {
      if (version.flatRate === null || version.flatRate === undefined) {
        issues.push({ field: 'flatRate', message: 'A flat rate per kWh is required.' });
      }
    } else if (version.rateType === TariffRateType.TIERED) {
      if (!hasTiers) {
        issues.push({ field: 'tiers', message: 'At least one consumption tier is required.' });
      }
    }

    if (version.applicability === TariffApplicability.PROPERTY && !version.properties?.length) {
      issues.push({ field: 'propertyIds', message: 'At least one property must be selected.' });
    } else if (version.applicability === TariffApplicability.UNIT && !hasUnits) {
      issues.push({ field: 'unitIds', message: 'At least one unit must be selected.' });
    }

    if (Number(version.vat) > 0 && !version.vatRegistrationNumber) {
      issues.push({ field: 'vatRegistrationNumber', message: 'A VAT registration number (TRN) is required when VAT is greater than 0%.' });
    }

    return issues.map((issue) => ({ ...issue, step: TARIFF_FIELD_METADATA[issue.field]?.step ?? 0 }));
  }

  private labelize(value: string) {
    return value
      .split('_')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  private formatUserName(user?: { firstName: string; lastName: string } | null): string | null {
    return user ? `${user.firstName} ${user.lastName}`.trim() : null;
  }

  private mapToResponse(
    version: TariffVersion,
    includeTiers = false,
    counts?: { tierCount: number; unitCount: number },
  ) {
    const validationIssues = this.getValidationIssues(version, counts);

    return {
      id: version.id,
      masterId: version.master?.id ?? null,
      code: version.master?.businessCode ?? null,
      name: version.name,
      status: version.status,
      version: version.version,
      parentTariffId: version.parentVersion?.id ?? null,
      propertyType: version.propertyType,
      rateType: version.rateType,
      applicability: version.applicability,
      flatRate: version.flatRate !== null && version.flatRate !== undefined ? Number(version.flatRate) : null,
      tiers: includeTiers
        ? (version.tiers ?? [])
            .sort((a, b) => a.tierOrder - b.tierOrder)
            .map((tier) => ({
              minKwh: Number(tier.minKwh),
              maxKwh: tier.maxKwh === null || tier.maxKwh === undefined ? null : Number(tier.maxKwh),
              ratePerKwh: Number(tier.ratePerKwh),
            }))
        : undefined,
      billingServiceFee: Number(version.billingServiceFee),
      activationFee: Number(version.activationFee),
      securityDeposit: Number(version.securityDeposit),
      ownerLeaseoutSecurityDeposit: Number(version.ownerLeaseoutSecurityDeposit),
      latePaymentPenaltyType: version.latePaymentPenaltyType,
      latePaymentPenalty: Number(version.latePaymentPenalty),
      disconnectionFee: Number(version.disconnectionFee),
      reconnectionFee: Number(version.reconnectionFee),
      tamperingPenalty: Number(version.tamperingPenalty),
      bouncedChequeFee: Number(version.bouncedChequeFee),
      nocFee: Number(version.nocFee),
      moveOutFee: Number(version.moveOutFee),
      meterVerificationFee: Number(version.meterVerificationFee),
      meterRentalEnabled: version.meterRentalEnabled,
      meterRentalFee: Number(version.meterRentalFee),
      vat: Number(version.vat),
      vatRegistrationNumber: version.vatRegistrationNumber ?? null,
      vatApplicableFees: version.vatApplicableFees ?? [],
      effectiveFrom: version.effectiveFrom,
      effectiveTo: version.effectiveTo,
      description: version.description,
      submittedBy: this.formatUserName(version.submittedBy),
      submittedById: version.submittedBy?.id ?? null,
      submittedOn: version.submittedOn,
      approvedBy: this.formatUserName(version.approvedBy),
      approvalDate: version.approvalDate,
      rejectionReason: version.rejectionReason,
      rejectionNotes: version.rejectionNotes,
      properties: (version.properties ?? []).map((property) => ({
        id: property.id,
        name: property.name,
        communityId: property.community?.id ?? null,
        communityName: property.community?.name ?? null,
      })),
      units: (version.units ?? []).map((unit) => ({
        id: unit.id,
        unitNumber: unit.unitNumber,
        propertyId: unit.property?.id ?? null,
        propertyName: unit.property?.name ?? null,
        communityId: unit.property?.community?.id ?? null,
        communityName: unit.property?.community?.name ?? null,
      })),
      isComplete: validationIssues.length === 0,
      validationIssues,
      isEditable: EDITABLE_TARIFF_STATUSES.has(version.status),
      isSubmittable: SUBMITTABLE_TARIFF_STATUSES.has(version.status),
      createdAt: version.createdAt,
    };
  }

  /**
   * Resolve the single ACTIVE tariff version that governs a given unit, for the Registration
   * module's deposit-gate calc (spec §6.3, §10). Precedence: unit-level scope wins over
   * property-level, which wins over a global (estate-wide) tariff for the unit's propertyType.
   * Returns `null` when nothing active covers the unit — the caller must treat that as a genuine
   * "no tariff resolves" block, never fall back to a guessed amount.
   */
  async resolveForUnit(unitId: number): Promise<TariffVersion | null> {
    const unit = await this.unitRepo.findOne({
      where: { id: unitId },
      relations: { property: true },
    });
    if (!unit) return null;

    // A tariff's `propertyType` is drawn from the TARIFF_UNIT_TYPE LOV (residential/commercial —
    // see assertValidUnitType), the same coarse classification as Property.propertyType — NOT
    // Unit.unitType (apartment/studio/office/shop/garage), which is a disjoint value set that can
    // never match here. Every scope tier resolves through the unit's OWNING PROPERTY's type.
    const propertyType = unit.property.propertyType;

    const unitScoped = await this.versions
      .createQueryBuilder('version')
      .innerJoin('version.units', 'unit', 'unit.id = :unitId', { unitId })
      .where('version.status = :status', { status: TariffStatus.ACTIVE })
      .andWhere('version.applicability = :applicability', { applicability: TariffApplicability.UNIT })
      .andWhere('version.propertyType = :propertyType', { propertyType })
      .getOne();
    if (unitScoped) return unitScoped;

    const propertyScoped = await this.versions
      .createQueryBuilder('version')
      .innerJoin('version.properties', 'property', 'property.id = :propertyId', { propertyId: unit.property.id })
      .where('version.status = :status', { status: TariffStatus.ACTIVE })
      .andWhere('version.applicability = :applicability', { applicability: TariffApplicability.PROPERTY })
      .andWhere('version.propertyType = :propertyType', { propertyType })
      .getOne();
    if (propertyScoped) return propertyScoped;

    const globalScoped = await this.versions.findOne({
      where: {
        status: TariffStatus.ACTIVE,
        applicability: TariffApplicability.GLOBAL,
        propertyType,
      },
    });
    return globalScoped ?? null;
  }

  /**
   * Batched sibling of resolveForUnit, for callers resolving tariff coverage for MANY units at
   * once (e.g. BillingReadinessService evaluating every billable unit in a property/estate) —
   * SAME precedence and SAME matching rule as resolveForUnit (unit-scoped > property-scoped >
   * global, each filtered by ACTIVE status and the unit's own propertyType), just computed via a
   * fixed, small number of bulk queries instead of resolveForUnit's up-to-4-queries-per-unit. This
   * does not replace resolveForUnit (still used as-is by the Registration deposit-gate calc, which
   * only ever resolves one unit at a time) — it exists so a multi-unit caller doesn't pay N times
   * the cost for the same result resolveForUnit(unitId) would give for each unit individually.
   */
  async resolveForUnits(unitIds: number[]): Promise<Map<number, TariffVersion | null>> {
    const result = new Map<number, TariffVersion | null>();
    const distinctIds = Array.from(new Set(unitIds));
    if (distinctIds.length === 0) return result;

    const units = await this.unitRepo.find({
      where: { id: In(distinctIds) },
      relations: { property: true },
    });
    for (const id of distinctIds) result.set(id, null);
    if (units.length === 0) return result;

    const propertyTypes = Array.from(new Set(units.map((u) => u.property.propertyType)));
    const propertyIds = Array.from(new Set(units.map((u) => u.property.id)));

    // One bulk fetch per scope tier (not per unit), each pre-loading exactly the join relation
    // that tier's matching depends on, so precedence can be resolved in-memory afterward — same
    // ACTIVE + propertyType filter resolveForUnit applies, just across every relevant propertyType
    // and property in a single round trip apiece instead of one round trip per unit.
    const [unitScopedVersions, propertyScopedVersions, globalScopedVersions] = await Promise.all([
      this.versions.find({
        where: { status: TariffStatus.ACTIVE, applicability: TariffApplicability.UNIT, propertyType: In(propertyTypes) },
        relations: { units: true },
      }),
      this.versions.find({
        where: { status: TariffStatus.ACTIVE, applicability: TariffApplicability.PROPERTY, propertyType: In(propertyTypes) },
        relations: { properties: true },
      }),
      this.versions.find({
        where: { status: TariffStatus.ACTIVE, applicability: TariffApplicability.GLOBAL, propertyType: In(propertyTypes) },
      }),
    ]);

    const unitScopedByUnitId = new Map<number, TariffVersion>();
    for (const version of unitScopedVersions) {
      for (const u of version.units ?? []) {
        if (!unitScopedByUnitId.has(u.id)) unitScopedByUnitId.set(u.id, version);
      }
    }

    const propertyScopedByPropertyIdAndType = new Map<string, TariffVersion>();
    for (const version of propertyScopedVersions) {
      for (const p of version.properties ?? []) {
        const key = `${p.id}::${version.propertyType}`;
        if (!propertyScopedByPropertyIdAndType.has(key)) propertyScopedByPropertyIdAndType.set(key, version);
      }
    }

    const globalScopedByType = new Map<string, TariffVersion>();
    for (const version of globalScopedVersions) {
      if (!globalScopedByType.has(version.propertyType)) globalScopedByType.set(version.propertyType, version);
    }

    for (const unit of units) {
      if (!propertyIds.includes(unit.property.id)) continue;
      const unitScoped = unitScopedByUnitId.get(unit.id);
      if (unitScoped) {
        result.set(unit.id, unitScoped);
        continue;
      }
      const propertyScoped = propertyScopedByPropertyIdAndType.get(`${unit.property.id}::${unit.property.propertyType}`);
      if (propertyScoped) {
        result.set(unit.id, propertyScoped);
        continue;
      }
      result.set(unit.id, globalScopedByType.get(unit.property.propertyType) ?? null);
    }

    return result;
  }

  // Statuses a tariff genuinely passed through while live, for historical as-of-date matching —
  // DELIBERATELY different from resolveForUnits' bare `ACTIVE` (today-only) and from checkConflict's
  // {ACTIVE, PENDING, REQUEST_FOR_CORRECTION} (present-day "would a NEW save collide with anything
  // in-flight" set). A tariff that was correct for a past billing period has very likely since been
  // superseded — its status today is DEPRECATED or EXPIRED, never still ACTIVE — so excluding those
  // would make every genuinely-historical lookup return null. DRAFT/PENDING/REQUEST_FOR_CORRECTION/
  // REJECTED never went live and are excluded regardless of what dates they carry.
  private static readonly HISTORICAL_MATCH_STATUSES = [
    TariffStatus.ACTIVE,
    TariffStatus.DEPRECATED,
    TariffStatus.EXPIRED,
  ];

  /**
   * As-of-date sibling of resolveForUnits, for historical billing — resolves whichever
   * TariffVersion's effective window actually covered `historicalDate`, not whichever is ACTIVE
   * today. Same unit > property > global precedence, same propertyType scoping. A unit whose scope
   * tier has MORE THAN ONE version covering `historicalDate` (overlapping effective periods — a
   * real data-quality defect, not a resolution-logic choice to paper over) resolves to `'ambiguous'`
   * rather than silently picking one; the caller (Historical Billing's readiness check) must treat
   * both `null` (no match) and `'ambiguous'` (more than one match) as explicit validation failures —
   * never a fallback to today's tariff, per this feature's own hard requirement.
   */
  async resolveForUnitsAsOf(
    unitIds: number[],
    historicalDate: string,
  ): Promise<Map<number, TariffVersion | null | 'ambiguous'>> {
    const result = new Map<number, TariffVersion | null | 'ambiguous'>();
    const distinctIds = Array.from(new Set(unitIds));
    if (distinctIds.length === 0) return result;

    const units = await this.unitRepo.find({
      where: { id: In(distinctIds) },
      relations: { property: true },
    });
    for (const id of distinctIds) result.set(id, null);
    if (units.length === 0) return result;

    const propertyTypes = Array.from(new Set(units.map((u) => u.property.propertyType)));
    const propertyIds = Array.from(new Set(units.map((u) => u.property.id)));

    // Same overlap predicate checkConflict already uses elsewhere in this file
    // (effective_to IS NULL OR effective_to >= :date) AND (effective_from IS NULL OR
    // effective_from <= :date) — a version with a null bound is open-ended on that side.
    const dateFilter = (qb: ReturnType<Repository<TariffVersion>['createQueryBuilder']>) =>
      qb
        .andWhere('(version.effective_to IS NULL OR version.effective_to >= :historicalDate)', { historicalDate })
        .andWhere('(version.effective_from IS NULL OR version.effective_from <= :historicalDate)', { historicalDate });

    const [unitScopedVersions, propertyScopedVersions, globalScopedVersions] = await Promise.all([
      dateFilter(
        this.versions
          .createQueryBuilder('version')
          .leftJoinAndSelect('version.units', 'units')
          .where('version.status IN (:...statuses)', { statuses: TariffService.HISTORICAL_MATCH_STATUSES })
          .andWhere('version.applicability = :applicability', { applicability: TariffApplicability.UNIT })
          .andWhere('version.propertyType IN (:...propertyTypes)', { propertyTypes }),
      ).getMany(),
      dateFilter(
        this.versions
          .createQueryBuilder('version')
          .leftJoinAndSelect('version.properties', 'properties')
          .where('version.status IN (:...statuses)', { statuses: TariffService.HISTORICAL_MATCH_STATUSES })
          .andWhere('version.applicability = :applicability', { applicability: TariffApplicability.PROPERTY })
          .andWhere('version.propertyType IN (:...propertyTypes)', { propertyTypes }),
      ).getMany(),
      dateFilter(
        this.versions
          .createQueryBuilder('version')
          .where('version.status IN (:...statuses)', { statuses: TariffService.HISTORICAL_MATCH_STATUSES })
          .andWhere('version.applicability = :applicability', { applicability: TariffApplicability.GLOBAL })
          .andWhere('version.propertyType IN (:...propertyTypes)', { propertyTypes }),
      ).getMany(),
    ]);

    // Collect ALL matches per key (not just the first) so more than one match at a tier is
    // detectable as 'ambiguous' instead of silently resolved by array/map insertion order.
    const unitScopedByUnitId = new Map<number, TariffVersion[]>();
    for (const version of unitScopedVersions) {
      for (const u of version.units ?? []) {
        if (!distinctIds.includes(u.id)) continue;
        const arr = unitScopedByUnitId.get(u.id) ?? [];
        arr.push(version);
        unitScopedByUnitId.set(u.id, arr);
      }
    }

    const propertyScopedByKey = new Map<string, TariffVersion[]>();
    for (const version of propertyScopedVersions) {
      for (const p of version.properties ?? []) {
        const key = `${p.id}::${version.propertyType}`;
        const arr = propertyScopedByKey.get(key) ?? [];
        arr.push(version);
        propertyScopedByKey.set(key, arr);
      }
    }

    const globalScopedByType = new Map<string, TariffVersion[]>();
    for (const version of globalScopedVersions) {
      const arr = globalScopedByType.get(version.propertyType) ?? [];
      arr.push(version);
      globalScopedByType.set(version.propertyType, arr);
    }

    const resolveTier = (matches: TariffVersion[] | undefined): TariffVersion | null | 'ambiguous' | undefined => {
      if (!matches || matches.length === 0) return undefined;
      if (matches.length > 1) return 'ambiguous';
      return matches[0];
    };

    for (const unit of units) {
      if (!propertyIds.includes(unit.property.id)) continue;

      const unitTier = resolveTier(unitScopedByUnitId.get(unit.id));
      if (unitTier !== undefined) {
        result.set(unit.id, unitTier);
        continue;
      }
      const propertyTier = resolveTier(propertyScopedByKey.get(`${unit.property.id}::${unit.property.propertyType}`));
      if (propertyTier !== undefined) {
        result.set(unit.id, propertyTier);
        continue;
      }
      const globalTier = resolveTier(globalScopedByType.get(unit.property.propertyType));
      result.set(unit.id, globalTier ?? null);
    }

    return result;
  }
}
