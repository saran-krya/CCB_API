import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { TariffStatus, TariffVersion } from './entities/tariff-version.entity';
import { TARIFF_AUDIT_MODULE_NAME, TariffAuditAction } from './tariff.constants';
import { ISO_DATE_LENGTH } from '../../common/constants/time.constants';
import { TaskRunLogService } from '../../task-run-log/task-run-log.service';

@Injectable()
export class TariffSchedulerService {
  private readonly logger = new Logger(TariffSchedulerService.name);

  constructor(
    @InjectRepository(TariffVersion) private readonly versions: Repository<TariffVersion>,
    private readonly auditService: AuditService,
    private readonly taskRunLog: TaskRunLogService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async run(): Promise<void> {
    await this.taskRunLog.record(
      'tariff:run',
      async () => {
        const deprecated = await this.autoDeprecateSupersededVersions();
        const expired = await this.autoExpirePastEffectiveTo();
        return { deprecated, expired };
      },
      { summarize: ({ deprecated, expired }) => `${deprecated} deprecated, ${expired} expired` },
    );
  }

  async autoDeprecateSupersededVersions(): Promise<number> {
    const today = new Date().toISOString().slice(0, ISO_DATE_LENGTH);

    const children = await this.versions
      .createQueryBuilder('child')
      .innerJoinAndSelect('child.parentVersion', 'parent')
      .leftJoinAndSelect('parent.master', 'parentMaster')
      .where('child.status = :active', { active: TariffStatus.ACTIVE })
      .andWhere('parent.status = :active', { active: TariffStatus.ACTIVE })
      .andWhere('child.effective_from IS NOT NULL')
      .andWhere('child.effective_from <= :today', { today })
      .getMany();

    for (const child of children) {
      const parent = child.parentVersion!;
      const oldValue = { ...parent };
      parent.status = TariffStatus.DEPRECATED;
      const saved = await this.versions.save(parent);
      await this.auditService.record({
        moduleName: TARIFF_AUDIT_MODULE_NAME,
        entityId: parent.id,
        action: TariffAuditAction.AUTO_DEPRECATE,
        oldValue,
        newValue: saved,
        performedBy: null,
      });
      this.logger.log(
        `Auto-deprecated tariff #${parent.id} (${parent.master?.businessCode} v${parent.version}) — superseded by #${child.id} v${child.version}, effective ${child.effectiveFrom}`,
      );
    }

    return children.length;
  }

  async autoExpirePastEffectiveTo(): Promise<number> {
    const today = new Date().toISOString().slice(0, ISO_DATE_LENGTH);

    const expiring = await this.versions
      .createQueryBuilder('version')
      .leftJoinAndSelect('version.master', 'master')
      .where('version.status = :active', { active: TariffStatus.ACTIVE })
      .andWhere('version.effective_to IS NOT NULL')
      .andWhere('version.effective_to <= :today', { today })
      .getMany();

    for (const version of expiring) {
      const oldValue = { ...version };
      version.status = TariffStatus.EXPIRED;
      const saved = await this.versions.save(version);
      await this.auditService.record({
        moduleName: TARIFF_AUDIT_MODULE_NAME,
        entityId: version.id,
        action: TariffAuditAction.AUTO_EXPIRE,
        oldValue,
        newValue: saved,
        performedBy: null,
      });
      this.logger.log(
        `Auto-expired tariff #${version.id} (${version.master?.businessCode} v${version.version}) — effective-to ${version.effectiveTo} passed`,
      );
    }

    return expiring.length;
  }
}
