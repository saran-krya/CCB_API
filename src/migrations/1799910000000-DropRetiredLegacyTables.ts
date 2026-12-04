import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Stage B of the legacy-table retirement, part 2 of 2 — THE DESTRUCTIVE ONE. Part 1 is 1799900000000-RetireLegacyCatalogueAndSyncConfig.
 *
 * Drops the 13 tables that no feature uses any more, in the order that respects their foreign keys, and the structure that hung on them:
 *
 *   leftovers of the paused SaaS experiment   user_invitations, organizations, subscription_plans, user_categories, user_types
 *   retired Provider Management               provider_assignments, provider_roles, csp_assignment_settings, providers
 *   retired Cooling Service Agreement         cooling_service_agreement_history, cooling_service_agreements   (+ its typeorm_metadata row)
 *   retired Development / Phase               phases, developments   (+ properties.phase_id with its foreign key, and the two ENUM values)
 *
 * The hierarchy is Community -> Property -> Unit; the master data, the meters, the customers, tariffs, billing, RBAC and the audit trail are not touched.
 * No table here was read or written by any code (entities are removed in the same change); every one is empty except two known default rows
 * (organizations INTERNAL-DEMO, csp_assignment_settings 'SINGLE').
 *
 * Safety rules this file keeps:
 *   - Every precondition is checked BEFORE the first change; any failure throws and NOTHING is altered. The checks: every table that must be empty is empty
 *     and the two default rows are exactly those rows; no property has a phase; no sync row holds a retired entity type; part 1 has run; no foreign key from a
 *     table that stays points into the 13 (except properties.phase_id); the two meter_assignments generated-column rows of typeorm_metadata are present.
 *   - Plain DROP TABLE — no CASCADE, no FOREIGN_KEY_CHECKS toggle: if anything still references a table, MySQL refuses and the migration fails loudly.
 *   - MySQL DDL commits implicitly, so TypeORM cannot roll this back. Every step therefore looks at the current state first, and a re-run after a failure
 *     completes the remaining steps (a second run on a finished database changes nothing).
 *   - After the last step the migration re-reads the result and throws on any mismatch: the 13 tables are gone, properties.phase_id is gone, the foreign-key
 *     count dropped by exactly the keys these tables owned (plus properties.phase_id), and the row counts of communities, properties, units, master_meters,
 *     sub_meters, meter_assignments, entity_source_mappings and sync_record_results are unchanged.
 *
 * down() recreates the STRUCTURE (the 13 tables from the DDL captured on 2026-11-28, properties.phase_id with its foreign key, the two ENUM values, the
 * typeorm_metadata row) and the only two rows that could ever have existed. No other data can come back — and none can have been lost, because up() refuses to
 * run while any other row exists.
 */
const SAAS = ['user_invitations', 'organizations', 'subscription_plans', 'user_categories', 'user_types'];
const PROVIDER = ['provider_assignments', 'provider_roles', 'csp_assignment_settings', 'providers'];
const COOLING = ['cooling_service_agreement_history', 'cooling_service_agreements'];
const HIERARCHY = ['phases', 'developments'];
/** Drop order: each group is children-first; the groups do not depend on one another. */
const DROP_ORDER = [...HIERARCHY, ...PROVIDER, ...COOLING, ...SAAS];
const MUST_BE_EMPTY = DROP_ORDER.filter((table) => table !== 'organizations' && table !== 'csp_assignment_settings');
const SYNC_TABLES = ['entity_source_mappings', 'sync_record_results'];
const KEPT_ROW_COUNTS = ['communities', 'properties', 'units', 'master_meters', 'sub_meters', 'meter_assignments', 'entity_source_mappings', 'sync_record_results'];
const ENUM_WITHOUT_RETIRED = "ENUM('communities','properties','units','master_meters','sub_meters')";
const ENUM_WITH_RETIRED = "ENUM('communities','developments','phases','properties','units','master_meters','sub_meters')";

async function count(queryRunner: QueryRunner, table: string, where = '1 = 1'): Promise<number> {
  const [{ n }]: { n: number | string }[] = await queryRunner.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE ${where}`);
  return Number(n);
}

async function constraintCount(queryRunner: QueryRunner, owned = false): Promise<number> {
  const [{ n }]: { n: number | string }[] = owned
    ? await queryRunner.query(
        'SELECT COUNT(*) AS n FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND (TABLE_NAME IN (?) OR REFERENCED_TABLE_NAME IN (?))',
        [DROP_ORDER, DROP_ORDER],
      )
    : await queryRunner.query('SELECT COUNT(*) AS n FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()');
  return Number(n);
}

interface Baseline {
  constraintsBefore: number;
  constraintsOwned: number;
  keptRows: Record<string, number>;
}

/** Every precondition, read-only. Throws (changing nothing) when any one fails. */
async function checkPreconditions(queryRunner: QueryRunner): Promise<Baseline> {
  const problems: string[] = [];

  for (const table of MUST_BE_EMPTY) {
    if ((await queryRunner.hasTable(table)) && (await count(queryRunner, table)) > 0) problems.push(`${table} holds rows`);
  }
  if (await queryRunner.hasTable('organizations')) {
    const rows = await count(queryRunner, 'organizations');
    const seed = await count(queryRunner, 'organizations', "code = 'INTERNAL-DEMO'");
    if (!(rows === 0 || (rows === 1 && seed === 1))) problems.push('organizations holds something other than its INTERNAL-DEMO seed row');
  }
  if (await queryRunner.hasTable('csp_assignment_settings')) {
    const rows = await count(queryRunner, 'csp_assignment_settings');
    const single = await count(queryRunner, 'csp_assignment_settings', "mode = 'SINGLE'");
    if (!(rows === 0 || (rows === 1 && single === 1))) problems.push("csp_assignment_settings holds something other than its default 'SINGLE' row");
  }
  if ((await queryRunner.hasColumn('properties', 'phase_id')) && (await count(queryRunner, 'properties', 'phase_id IS NOT NULL')) > 0) {
    problems.push('a property still has a phase');
  }
  for (const table of SYNC_TABLES) {
    if (!(await queryRunner.hasTable(table))) continue;
    const n = await count(queryRunner, table, "entity_type IN ('developments', 'phases')");
    if (n > 0) problems.push(`${table} holds ${n} developments / phases row(s)`);
  }
  if ((await queryRunner.hasTable('integration_sources')) && (await queryRunner.hasColumn('integration_sources', 'supported_entities'))) {
    const n = await count(queryRunner, 'integration_sources', `JSON_OVERLAPS(supported_entities, CAST('["developments","phases"]' AS JSON))`);
    if (n > 0) problems.push('1799900000000-RetireLegacyCatalogueAndSyncConfig has not run: an integration source still lists developments / phases');
  }
  const inbound: { child: string; col: string; parent: string }[] = await queryRunner.query(
    'SELECT TABLE_NAME AS child, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS parent FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IN (?)',
    [DROP_ORDER],
  );
  for (const key of inbound) {
    const insideTheSet = DROP_ORDER.includes(key.child);
    const theColumnThisMigrationDrops = key.child === 'properties' && key.col === 'phase_id';
    if (!insideTheSet && !theColumnThisMigrationDrops) problems.push(`${key.child}.${key.col} references ${key.parent}`);
  }
  if ((await queryRunner.hasTable('meter_assignments')) && (await queryRunner.hasTable('typeorm_metadata'))) {
    const n = await count(queryRunner, 'typeorm_metadata', "`type` = 'GENERATED_COLUMN' AND `table` = 'meter_assignments'");
    if (n !== 2) problems.push(`expected the 2 meter_assignments generated-column rows in typeorm_metadata, found ${n}`);
  }
  if (problems.length > 0) throw new Error(`Refusing to drop the retired tables — nothing was changed: ${problems.join('; ')}`);

  const keptRows: Record<string, number> = {};
  for (const table of KEPT_ROW_COUNTS) if (await queryRunner.hasTable(table)) keptRows[table] = await count(queryRunner, table);
  return { constraintsBefore: await constraintCount(queryRunner), constraintsOwned: await constraintCount(queryRunner, true), keptRows };
}

/** A: the two entity_type ENUMs lose the two retired values (a rebuild of two small tables; their keys are kept). */
async function shrinkEntityTypeEnum(queryRunner: QueryRunner, table: string): Promise<void> {
  if (!(await queryRunner.hasTable(table))) return;
  const [column]: { columnType: string }[] = await queryRunner.query(
    "SELECT COLUMN_TYPE AS columnType FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'entity_type'",
    [table],
  );
  if (!column || !/developments|phases/.test(column.columnType)) return; // already shrunk
  await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`entity_type\` ${ENUM_WITHOUT_RETIRED} NOT NULL`);
}

/** B: properties loses phase_id — the foreign key first, then the column (its single-column index goes with it). */
async function dropPropertyPhase(queryRunner: QueryRunner): Promise<void> {
  if (!(await queryRunner.hasTable('properties'))) return;
  const keys: { name: string }[] = await queryRunner.query(
    "SELECT CONSTRAINT_NAME AS name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'phase_id' AND REFERENCED_TABLE_NAME IS NOT NULL",
  );
  for (const { name } of keys) await queryRunner.query(`ALTER TABLE \`properties\` DROP FOREIGN KEY \`${name}\``);
  if (await queryRunner.hasColumn('properties', 'phase_id')) await queryRunner.query('ALTER TABLE `properties` DROP COLUMN `phase_id`');
}

/** Plain DROP TABLE: if anything still references the table, MySQL refuses — there is no CASCADE and no FOREIGN_KEY_CHECKS toggle here. */
async function dropTable(queryRunner: QueryRunner, table: string): Promise<void> {
  if (await queryRunner.hasTable(table)) await queryRunner.query(`DROP TABLE \`${table}\``);
}

/** Throws when what is left in the database is not exactly what removing the 13 tables should leave. */
async function verify(queryRunner: QueryRunner, before: Baseline): Promise<void> {
  const present: { name: string }[] = await queryRunner.query(
    'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)',
    [DROP_ORDER],
  );
  if (present.length > 0) throw new Error(`Post-check FAILED: still present: ${present.map((row) => row.name).join(', ')}`);
  if (await queryRunner.hasColumn('properties', 'phase_id')) throw new Error('Post-check FAILED: properties.phase_id is still there');
  const expected = before.constraintsBefore - before.constraintsOwned;
  const actual = await constraintCount(queryRunner);
  if (actual !== expected) throw new Error(`Post-check FAILED: ${actual} foreign keys remain, expected ${expected} (${before.constraintsBefore} before, ${before.constraintsOwned} owned by the dropped tables or by properties.phase_id)`);
  for (const [table, rows] of Object.entries(before.keptRows)) {
    const now = await count(queryRunner, table);
    if (now !== rows) throw new Error(`Post-check FAILED: ${table} had ${rows} rows, has ${now}`);
  }
  if (await queryRunner.hasTable('typeorm_metadata')) {
    const cooling = await count(queryRunner, 'typeorm_metadata', "`table` = 'cooling_service_agreements'");
    if (cooling !== 0) throw new Error('Post-check FAILED: the cooling_service_agreements typeorm_metadata row is still there');
    if (await queryRunner.hasTable('meter_assignments')) {
      const meter = await count(queryRunner, 'typeorm_metadata', "`type` = 'GENERATED_COLUMN' AND `table` = 'meter_assignments'");
      if (meter !== 2) throw new Error(`Post-check FAILED: ${meter} meter_assignments generated-column rows remain in typeorm_metadata, expected 2`);
    }
  }
}

/** DDL captured with SHOW CREATE TABLE on the local `ccb` on 2026-11-28 (AUTO_INCREMENT counters removed). Used by down() only. */
const RECREATE_DDL: Record<string, string> = {
  subscription_plans: "CREATE TABLE `subscription_plans` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `name` varchar(120) NOT NULL,\n  `code` varchar(50) NOT NULL,\n  `description` text,\n  `max_users` int DEFAULT NULL,\n  `max_communities` int DEFAULT NULL,\n  `max_properties` int DEFAULT NULL,\n  `is_active` tinyint NOT NULL DEFAULT '1',\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_subscription_plans_code` (`code`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  organizations: "CREATE TABLE `organizations` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `name` varchar(160) NOT NULL,\n  `code` varchar(50) NOT NULL,\n  `organization_type` enum('residential','commercial','mixed_use','other') NOT NULL DEFAULT 'other',\n  `primary_contact_name` varchar(160) NOT NULL,\n  `primary_contact_email` varchar(160) NOT NULL,\n  `primary_contact_phone` varchar(30) DEFAULT NULL,\n  `address` varchar(255) DEFAULT NULL,\n  `country` varchar(100) DEFAULT NULL,\n  `timezone` varchar(64) NOT NULL DEFAULT 'UTC',\n  `organization_status` enum('pending','active','suspended','inactive') NOT NULL DEFAULT 'pending',\n  `subscription_plan_id` int DEFAULT NULL,\n  `subscription_start_date` date DEFAULT NULL,\n  `subscription_expiry_date` date DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_organizations_code` (`code`),\n  KEY `subscription_plan_id` (`subscription_plan_id`),\n  CONSTRAINT `organizations_ibfk_1` FOREIGN KEY (`subscription_plan_id`) REFERENCES `subscription_plans` (`id`) ON DELETE SET NULL\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  user_invitations: "CREATE TABLE `user_invitations` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `organization_id` int NOT NULL,\n  `user_id` int NOT NULL,\n  `invited_email` varchar(160) NOT NULL,\n  `token_hash` varchar(128) NOT NULL,\n  `expires_at` datetime NOT NULL,\n  `used_at` datetime DEFAULT NULL,\n  `invited_by_id` int DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_user_invitations_token_hash` (`token_hash`),\n  KEY `organization_id` (`organization_id`),\n  KEY `user_id` (`user_id`),\n  KEY `invited_by_id` (`invited_by_id`),\n  CONSTRAINT `user_invitations_ibfk_1` FOREIGN KEY (`organization_id`) REFERENCES `organizations` (`id`) ON DELETE CASCADE,\n  CONSTRAINT `user_invitations_ibfk_2` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,\n  CONSTRAINT `user_invitations_ibfk_3` FOREIGN KEY (`invited_by_id`) REFERENCES `users` (`id`) ON DELETE SET NULL\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  user_categories: "CREATE TABLE `user_categories` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `name` varchar(150) NOT NULL,\n  `description` varchar(500) DEFAULT NULL,\n  `active` tinyint NOT NULL DEFAULT '1',\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_34360b38339a7adaaeb13f90bd` (`name`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  user_types: "CREATE TABLE `user_types` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `name` varchar(100) NOT NULL,\n  `description` varchar(255) DEFAULT NULL,\n  `isActive` tinyint NOT NULL DEFAULT '1',\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_43a206b10365efbb4c3189a049` (`name`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  providers: "CREATE TABLE `providers` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `provider_name` varchar(160) NOT NULL,\n  `provider_code` varchar(50) NOT NULL,\n  `business_code` varchar(20) DEFAULT NULL,\n  `provider_status` enum('active','inactive') NOT NULL DEFAULT 'active',\n  `description` text,\n  `address` varchar(255) DEFAULT NULL,\n  `city` varchar(100) DEFAULT NULL,\n  `country` varchar(100) DEFAULT 'UAE',\n  `contact_person` varchar(160) DEFAULT NULL,\n  `contact_email` varchar(160) DEFAULT NULL,\n  `contact_phone` varchar(30) DEFAULT NULL,\n  `registration_number` varchar(60) DEFAULT NULL,\n  `trn` varchar(20) DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_1bd8e647a483ee19e834c4a66f` (`provider_code`),\n  UNIQUE KEY `IDX_379225bc735ac297fd99fbc19d` (`business_code`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  provider_roles: "CREATE TABLE `provider_roles` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `provider_id` int NOT NULL,\n  `role` enum('CSP','BSP') NOT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_0a41e9ede0286f2b631225e7e2` (`provider_id`,`role`),\n  CONSTRAINT `FK_3faba0ccf78f0c9b22e00bd4c76` FOREIGN KEY (`provider_id`) REFERENCES `providers` (`id`) ON DELETE CASCADE\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  provider_assignments: "CREATE TABLE `provider_assignments` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `provider_id` int NOT NULL,\n  `role` enum('CSP','BSP') NOT NULL,\n  `community_id` int NOT NULL,\n  `property_id` int DEFAULT NULL,\n  `assignment_status` enum('active','inactive') NOT NULL DEFAULT 'active',\n  `effective_from` date NOT NULL,\n  `effective_to` date DEFAULT NULL,\n  `notes` text,\n  PRIMARY KEY (`id`),\n  KEY `IDX_provider_assignments_scope` (`role`,`community_id`,`property_id`,`assignment_status`),\n  KEY `FK_9659aeb7cfe2d64f86e8b1f2fae` (`provider_id`),\n  KEY `FK_09896e930263567b911f626f424` (`community_id`),\n  KEY `FK_210e841d8557292a96ddfdc37a4` (`property_id`),\n  CONSTRAINT `FK_09896e930263567b911f626f424` FOREIGN KEY (`community_id`) REFERENCES `communities` (`id`),\n  CONSTRAINT `FK_210e841d8557292a96ddfdc37a4` FOREIGN KEY (`property_id`) REFERENCES `properties` (`id`),\n  CONSTRAINT `FK_9659aeb7cfe2d64f86e8b1f2fae` FOREIGN KEY (`provider_id`) REFERENCES `providers` (`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  csp_assignment_settings: "CREATE TABLE `csp_assignment_settings` (\n  `id` int NOT NULL,\n  `mode` enum('SINGLE','MULTIPLE') NOT NULL DEFAULT 'SINGLE',\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `updated_by_id` int DEFAULT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  developments: "CREATE TABLE `developments` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `community_id` int NOT NULL,\n  `development_name` varchar(160) NOT NULL,\n  `development_code` varchar(50) NOT NULL,\n  `business_code` varchar(20) DEFAULT NULL,\n  `development_status` enum('active','inactive','archived') NOT NULL DEFAULT 'active',\n  `status_source` enum('manual','external') DEFAULT NULL,\n  `description` text,\n  `location` varchar(255) DEFAULT NULL,\n  `contact_person` varchar(160) DEFAULT NULL,\n  `contact_email` varchar(160) DEFAULT NULL,\n  `contact_phone` varchar(30) DEFAULT NULL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_97e70eddba915141dbd23e931d` (`development_code`),\n  UNIQUE KEY `IDX_d6d69919837afdfb3179e87695` (`business_code`),\n  KEY `FK_2c9a9a8101278edae5700514c20` (`community_id`),\n  CONSTRAINT `FK_2c9a9a8101278edae5700514c20` FOREIGN KEY (`community_id`) REFERENCES `communities` (`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  phases: "CREATE TABLE `phases` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `development_id` int NOT NULL,\n  `phase_name` varchar(160) NOT NULL,\n  `phase_code` varchar(50) NOT NULL,\n  `business_code` varchar(20) DEFAULT NULL,\n  `phase_status` enum('active','inactive','archived') NOT NULL DEFAULT 'active',\n  `status_source` enum('manual','external') DEFAULT NULL,\n  `description` text,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `IDX_8546134bfd885b37467961044a` (`phase_code`),\n  UNIQUE KEY `IDX_eeac6b0cd555fdc1abf6bb608b` (`business_code`),\n  KEY `FK_da0e89a0cb065f689573686573d` (`development_id`),\n  CONSTRAINT `FK_da0e89a0cb065f689573686573d` FOREIGN KEY (`development_id`) REFERENCES `developments` (`id`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  cooling_service_agreements: "CREATE TABLE `cooling_service_agreements` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `unit_id` int NOT NULL,\n  `status` enum('pending_activation','active','suspended','terminated') NOT NULL DEFAULT 'pending_activation',\n  `activated_at` datetime DEFAULT NULL,\n  `suspended_at` datetime DEFAULT NULL,\n  `terminated_at` datetime DEFAULT NULL,\n  `active_unit_key` int GENERATED ALWAYS AS ((case when (`status` <> _utf8mb4'terminated') then `unit_id` else NULL end)) VIRTUAL,\n  PRIMARY KEY (`id`),\n  UNIQUE KEY `UQ_csa_active_unit` (`active_unit_key`),\n  KEY `FK_csa_unit` (`unit_id`),\n  CONSTRAINT `FK_csa_unit` FOREIGN KEY (`unit_id`) REFERENCES `units` (`id`) ON DELETE CASCADE\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
  cooling_service_agreement_history: "CREATE TABLE `cooling_service_agreement_history` (\n  `id` int NOT NULL AUTO_INCREMENT,\n  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),\n  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),\n  `deleted_at` datetime(6) DEFAULT NULL,\n  `agreement_id` int NOT NULL,\n  `action_type` enum('created','activated','suspended','resumed','terminated','migrated_from_unit_status') NOT NULL,\n  `performed_by` int DEFAULT NULL,\n  `actor_type` enum('user','system') DEFAULT NULL,\n  `performed_at` datetime NOT NULL,\n  `comments` text,\n  PRIMARY KEY (`id`),\n  KEY `FK_csah_agreement` (`agreement_id`),\n  CONSTRAINT `FK_csah_agreement` FOREIGN KEY (`agreement_id`) REFERENCES `cooling_service_agreements` (`id`) ON DELETE CASCADE\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci",
};

/** The only rows these tables could hold (see checkPreconditions); down() puts them back. */
const DEMO_ORGANIZATION_ROW = "INSERT INTO `organizations` SET `id` = 1, `created_at` = '2026-11-10 10:40:17.712585', `updated_at` = '2026-11-10 10:40:17.712585', `deleted_at` = NULL, `name` = 'Internal Demo Organization', `code` = 'INTERNAL-DEMO', `organization_type` = 'other', `primary_contact_name` = 'CCB Platform Team', `primary_contact_email` = 'platform@ccb.local', `primary_contact_phone` = NULL, `address` = NULL, `country` = NULL, `timezone` = 'UTC', `organization_status` = 'active', `subscription_plan_id` = NULL, `subscription_start_date` = NULL, `subscription_expiry_date` = NULL";
const DEFAULT_CSP_SETTINGS_ROW = "INSERT INTO `csp_assignment_settings` SET `id` = 1, `mode` = 'SINGLE', `updated_at` = '2026-11-16 15:17:55.000000', `updated_by_id` = 1";

export class DropRetiredLegacyTables1799910000000 implements MigrationInterface {
  name = 'DropRetiredLegacyTables1799910000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const before = await checkPreconditions(queryRunner);

    for (const table of SYNC_TABLES) await shrinkEntityTypeEnum(queryRunner, table);
    await dropPropertyPhase(queryRunner);
    for (const table of DROP_ORDER) await dropTable(queryRunner, table);
    // The one orphaned metadata row (exact predicate; only when it is there, so a finished database sees no write at all). The two meter_assignments rows are a
    // different `table` value and stay.
    if ((await queryRunner.hasTable('typeorm_metadata')) && (await count(queryRunner, 'typeorm_metadata', "`table` = 'cooling_service_agreements'")) > 0) {
      await queryRunner.query("DELETE FROM `typeorm_metadata` WHERE `type` = 'GENERATED_COLUMN' AND `table` = 'cooling_service_agreements'");
    }

    await verify(queryRunner, before);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Parents first. Each step looks at the current state, so a re-run completes what a failed run left.
    for (const table of ['subscription_plans', 'organizations', 'user_invitations', 'user_categories', 'user_types', 'providers', 'provider_roles', 'provider_assignments', 'csp_assignment_settings', 'developments', 'phases']) {
      if (!(await queryRunner.hasTable(table))) await queryRunner.query(RECREATE_DDL[table]);
    }
    if ((await count(queryRunner, 'organizations')) === 0) await queryRunner.query(DEMO_ORGANIZATION_ROW);
    if ((await count(queryRunner, 'csp_assignment_settings')) === 0) await queryRunner.query(DEFAULT_CSP_SETTINGS_ROW);

    if (!(await queryRunner.hasColumn('properties', 'phase_id'))) {
      await queryRunner.query(
        'ALTER TABLE `properties` ADD COLUMN `phase_id` int DEFAULT NULL, ADD CONSTRAINT `FK_97d2c07529f3813dbac8c10c488` FOREIGN KEY (`phase_id`) REFERENCES `phases` (`id`)',
      );
    }
    for (const table of ['cooling_service_agreements', 'cooling_service_agreement_history']) {
      if (!(await queryRunner.hasTable(table))) await queryRunner.query(RECREATE_DDL[table]);
    }
    if (await queryRunner.hasTable('typeorm_metadata')) {
      await queryRunner.query(
        "INSERT INTO `typeorm_metadata` (`type`, `database`, `schema`, `table`, `name`, `value`) SELECT 'GENERATED_COLUMN', NULL, DATABASE(), 'cooling_service_agreements', 'active_unit_key', 'CASE WHEN `status` <> ''terminated'' THEN `unit_id` ELSE NULL END' FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM `typeorm_metadata` WHERE `table` = 'cooling_service_agreements')",
      );
    }
    for (const table of SYNC_TABLES) {
      if (await queryRunner.hasTable(table)) await queryRunner.query(`ALTER TABLE \`${table}\` MODIFY COLUMN \`entity_type\` ${ENUM_WITH_RETIRED} NOT NULL`);
    }
  }
}
