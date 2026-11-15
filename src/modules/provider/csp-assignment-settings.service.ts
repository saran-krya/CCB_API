import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_MODULE, AUDIT_ACTION } from '../../audit/audit.constants';
import { UpdateCspAssignmentSettingsDto, CspAssignmentSettingsView } from './dto/csp-assignment-settings.dto';
import {
  CSP_ASSIGNMENT_SETTINGS_ROW_ID,
  CspAssignmentMode,
  CspAssignmentSettings,
} from './entities/csp-assignment-settings.entity';

/**
 * The persisted, runtime-configurable CSP assignment policy — "the assignment policy must be
 * configurable at runtime and persisted in the database... changing the policy must not require
 * source-code changes, deployment or database schema changes." No row yet (a fresh install that
 * never opens this settings screen) resolves to SINGLE, the safe default — same
 * no-row-is-not-an-error convention `AppBrandingService` already uses for its own singleton row.
 */
@Injectable()
export class CspAssignmentSettingsService {
  constructor(
    @InjectRepository(CspAssignmentSettings)
    private readonly settings: Repository<CspAssignmentSettings>,
    private readonly audit: AuditService,
  ) {}

  /** The one method every assignment-conflict check in `ProviderAssignmentService` calls —
   *  deliberately NOT cached in memory (unlike SecurityPolicySettings' heavier cache): this table
   *  has exactly one row and is read, at most, once per assignment write, never on a hot per-request
   *  path like auth — a direct indexed PK read is cheap enough that a cache would only add staleness
   *  risk for no real benefit here. */
  async getMode(): Promise<CspAssignmentMode> {
    const row = await this.settings.findOneBy({ id: CSP_ASSIGNMENT_SETTINGS_ROW_ID });
    return row?.mode ?? CspAssignmentMode.SINGLE;
  }

  async getSettings(): Promise<CspAssignmentSettingsView> {
    const row = await this.settings.findOneBy({ id: CSP_ASSIGNMENT_SETTINGS_ROW_ID });
    return {
      mode: row?.mode ?? CspAssignmentMode.SINGLE,
      updatedAt: row?.updatedAt?.toISOString() ?? null,
      updatedBy: row?.updatedById ?? null,
    };
  }

  async updateSettings(dto: UpdateCspAssignmentSettingsDto, actorId?: number): Promise<CspAssignmentSettingsView> {
    const before = await this.getSettings();

    let row = await this.settings.findOneBy({ id: CSP_ASSIGNMENT_SETTINGS_ROW_ID });
    if (!row) {
      row = this.settings.create({ id: CSP_ASSIGNMENT_SETTINGS_ROW_ID, mode: dto.mode, updatedById: actorId ?? null });
    } else {
      row.mode = dto.mode;
      row.updatedById = actorId ?? null;
    }
    await this.settings.save(row);

    await this.audit.record({
      moduleName: AUDIT_MODULE.PROVIDERS,
      entityId: CSP_ASSIGNMENT_SETTINGS_ROW_ID,
      action: AUDIT_ACTION.UPDATE,
      oldValue: { mode: before.mode },
      newValue: { mode: dto.mode },
      performedBy: actorId,
    });

    return this.getSettings();
  }
}
