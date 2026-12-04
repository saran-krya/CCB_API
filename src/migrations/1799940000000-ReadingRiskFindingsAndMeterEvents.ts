import { MigrationInterface, QueryRunner } from 'typeorm';

const READINGS = 'meter_readings';
const FINDINGS = 'meter_reading_findings';
const EVENTS = 'meter_events';

const OLD_ANOMALY_CODES = ['VAL-001', 'VAL-002', 'VAL-003', 'VAL-004', 'VAL-005', 'VAL-006', 'VAL-007', 'VAL-008', 'VAL-009', 'VAL-010', 'VAL-011'];
const NEW_ANOMALY_CODES = ['VAL-012', 'VAL-013', 'VAL-014', 'VAL-015', 'VAL-016'];
const enumList = (values: string[]): string => values.map((v) => `'${v}'`).join(',');

/**
 * Meter reading validation and approval, strengthened (risk score, every finding kept) and the meter events that make a legitimate reset / register roll-over / baseline
 * correction something the checks and the bill can understand.
 *
 *  - `meter_readings`      + `risk_score` / `risk_level` (how risky the automatic checks judged the reading), `relinked_at` / `relink_note` (set when a stored reading that
 *                          could not be linked to a meter or unit was linked later, through a reprocess — never rewritten), five more anomaly codes
 *                          (VAL-012 replaced device, VAL-013 billed period, VAL-014 excessive consumption, VAL-015 unit mismatch, VAL-016 out-of-scope meter) and two indexes
 *                          for the review and recovery queries;
 *  - `meter_reading_findings`  one row per finding of a reading (the reading itself keeps the worst one in `anomaly_code`), so the reasons behind a score are never lost;
 *  - `meter_events`        a reset, roll-over or baseline correction of a sub meter's register: proposed by one person, verified by another, never deleted.
 *
 * SAFE and ADDITIVE: new tables, new nullable columns, new enum members at the END of the list and new indexes. No existing row is read, changed or removed. Idempotent: every
 * step checks first, so a retried run — or a developer database where the schema sync already created the objects from the entities — is fine.
 *
 * `down()` refuses once anything would be lost (a finding, an event, a risk score, a relink record, a reading that carries one of the new codes).
 */
export class ReadingRiskFindingsAndMeterEvents1799940000000 implements MigrationInterface {
  name = 'ReadingRiskFindingsAndMeterEvents1799940000000';

  private async count(queryRunner: QueryRunner, sql: string, params: unknown[] = []): Promise<number> {
    const rows = await queryRunner.query(sql, params);
    return Number(rows[0].cnt);
  }

  private hasTable(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]).then((n) => n > 0);
  }

  private hasColumn(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]).then((n) => n > 0);
  }

  private hasIndex(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', [table, name]).then((n) => n > 0);
  }

  private hasConstraint(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?', [table, name]).then((n) => n > 0);
  }

  private async addColumn(queryRunner: QueryRunner, table: string, column: string, definition: string): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || (await this.hasColumn(queryRunner, table, column))) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
  }

  private async addIndex(queryRunner: QueryRunner, table: string, name: string, columns: string[]): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || (await this.hasIndex(queryRunner, table, name))) return;
    await queryRunner.query(`CREATE INDEX \`${name}\` ON \`${table}\` (${columns.map((c) => `\`${c}\``).join(', ')})`);
  }

  private async addForeignKey(queryRunner: QueryRunner, table: string, name: string, column: string, referenced: string, onDelete = 'NO ACTION'): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || !(await this.hasTable(queryRunner, referenced))) return;
    if (await this.hasConstraint(queryRunner, table, name)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referenced}\`(\`id\`) ON DELETE ${onDelete} ON UPDATE NO ACTION`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. meter_readings ────────────────────────────────────────────────────────────────────────
    await this.addColumn(queryRunner, READINGS, 'risk_score', 'smallint UNSIGNED NULL');
    await this.addColumn(queryRunner, READINGS, 'risk_level', 'varchar(10) NULL');
    await this.addColumn(queryRunner, READINGS, 'relinked_at', 'datetime(6) NULL');
    await this.addColumn(queryRunner, READINGS, 'relink_note', 'varchar(255) NULL');

    if (await this.hasTable(queryRunner, READINGS)) {
      const rows: Array<{ COLUMN_TYPE: string }> = await queryRunner.query(
        'SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [READINGS, 'anomaly_code'],
      );
      const current = rows[0]?.COLUMN_TYPE ?? '';
      if (current && !current.includes(`'${NEW_ANOMALY_CODES[NEW_ANOMALY_CODES.length - 1]}'`)) {
        // the new members go at the END of the list: MySQL then changes only the column's metadata (no table rebuild, no row touched)
        await queryRunner.query(`ALTER TABLE \`${READINGS}\` MODIFY COLUMN \`anomaly_code\` enum(${enumList([...OLD_ANOMALY_CODES, ...NEW_ANOMALY_CODES])}) NULL`);
      }
    }
    await this.addIndex(queryRunner, READINGS, 'IDX_meter_readings_anomaly_status_date', ['anomaly_code', 'approval_status', 'reading_date']);
    await this.addIndex(queryRunner, READINGS, 'IDX_meter_readings_risk', ['risk_level', 'approval_status']);

    // ── 2. every finding of a reading ───────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, FINDINGS))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_reading_findings\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`reading_id\` int NOT NULL,
          \`code\` varchar(10) NOT NULL,
          \`severity\` varchar(10) NOT NULL,
          \`risk_points\` smallint UNSIGNED NOT NULL DEFAULT 0,
          \`blocking\` tinyint NOT NULL DEFAULT 0,
          \`message\` varchar(255) NOT NULL,
          \`details\` json NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          INDEX \`IDX_mrf_reading\` (\`reading_id\`),
          INDEX \`IDX_mrf_code\` (\`code\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addForeignKey(queryRunner, FINDINGS, 'FK_mrf_reading', 'reading_id', READINGS, 'CASCADE');

    // ── 3. meter events (reset / roll-over / baseline correction) ───────────────────────────────
    if (!(await this.hasTable(queryRunner, EVENTS))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_events\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`sub_meter_id\` int NOT NULL,
          \`event_type\` varchar(30) NOT NULL,
          \`event_date\` date NOT NULL,
          \`reading_before\` decimal(14,4) NULL,
          \`baseline_after\` decimal(14,4) NOT NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'pending',
          \`reason\` varchar(500) NOT NULL,
          \`source_reading_id\` int NULL,
          \`recorded_by_id\` int NULL,
          \`verified_by_id\` int NULL,
          \`verified_at\` datetime(6) NULL,
          \`verification_note\` varchar(500) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_me_meter_date_type\` (\`sub_meter_id\`, \`event_date\`, \`event_type\`),
          INDEX \`IDX_me_meter_status_date\` (\`sub_meter_id\`, \`status\`, \`event_date\`),
          INDEX \`IDX_me_source_reading\` (\`source_reading_id\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }
    await this.addForeignKey(queryRunner, EVENTS, 'FK_me_sub_meter', 'sub_meter_id', 'sub_meters');
    await this.addForeignKey(queryRunner, EVENTS, 'FK_me_source_reading', 'source_reading_id', READINGS, 'SET NULL');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const used = async (sql: string): Promise<number> => (await this.hasTable(queryRunner, READINGS)) ? this.count(queryRunner, sql) : 0;
    const findings = (await this.hasTable(queryRunner, FINDINGS)) ? await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${FINDINGS}\``) : 0;
    const events = (await this.hasTable(queryRunner, EVENTS)) ? await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${EVENTS}\``) : 0;
    const scored = (await this.hasColumn(queryRunner, READINGS, 'risk_score')) ? await used(`SELECT COUNT(*) AS cnt FROM \`${READINGS}\` WHERE risk_score IS NOT NULL OR relinked_at IS NOT NULL`) : 0;
    const newCodes = await used(`SELECT COUNT(*) AS cnt FROM \`${READINGS}\` WHERE anomaly_code IN (${enumList(NEW_ANOMALY_CODES)})`);
    if (findings + events + scored + newCodes > 0) {
      throw new Error(
        `Refusing to revert: ${findings} reading finding(s), ${events} meter event(s), ${scored} reading(s) with a risk score or a relink record and ${newCodes} reading(s) with a new anomaly code would be lost.`,
      );
    }
    if (await this.hasTable(queryRunner, EVENTS)) await queryRunner.query(`DROP TABLE \`${EVENTS}\``);
    if (await this.hasTable(queryRunner, FINDINGS)) await queryRunner.query(`DROP TABLE \`${FINDINGS}\``);
    for (const index of ['IDX_meter_readings_risk', 'IDX_meter_readings_anomaly_status_date']) {
      if (await this.hasIndex(queryRunner, READINGS, index)) await queryRunner.query(`DROP INDEX \`${index}\` ON \`${READINGS}\``);
    }
    for (const column of ['relink_note', 'relinked_at', 'risk_level', 'risk_score']) {
      if (await this.hasColumn(queryRunner, READINGS, column)) await queryRunner.query(`ALTER TABLE \`${READINGS}\` DROP COLUMN \`${column}\``);
    }
    if (await this.hasTable(queryRunner, READINGS)) {
      await queryRunner.query(`ALTER TABLE \`${READINGS}\` MODIFY COLUMN \`anomaly_code\` enum(${enumList(OLD_ANOMALY_CODES)}) NULL`);
    }
  }
}
