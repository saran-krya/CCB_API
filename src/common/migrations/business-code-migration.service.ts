import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

// Only records that HAVE a generic business code. Community, Property, Unit, Master Meter and Sub Meter do not: each has only its own entity-specific code, which a source sends (or, for a meter registered
// here, CCB generates once at creation), so nothing here ever writes a generic code into those five tables again.
const BACKFILL_TABLES = [
  { table: 'billing_cycle_masters', prefix: 'ILCY' },
  { table: 'tariff_masters', prefix: 'TAR' },
] as const;

@Injectable()
export class BusinessCodeMigrationService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BusinessCodeMigrationService.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async onApplicationBootstrap(): Promise<void> {
    for (const { table, prefix } of BACKFILL_TABLES) {
      try {
        const result = await this.dataSource.query(
          `UPDATE \`${table}\` SET business_code = CONCAT('${prefix}-', LPAD(id, 6, '0')) WHERE business_code IS NULL`,
        );
        const affected: number = result?.affectedRows ?? 0;
        if (affected > 0) {
          this.logger.log(`Backfilled ${affected} business codes in ${table}`);
        }
      } catch (err) {
        // Best-effort backfill, not a hard requirement for boot to succeed (e.g. a fresh install whose
        // schema migrations haven't created this table yet) — but a genuine failure should still be visible
        // instead of vanishing silently (Phase 6: this exact class of swallowed-error blind spot).
        this.logger.warn(`Business code backfill for "${table}" failed: ${(err as Error).message}`);
      }
    }
  }
}
