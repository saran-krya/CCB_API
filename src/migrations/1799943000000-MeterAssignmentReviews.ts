import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLE = 'meter_assignment_reviews';

/**
 * Automatic meter-to-unit assignment during a provider's meter synchronization: one row per (integration source, sub meter) recording what the provider said about where the meter is
 * (`property_ref`, `unit_ref`, the installation date and opening reading it reported), what CCB decided and why, and what is still waiting:
 *
 *   status  `assigned`   the sync assigned the meter to the unit through MeterAssignmentService (every lifecycle validation applied), `assignment_id` names the assignment;
 *           `confirmed`  CCB already had the meter on the unit the provider names — nothing was written;
 *           `pending`    the meter stays in inventory and a person has to decide: `reason_code` / `detail` / `evidence` say why (unit reference missing, ambiguous, unresolved, conflicting …);
 *           `dismissed`  a person decided the provider's statement is not to be acted on (kept while the statement stays the same: `reference_hash`);
 *           `superseded` a person changed the assignment after the sync made it and the provider still says the same thing — never re-assigned.
 *   commissioning_status  `commissioned` (a verified effective date AND opening reading were available and the meter was commissioned), `pending` (one of them is missing — a person records the
 *           commissioning) or `not_applicable`.
 * `UNIQUE (source_id, sub_meter_id)` makes repeated synchronizations idempotent: a second run updates this row, never adds another and never assigns twice.
 *
 * SAFE and ADDITIVE: one new table; nothing existing is changed. Idempotent (a retried run, or a developer database where the schema sync already created the table from the entity, is fine).
 * `down()` refuses once the table holds a row.
 */
export class MeterAssignmentReviews1799943000000 implements MigrationInterface {
  name = 'MeterAssignmentReviews1799943000000';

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

  private async addForeignKey(queryRunner: QueryRunner, name: string, column: string, referenced: string, onDelete = 'NO ACTION'): Promise<void> {
    if (!(await this.hasTable(queryRunner, TABLE)) || !(await this.hasTable(queryRunner, referenced))) return;
    if (await this.hasConstraint(queryRunner, TABLE, name)) return;
    await queryRunner.query(`ALTER TABLE \`${TABLE}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referenced}\`(\`id\`) ON DELETE ${onDelete} ON UPDATE NO ACTION`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, TABLE))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_assignment_reviews\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`sub_meter_id\` int NOT NULL,
          \`external_id\` varchar(150) NOT NULL,
          \`property_ref\` varchar(150) NULL,
          \`unit_ref\` varchar(150) NULL,
          \`installation_date\` date NULL,
          \`initial_reading\` decimal(14,4) NULL,
          \`reference_hash\` varchar(64) NOT NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'pending',
          \`reason_code\` varchar(40) NULL,
          \`detail\` varchar(500) NULL,
          \`evidence\` json NULL,
          \`assignment_id\` int NULL,
          \`commissioning_status\` varchar(20) NOT NULL DEFAULT 'not_applicable',
          \`commissioning_reason\` varchar(200) NULL,
          \`last_execution_id\` int NULL,
          \`first_seen_at\` datetime(6) NOT NULL,
          \`last_seen_at\` datetime(6) NOT NULL,
          \`resolved_by_id\` int NULL,
          \`resolved_at\` datetime(6) NULL,
          \`resolution_note\` varchar(500) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_mar_source_meter\` (\`source_id\`, \`sub_meter_id\`),
          INDEX \`IDX_mar_status\` (\`status\`, \`commissioning_status\`),
          INDEX \`IDX_mar_sub_meter\` (\`sub_meter_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addForeignKey(queryRunner, 'FK_mar_source', 'source_id', 'integration_sources', 'CASCADE');
    await this.addForeignKey(queryRunner, 'FK_mar_sub_meter', 'sub_meter_id', 'sub_meters');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, TABLE))) return;
    const rows = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${TABLE}\``);
    if (rows > 0) throw new Error(`Refusing to revert: ${rows} meter assignment review(s) would be lost.`);
    await queryRunner.query(`DROP TABLE \`${TABLE}\``);
  }
}
