import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 3 ("Cooling Service Lifecycle & Billing Eligibility" — see BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md
 * for the pre-existing, already-confirmed billing-readiness rules this does NOT reopen). Introduces the
 * new, first-class answer to "is this unit's cooling service currently active and billable" — replacing
 * the bare `Unit.status === ACTIVE` check that `billing-readiness.service.ts` (×2) and
 * `billing-management.service.ts` (×1) used instead, for lack of anything better.
 *
 * SAFE and BACKWARD-COMPATIBLE: purely additive (two new tables, zero existing column/table touched), and
 * the moment the three call sites switch over to checking `cooling_service_agreements` instead of
 * `units.unit_status`, nothing currently billing may stop billing — so this migration backfills one ACTIVE
 * agreement (+ one matching history row) for every unit that is ACTIVE today. Units that are INACTIVE or
 * ARCHIVED today get no agreement row at all: absence of an ACTIVE agreement already means "not eligible,"
 * exactly mirroring today's behavior — no row is manufactured implying an activation/termination event
 * that never actually happened.
 *
 * Idempotent against a retried/interrupted run (every step guarded by hasTable/hasColumn/hasForeignKey,
 * and the backfill itself guarded by a NOT EXISTS check, same pattern as
 * `1789100000000-SplitCompanyFromCustomerAndRegistrationDetails.ts`). `down()` refuses to drop either
 * table if `cooling_service_agreements` holds any row (a live agreement means real lifecycle state would
 * be lost) — the backfill guarantees at least one row on any real install with an ACTIVE unit, so `down()`
 * is effectively permanent once this has run against real data, same as `AddIntegrationSourceRegistry`'s
 * own seeded-row migration.
 */
export class CreateCoolingServiceAgreements1798500000000 implements MigrationInterface {
  name = 'CreateCoolingServiceAgreements1798500000000';

  private async hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    const rows = await queryRunner.query(
      `SELECT COUNT(*) as cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
      [table],
    );
    return Number(rows[0].cnt) > 0;
  }

  private async hasForeignKeyOnColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    const rows = await queryRunner.query(
      `SELECT COUNT(*) as cnt FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
      [table, column],
    );
    return Number(rows[0].cnt) > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. cooling_service_agreements ────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, 'cooling_service_agreements'))) {
      await queryRunner.query(`
        CREATE TABLE \`cooling_service_agreements\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          \`deleted_at\` datetime(6) NULL,
          \`unit_id\` int NOT NULL,
          \`status\` enum ('pending_activation', 'active', 'suspended', 'terminated') NOT NULL DEFAULT 'pending_activation',
          \`activated_at\` datetime NULL,
          \`suspended_at\` datetime NULL,
          \`terminated_at\` datetime NULL,
          \`active_unit_key\` int GENERATED ALWAYS AS (CASE WHEN \`status\` <> 'terminated' THEN \`unit_id\` ELSE NULL END) VIRTUAL,
          PRIMARY KEY (\`id\`),
          UNIQUE INDEX \`UQ_csa_active_unit\` (\`active_unit_key\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 2. cooling_service_agreement_history (append-only) ──────────────────────────────────────
    if (!(await this.hasTable(queryRunner, 'cooling_service_agreement_history'))) {
      await queryRunner.query(`
        CREATE TABLE \`cooling_service_agreement_history\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          \`deleted_at\` datetime(6) NULL,
          \`agreement_id\` int NOT NULL,
          \`action_type\` enum ('created', 'activated', 'suspended', 'resumed', 'terminated', 'migrated_from_unit_status') NOT NULL,
          \`performed_by\` int NULL,
          \`actor_type\` enum ('user', 'system') NULL,
          \`performed_at\` datetime NOT NULL,
          \`comments\` text NULL,
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 3. Foreign keys + backfill — skipped only on a genuinely fresh/empty database where `units`
    //       doesn't exist yet (migrations run before any sync/seed step would create it) ──────────
    if (!(await this.hasTable(queryRunner, 'units'))) return;

    if (!(await this.hasForeignKeyOnColumn(queryRunner, 'cooling_service_agreements', 'unit_id'))) {
      await queryRunner.query(
        `ALTER TABLE \`cooling_service_agreements\` ADD CONSTRAINT \`FK_csa_unit\` FOREIGN KEY (\`unit_id\`) REFERENCES \`units\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
      );
    }
    if (!(await this.hasForeignKeyOnColumn(queryRunner, 'cooling_service_agreement_history', 'agreement_id'))) {
      await queryRunner.query(
        `ALTER TABLE \`cooling_service_agreement_history\` ADD CONSTRAINT \`FK_csah_agreement\` FOREIGN KEY (\`agreement_id\`) REFERENCES \`cooling_service_agreements\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION`,
      );
    }

    // ── 4. Backfill: one ACTIVE agreement per unit that is ACTIVE today, so the eligibility-gate
    //       swap in billing-readiness/billing-management doesn't stop anything currently billing.
    //       `deleted_at IS NULL` is required here (unlike TypeORM's own `.find()`, which excludes
    //       soft-deleted rows automatically) -- this is raw SQL, so it must do so explicitly. The
    //       NOT EXISTS guard makes a retried/re-run migration attempt safe (no duplicate inserts). ──
    await queryRunner.query(`
      INSERT INTO cooling_service_agreements (unit_id, status, activated_at, created_at, updated_at)
      SELECT u.id, 'active', NOW(6), NOW(6), NOW(6)
      FROM units u
      WHERE u.unit_status = 'active'
        AND u.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM cooling_service_agreements csa WHERE csa.unit_id = u.id)
    `);

    await queryRunner.query(`
      INSERT INTO cooling_service_agreement_history (agreement_id, action_type, performed_by, actor_type, performed_at, created_at, updated_at)
      SELECT csa.id, 'migrated_from_unit_status', NULL, NULL, csa.created_at, NOW(6), NOW(6)
      FROM cooling_service_agreements csa
      WHERE NOT EXISTS (SELECT 1 FROM cooling_service_agreement_history h WHERE h.agreement_id = csa.id)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.hasTable(queryRunner, 'cooling_service_agreements')) {
      const rows = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `cooling_service_agreements`');
      if (Number(rows[0].row_count) > 0) {
        throw new Error(
          `Refusing to drop cooling_service_agreements: ${rows[0].row_count} row(s) exist -- dropping would lose real lifecycle state. ` +
            'This is expected to be permanent once applied against real data, same as AddIntegrationSourceRegistry\'s own seeded-row migration.',
        );
      }
    }
    await queryRunner.query('DROP TABLE IF EXISTS `cooling_service_agreement_history`');
    await queryRunner.query('DROP TABLE IF EXISTS `cooling_service_agreements`');
  }
}
