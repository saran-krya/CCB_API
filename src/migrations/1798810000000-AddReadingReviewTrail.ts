import { MigrationInterface, QueryRunner } from 'typeorm';

const TABLE = 'meter_readings';

/** The anomaly codes and approval statuses the column definitions must hold AFTER this migration (existing members first, new ones appended). */
const ANOMALY_CODES_BEFORE = ['VAL-001', 'VAL-002', 'VAL-003', 'VAL-004', 'VAL-005', 'VAL-006'];
const ANOMALY_CODES_AFTER = [...ANOMALY_CODES_BEFORE, 'VAL-007', 'VAL-008', 'VAL-009', 'VAL-010', 'VAL-011'];
const APPROVAL_BEFORE = ['pending', 'approved'];
const APPROVAL_AFTER = [...APPROVAL_BEFORE, 'rejected'];
const list = (values: string[]) => values.map((v) => `'${v}'`).join(',');

/**
 * Operational foundation — "reading review trail" (approved 2026-11-18).
 *
 * Until now a reading could only be approved or left pending: nobody could reject or correct one, the reason for a decision was never stored,
 * the approver was free text, and a reading for an unknown meter was stored as clean + auto-approved. This adds, to `meter_readings`:
 *   - `original_reading_value`  the value as received, kept when a reviewer corrects a reading (NULL = never corrected);
 *   - `review_note`             the reviewer's note / reason for the latest decision;
 *   - `reviewed_by_id`          a real user reference (FK to users) — `approved_by` stays as the free-text name the existing screens show;
 *   - `reviewed_at`             when;
 * widens `approval_status` with `rejected`, and `anomaly_code` with the five new automatic checks:
 *   VAL-007 meter not registered / not mapped to a unit on the reading date, VAL-008 reading lower than the previous one,
 *   VAL-009 stuck meter, VAL-010 consumption spike, VAL-011 reading date in the future.
 *
 * SAFE and ADDITIVE: new nullable columns, and enum lists that only gain members at the END (a metadata-only change in InnoDB: no row is
 * rewritten and no existing value changes meaning). No existing row is touched, nothing is dropped. Idempotent: each step checks first,
 * so a retried run — or a developer database where the schema sync already widened the columns from the entity — is fine.
 *
 * `down()` removes only what is provably unused: it refuses while any reading is rejected, carries one of the new codes, or holds review data
 * (those would be lost or become invalid).
 */
export class AddReadingReviewTrail1798810000000 implements MigrationInterface {
  name = 'AddReadingReviewTrail1798810000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private async hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return (
      (await this.count(
        queryRunner,
        'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        [table],
      )) > 0
    );
  }

  private async hasColumn(queryRunner: QueryRunner, column: string): Promise<boolean> {
    return (
      (await this.count(
        queryRunner,
        'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [TABLE, column],
      )) > 0
    );
  }

  private async columnType(queryRunner: QueryRunner, column: string): Promise<string> {
    const rows = await queryRunner.query(
      'SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [TABLE, column],
    );
    return String(rows[0]?.type ?? '');
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // a genuinely fresh database has no meter_readings yet (migrations run before any sync would create it): the entity creates it complete
    if (!(await this.hasTable(queryRunner, TABLE))) return;

    // ── 1. review columns ────────────────────────────────────────────────────────────────────────
    const columns: Array<[string, string]> = [
      ['original_reading_value', 'decimal(14,4) NULL'],
      ['review_note', 'varchar(500) NULL'],
      ['reviewed_by_id', 'int NULL'],
      ['reviewed_at', 'datetime NULL'],
    ];
    for (const [name, definition] of columns) {
      if (!(await this.hasColumn(queryRunner, name))) {
        await queryRunner.query(`ALTER TABLE \`${TABLE}\` ADD COLUMN \`${name}\` ${definition}`);
      }
    }
    const hasFk = await this.count(
      queryRunner,
      `SELECT COUNT(*) AS cnt FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'reviewed_by_id' AND REFERENCED_TABLE_NAME IS NOT NULL`,
      [TABLE],
    );
    if (hasFk === 0 && (await this.hasTable(queryRunner, 'users'))) {
      await queryRunner.query(
        `ALTER TABLE \`${TABLE}\` ADD CONSTRAINT \`FK_mr_reviewed_by\` FOREIGN KEY (\`reviewed_by_id\`) REFERENCES \`users\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION`,
      );
    }

    // ── 2. widen the two enums (members only ever appended) ───────────────────────────────────────
    if (!(await this.columnType(queryRunner, 'approval_status')).includes("'rejected'")) {
      await queryRunner.query(`ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`approval_status\` enum(${list(APPROVAL_AFTER)}) NOT NULL DEFAULT 'pending'`);
    }
    if (!(await this.columnType(queryRunner, 'anomaly_code')).includes("'VAL-011'")) {
      await queryRunner.query(`ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`anomaly_code\` enum(${list(ANOMALY_CODES_AFTER)}) NULL`);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.hasTable(queryRunner, TABLE))) return;

    const inUse = await this.count(
      queryRunner,
      `SELECT COUNT(*) AS cnt FROM \`${TABLE}\`
        WHERE approval_status = 'rejected'
           OR anomaly_code IN ('VAL-007','VAL-008','VAL-009','VAL-010','VAL-011')
           OR original_reading_value IS NOT NULL OR review_note IS NOT NULL OR reviewed_by_id IS NOT NULL OR reviewed_at IS NOT NULL`,
    );
    if (inUse > 0) {
      throw new Error(
        `Refusing to undo the reading review trail: ${inUse} reading(s) are rejected, carry a new anomaly code or hold review data -- ` +
          'narrowing the enums or dropping the columns would lose or invalidate them.',
      );
    }

    await queryRunner.query(`ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`anomaly_code\` enum(${list(ANOMALY_CODES_BEFORE)}) NULL`);
    await queryRunner.query(`ALTER TABLE \`${TABLE}\` MODIFY COLUMN \`approval_status\` enum(${list(APPROVAL_BEFORE)}) NOT NULL DEFAULT 'pending'`);
    if (
      (await this.count(
        queryRunner,
        `SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'FK_mr_reviewed_by'`,
        [TABLE],
      )) > 0
    ) {
      await queryRunner.query(`ALTER TABLE \`${TABLE}\` DROP FOREIGN KEY \`FK_mr_reviewed_by\``);
    }
    for (const column of ['reviewed_at', 'reviewed_by_id', 'review_note', 'original_reading_value']) {
      if (await this.hasColumn(queryRunner, column)) await queryRunner.query(`ALTER TABLE \`${TABLE}\` DROP COLUMN \`${column}\``);
    }
  }
}
