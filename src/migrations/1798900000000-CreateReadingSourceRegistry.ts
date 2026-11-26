import { MigrationInterface, QueryRunner } from 'typeorm';

const SOURCES = 'reading_sources';
const RUNS = 'reading_source_runs';
const PAYLOADS = 'reading_raw_payloads';
const CONFLICTS = 'reading_conflicts';
const ALIASES = 'meter_external_ids';
const READINGS = 'meter_readings';

/**
 * Meter reading ingestion — "source registry" (the source-independent ingestion architecture).
 *
 * Until now meter readings could only arrive by one route: the nightly SFTP job, configured in the environment. This adds the registry that lets CCB receive
 * readings from any number of sources of different kinds (SFTP, REST pull, webhook push, MQTT stream) without touching the ingestion core:
 *   - `reading_sources`       one row per registered source: its adapter, non-secret configuration, ENCRYPTED credentials, mapping, schedule, network
 *                             allow-list, retention, health and circuit-breaker state. The original SFTP ingestion is registered as the "legacy" source on
 *                             application start (a data step of the application, not of this migration), and keeps using the SFTP_* environment settings;
 *   - `reading_source_runs`   the execution history of every source (a scheduled poll, "Run now", a stream session);
 *   - `reading_raw_payloads`  metadata + a reference to every received batch. The raw bytes live in durable file storage (never in the database); UNIQUE
 *                             (source, content hash) and UNIQUE (source, event id) make a re-delivery idempotent;
 *   - `reading_conflicts`     a reading that arrives with a DIFFERENT value than the one already stored for the same meter and day is quarantined here for review
 *                             and never overwrites the stored one;
 *   - `meter_external_ids`    the identifiers a source uses for its meters, mapped to CCB sub meters (scoped to the source);
 * and, on `meter_readings`, four NULLABLE traceability columns — `source_id`, `raw_payload_id`, `source_row_ref`, `observed_at` — so any stored value can be traced
 * to the batch and the row it came from. Readings that predate this are untouched (NULL = the legacy SFTP source's).
 *
 * SAFE and ADDITIVE: new tables and new nullable columns only. No existing table, column, index or row is changed or removed; nothing is back-filled. Idempotent:
 * every step checks first, so a retried run — or a developer database where the schema sync already created the tables from the entities — is fine.
 *
 * `down()` refuses once the registry holds anything that would be lost (a registered source other than the legacy one, a batch, a conflict, a meter identifier, or a
 * reading that points at a source): that is the only record of where those readings came from.
 */
export class CreateReadingSourceRegistry1798900000000 implements MigrationInterface {
  name = 'CreateReadingSourceRegistry1798900000000';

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

  private hasConstraint(queryRunner: QueryRunner, table: string, name: string): Promise<boolean> {
    return this.count(queryRunner, 'SELECT COUNT(*) AS cnt FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?', [table, name]).then((n) => n > 0);
  }

  /** Adds a foreign key when the referenced table exists (a genuinely fresh database has none of them yet: the entity sync creates them complete) and it is not there. */
  private async addForeignKey(queryRunner: QueryRunner, table: string, name: string, column: string, referenced: string, onDelete = 'NO ACTION'): Promise<void> {
    if (!(await this.hasTable(queryRunner, table)) || !(await this.hasTable(queryRunner, referenced))) return;
    if (await this.hasConstraint(queryRunner, table, name)) return;
    await queryRunner.query(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` FOREIGN KEY (\`${column}\`) REFERENCES \`${referenced}\`(\`id\`) ON DELETE ${onDelete} ON UPDATE NO ACTION`);
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── 1. the registry ──────────────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, SOURCES))) {
      await queryRunner.query(`
        CREATE TABLE \`reading_sources\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`code\` varchar(50) NOT NULL,
          \`name\` varchar(120) NOT NULL,
          \`description\` varchar(255) NULL,
          \`adapter_key\` varchar(60) NOT NULL,
          \`is_legacy\` tinyint NOT NULL DEFAULT 0,
          \`enabled\` tinyint NOT NULL DEFAULT 1,
          \`paused\` tinyint NOT NULL DEFAULT 0,
          \`paused_reason\` varchar(30) NULL,
          \`config_json\` json NULL,
          \`auth_config_encrypted\` text NULL,
          \`mapping_json\` json NULL,
          \`schedule_type\` varchar(20) NOT NULL DEFAULT 'manual',
          \`schedule_value\` varchar(100) NULL,
          \`timezone\` varchar(60) NOT NULL DEFAULT 'Asia/Dubai',
          \`retry_policy_json\` json NULL,
          \`breaker_threshold\` int UNSIGNED NOT NULL DEFAULT 5,
          \`network_allowlist_json\` json NULL,
          \`expectation_json\` json NULL,
          \`retention_days\` int UNSIGNED NULL,
          \`checkpoint_json\` json NULL,
          \`webhook_secret_encrypted\` text NULL,
          \`health_status\` varchar(20) NOT NULL DEFAULT 'idle',
          \`last_attempt_at\` datetime(6) NULL,
          \`last_success_at\` datetime(6) NULL,
          \`last_failure_at\` datetime(6) NULL,
          \`last_error\` varchar(500) NULL,
          \`consecutive_failures\` int UNSIGNED NOT NULL DEFAULT 0,
          \`next_run_at\` datetime(6) NULL,
          \`last_message_at\` datetime(6) NULL,
          \`updated_by\` int NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_reading_sources_code\` (\`code\`),
          PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 2. execution history ─────────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, RUNS))) {
      await queryRunner.query(`
        CREATE TABLE \`reading_source_runs\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`trigger\` varchar(20) NOT NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'running',
          \`started_at\` datetime(6) NOT NULL,
          \`finished_at\` datetime(6) NULL,
          \`attempts\` int UNSIGNED NOT NULL DEFAULT 1,
          \`batches_received\` int UNSIGNED NOT NULL DEFAULT 0,
          \`batches_duplicate\` int UNSIGNED NOT NULL DEFAULT 0,
          \`batches_failed\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_received\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_inserted\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_duplicate\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_conflict\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_anomaly\` int UNSIGNED NOT NULL DEFAULT 0,
          \`rows_rejected\` int UNSIGNED NOT NULL DEFAULT 0,
          \`error_kind\` varchar(20) NULL,
          \`error_summary\` varchar(500) NULL,
          \`checkpoint_json\` json NULL,
          \`triggered_by\` int NULL,
          \`processing_node\` varchar(100) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          INDEX \`IDX_reading_source_runs_source_started\` (\`source_id\`, \`started_at\`),
          INDEX \`IDX_reading_source_runs_status\` (\`status\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_rsr_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`reading_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 3. raw payload metadata ──────────────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, PAYLOADS))) {
      await queryRunner.query(`
        CREATE TABLE \`reading_raw_payloads\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`run_id\` int NULL,
          \`batch_key\` varchar(500) NOT NULL,
          \`external_event_id\` varchar(190) NULL,
          \`file_name\` varchar(255) NULL,
          \`content_hash\` char(64) NOT NULL,
          \`content_type\` varchar(100) NULL,
          \`size_bytes\` bigint UNSIGNED NOT NULL DEFAULT 0,
          \`storage_kind\` varchar(20) NOT NULL DEFAULT 'filesystem',
          \`storage_ref\` varchar(500) NULL,
          \`source_refs_json\` json NULL,
          \`received_at\` datetime(6) NOT NULL,
          \`processed_at\` datetime(6) NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'received',
          \`error_message\` varchar(1000) NULL,
          \`retry_count\` int UNSIGNED NOT NULL DEFAULT 0,
          \`rows_received\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_inserted\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_duplicate\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_conflict\` int UNSIGNED NOT NULL DEFAULT 0,
          \`readings_anomaly\` int UNSIGNED NOT NULL DEFAULT 0,
          \`rows_rejected\` int UNSIGNED NOT NULL DEFAULT 0,
          \`rejected_json\` json NULL,
          \`retention_until\` datetime(6) NULL,
          \`purged_at\` datetime(6) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_rrp_source_hash\` (\`source_id\`, \`content_hash\`),
          UNIQUE INDEX \`UQ_rrp_source_event\` (\`source_id\`, \`external_event_id\`),
          INDEX \`IDX_rrp_source_received\` (\`source_id\`, \`received_at\`),
          INDEX \`IDX_rrp_retention\` (\`retention_until\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_rrp_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`reading_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
          CONSTRAINT \`FK_rrp_run\` FOREIGN KEY (\`run_id\`) REFERENCES \`reading_source_runs\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 4. quarantined conflicting values ────────────────────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, CONFLICTS))) {
      await queryRunner.query(`
        CREATE TABLE \`reading_conflicts\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`sub_meter_id\` int NOT NULL,
          \`meter_code\` varchar(100) NOT NULL,
          \`reading_date\` date NOT NULL,
          \`existing_reading_id\` int NULL,
          \`existing_value\` decimal(14,4) NULL,
          \`incoming_value\` decimal(14,4) NOT NULL,
          \`incoming_unit\` varchar(20) NULL,
          \`incoming_row_ref\` varchar(100) NULL,
          \`source_id\` int NULL,
          \`raw_payload_id\` int NULL,
          \`source_file_id\` int NULL,
          \`status\` varchar(20) NOT NULL DEFAULT 'open',
          \`resolved_by_id\` int NULL,
          \`resolved_at\` datetime(6) NULL,
          \`resolution_note\` varchar(500) NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_rc_meter_date_incoming\` (\`sub_meter_id\`, \`reading_date\`, \`incoming_value\`),
          INDEX \`IDX_rc_status\` (\`status\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_rc_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`reading_sources\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
          CONSTRAINT \`FK_rc_raw_payload\` FOREIGN KEY (\`raw_payload_id\`) REFERENCES \`reading_raw_payloads\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 5. the identifiers a source uses for its meters ──────────────────────────────────────────
    if (!(await this.hasTable(queryRunner, ALIASES))) {
      await queryRunner.query(`
        CREATE TABLE \`meter_external_ids\` (
          \`id\` int NOT NULL AUTO_INCREMENT,
          \`source_id\` int NOT NULL,
          \`sub_meter_id\` int NOT NULL,
          \`external_id\` varchar(100) NOT NULL,
          \`note\` varchar(255) NULL,
          \`created_by\` int NULL,
          \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
          UNIQUE INDEX \`UQ_mei_source_value\` (\`source_id\`, \`external_id\`),
          INDEX \`IDX_mei_sub_meter\` (\`sub_meter_id\`),
          PRIMARY KEY (\`id\`),
          CONSTRAINT \`FK_mei_source\` FOREIGN KEY (\`source_id\`) REFERENCES \`reading_sources\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
      `);
    }

    // ── 6. foreign keys into tables that exist independently of this feature ──────────────────────
    await this.addForeignKey(queryRunner, CONFLICTS, 'FK_rc_sub_meter', 'sub_meter_id', 'sub_meters');
    await this.addForeignKey(queryRunner, CONFLICTS, 'FK_rc_existing_reading', 'existing_reading_id', READINGS);
    await this.addForeignKey(queryRunner, CONFLICTS, 'FK_rc_resolved_by', 'resolved_by_id', 'users');
    await this.addForeignKey(queryRunner, ALIASES, 'FK_mei_sub_meter', 'sub_meter_id', 'sub_meters');

    // ── 7. traceability on the readings themselves (all NULLABLE: existing rows are untouched) ────
    // a genuinely fresh database has no meter_readings yet (migrations run before any sync would create it): the entity creates it complete
    if (await this.hasTable(queryRunner, READINGS)) {
      const columns: Array<[string, string]> = [
        ['source_id', 'int NULL'],
        ['raw_payload_id', 'int NULL'],
        ['source_row_ref', 'varchar(100) NULL'],
        ['observed_at', 'datetime(6) NULL'],
      ];
      for (const [name, definition] of columns) {
        if (!(await this.hasColumn(queryRunner, READINGS, name))) await queryRunner.query(`ALTER TABLE \`${READINGS}\` ADD COLUMN \`${name}\` ${definition}`);
      }
      await this.addForeignKey(queryRunner, READINGS, 'FK_mr_source', 'source_id', SOURCES);
      await this.addForeignKey(queryRunner, READINGS, 'FK_mr_raw_payload', 'raw_payload_id', PAYLOADS);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const lost: string[] = [];
    const tally = async (label: string, table: string, where = '1=1') => {
      if (!(await this.hasTable(queryRunner, table))) return;
      const n = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${table}\` WHERE ${where}`);
      if (n > 0) lost.push(`${n} ${label}`);
    };
    await tally('registered source(s) other than the legacy SFTP one', SOURCES, 'is_legacy = 0');
    await tally('received batch(es)', PAYLOADS);
    await tally('conflict(s)', CONFLICTS);
    await tally('meter identifier(s)', ALIASES);
    if ((await this.hasTable(queryRunner, READINGS)) && (await this.hasColumn(queryRunner, READINGS, 'source_id'))) {
      const n = await this.count(queryRunner, `SELECT COUNT(*) AS cnt FROM \`${READINGS}\` WHERE source_id IS NOT NULL OR raw_payload_id IS NOT NULL OR source_row_ref IS NOT NULL OR observed_at IS NOT NULL`);
      if (n > 0) lost.push(`${n} reading(s) that record their source`);
    }
    if (lost.length > 0) {
      throw new Error(`Refusing to undo the reading source registry: it holds ${lost.join(', ')} -- dropping it would lose where those readings came from.`);
    }

    if (await this.hasTable(queryRunner, READINGS)) {
      for (const fk of ['FK_mr_raw_payload', 'FK_mr_source']) {
        if (await this.hasConstraint(queryRunner, READINGS, fk)) await queryRunner.query(`ALTER TABLE \`${READINGS}\` DROP FOREIGN KEY \`${fk}\``);
      }
      for (const column of ['observed_at', 'source_row_ref', 'raw_payload_id', 'source_id']) {
        if (await this.hasColumn(queryRunner, READINGS, column)) await queryRunner.query(`ALTER TABLE \`${READINGS}\` DROP COLUMN \`${column}\``);
      }
    }
    for (const table of [ALIASES, CONFLICTS, PAYLOADS, RUNS, SOURCES]) {
      if (await this.hasTable(queryRunner, table)) await queryRunner.query(`DROP TABLE \`${table}\``);
    }
  }
}
