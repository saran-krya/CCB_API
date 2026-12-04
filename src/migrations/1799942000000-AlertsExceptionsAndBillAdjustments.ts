import { MigrationInterface, QueryRunner } from 'typeorm';

const ALERTS = 'integration_alerts';
const EXCEPTIONS = 'integration_exceptions';
const ADJUSTMENTS = 'bill_adjustments';

/**
 * Monitoring, exceptions and post-billing adjustments for the meter integration:
 *
 *  - `integration_alerts`      one row per live problem (a failed or stale source, an open circuit, failed batches, missing readings, unresolved conflicts …), with how often it
 *      was seen, who was told, who acknowledged and who resolved it. `UNIQUE (dedupe_key, open_marker)` is the database's guarantee that a condition has at most ONE live alert
 *      even when two sweeps race: `open_marker` is 1 while the alert is open or acknowledged and NULL once it is resolved (NULLs never collide), so a recurrence after a
 *      resolution opens a new row and the old one stays as history;
 *  - `integration_exceptions`  the unified work queue: mapping errors, orphan readings, validation failures, duplicate conflicts, missing readings, failed batches, pending
 *      replacement mappings, readings for billed periods and unverified meter events. A row POINTS at the record that is the real source of truth (`ref_type` / `ref_id`) and holds
 *      the workflow around it (assignee, status, reason, retries). `UNIQUE (category, ref_type, ref_id)` makes the sweep that creates them idempotent;
 *  - `bill_adjustments`        a post-billing adjustment (a credit or debit note) of an issued bill: the consumption the bill was issued with, the consumption recomputed
 *      with the readings that arrived later, the money difference at the bill's own frozen tariff snapshot, a reason, and the draft → pending approval → approved / rejected
 *      workflow. The bill itself is never changed.
 *
 * SAFE and ADDITIVE: three new tables; nothing existing is changed or removed. Idempotent (a retried run, or a developer database where the schema sync already created the
 * tables from the entities, is fine). `down()` refuses once any of them holds a row.
 */
export class AlertsExceptionsAndBillAdjustments1799942000000 implements MigrationInterface {
  name = 'AlertsExceptionsAndBillAdjustments1799942000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private hasConstraint(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?', [table, name]).then((n) => n > 0);
  }

  private async addForeignKey(queryRunner: QueryRunner, table: string, name: string, column: string, referenced: string, onDelete = 'NO ACTION'): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || !(await this.hasTable(queryRunner, referenced))) return;
    if (await this.hasConstraint(queryRunner, table, name)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referenced}\`(\`id\`) ON DELETE ${onDelete} ON UPDATE NO ACTION`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, ALERTS))) {
      await queryRunner.query(`
        CREATE TABLE \`integration_alerts\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`alert_type\` varchar(40) NOT NULL,
          \`severity\` varchar(10) NOT NULL,
          \`origin\` varchar(20) NOT NULL,
          \`source_id\` int NULL,
          \`dedupe_key\` varchar(120) NOT NULL,
          \`open_marker\` tinyint NULL,
          \`title\` varchar(160) NOT NULL,
          \`message\` varchar(1000) NOT NULL,
          \`details\` json NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'open',
          \`first_seen_at\` datetime(6) NOT NULL,
          \`last_seen_at\` datetime(6) NOT NULL,
          \`occurrences\` int UNSIGNED NOT NULL DEFAULT 1,
          \`notified_at\` datetime(6) NULL,
          \`notify_count\` int UNSIGNED NOT NULL DEFAULT 0,
          \`acknowledged_by_id\` int NULL,
          \`acknowledged_at\` datetime(6) NULL,
          \`acknowledgement_note\` varchar(500) NULL,
          \`resolved_by_id\` int NULL,
          \`resolved_at\` datetime(6) NULL,
          \`resolution_note\` varchar(500) NULL,
          \`auto_resolved\` tinyint NOT NULL DEFAULT 0,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_ia_open_key\` (\`dedupe_key\`, \`open_marker\`),
          INDEX \`IDX_ia_status_severity\` (\`status\`, \`severity\`, \`last_seen_at\`),
          INDEX \`IDX_ia_origin_source\` (\`origin\`, \`source_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    if (!(await this.hasTable(queryRunner, EXCEPTIONS))) {
      await queryRunner.query(`
        CREATE TABLE \`integration_exceptions\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`category\` varchar(30) NOT NULL,
          \`ref_type\` varchar(40) NOT NULL,
          \`ref_id\` int NOT NULL,
          \`severity\` varchar(10) NOT NULL DEFAULT 'medium',
          \`title\` varchar(200) NOT NULL,
          \`detail\` varchar(1000) NULL,
          \`source_id\` int NULL,
          \`sub_meter_id\` int NULL,
          \`unit_id\` int NULL,
          \`property_id\` int NULL,
          \`event_date\` date NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'open',
          \`assigned_to_id\` int NULL,
          \`assigned_at\` datetime(6) NULL,
          \`detected_at\` datetime(6) NOT NULL,
          \`last_seen_at\` datetime(6) NOT NULL,
          \`resolved_at\` datetime(6) NULL,
          \`resolved_by_id\` int NULL,
          \`resolution\` varchar(40) NULL,
          \`resolution_note\` varchar(500) NULL,
          \`retry_count\` int UNSIGNED NOT NULL DEFAULT 0,
          \`last_retry_at\` datetime(6) NULL,
          \`last_retry_outcome\` varchar(255) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_ie_ref\` (\`category\`, \`ref_type\`, \`ref_id\`),
          INDEX \`IDX_ie_status_category\` (\`status\`, \`category\`, \`detected_at\`),
          INDEX \`IDX_ie_assignee\` (\`assigned_to_id\`, \`status\`),
          INDEX \`IDX_ie_source_status\` (\`source_id\`, \`status\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    if (!(await this.hasTable(queryRunner, ADJUSTMENTS))) {
      await queryRunner.query(`
        CREATE TABLE \`bill_adjustments\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`business_code\` varchar(20) NULL,
          \`bill_id\` int NOT NULL,
          \`unit_id\` int NOT NULL,
          \`property_id\` int NOT NULL,
          \`customer_id\` int NOT NULL,
          \`trigger_type\` varchar(30) NOT NULL,
          \`trigger_reading_ids\` json NULL,
          \`period_start\` date NOT NULL,
          \`period_end\` date NOT NULL,
          \`original_consumption_kwh\` decimal(14,4) NOT NULL,
          \`recalculated_consumption_kwh\` decimal(14,4) NOT NULL,
          \`delta_consumption_kwh\` decimal(14,4) NOT NULL,
          \`tariff_rate\` decimal(10,4) NOT NULL,
          \`vat_rate\` decimal(5,2) NOT NULL,
          \`taxable\` tinyint NOT NULL DEFAULT 1,
          \`subtotal_delta\` decimal(12,2) NOT NULL,
          \`vat_delta\` decimal(12,2) NOT NULL,
          \`total_delta\` decimal(12,2) NOT NULL,
          \`direction\` varchar(10) NOT NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'draft',
          \`reason\` varchar(1000) NOT NULL,
          \`calc_note\` varchar(500) NULL,
          \`created_by_id\` int NULL,
          \`submitted_by_id\` int NULL,
          \`submitted_at\` datetime(6) NULL,
          \`reviewed_by_id\` int NULL,
          \`reviewed_at\` datetime(6) NULL,
          \`review_notes\` varchar(500) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          \`deleted_at\` datetime(6) NULL,
          UNIQUE INDEX \`UQ_ba_business_code\` (\`business_code\`),
          INDEX \`IDX_ba_bill\` (\`bill_id\`),
          INDEX \`IDX_ba_status\` (\`status\`),
          INDEX \`IDX_ba_unit\` (\`unit_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addForeignKey(queryRunner, ADJUSTMENTS, 'FK_ba_bill', 'bill_id', 'bills');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const rows = async (table: string): Promise<number> => ((await this.hasTable(queryRunner, table)) ? this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\``) : 0);
    const alerts = await rows(ALERTS);
    const exceptions = await rows(EXCEPTIONS);
    const adjustments = await rows(ADJUSTMENTS);
    if (alerts + exceptions + adjustments > 0) {
      throw new Error(`Refusing to revert: ${alerts} alert(s), ${exceptions} exception(s) and ${adjustments} bill adjustment(s) would be lost.`);
    }
    for (const table of [ADJUSTMENTS, EXCEPTIONS, ALERTS]) {
      if (await this.hasTable(queryRunner, table)) await queryRunner.query(`DROP TABLE \`${table}\``);
    }
  }
}
