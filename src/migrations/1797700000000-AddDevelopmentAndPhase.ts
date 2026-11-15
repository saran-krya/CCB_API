import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Development and Phase: an OPTIONAL subdivision of Community → Property for communities that use
 * a master-planned Development/Phase structure. `developments` belongs to `communities` (mandatory
 * FK, same shape as `properties.community_id`). `phases` belongs to `developments` (mandatory FK).
 * `properties.phase_id` is a new, nullable column + FK — every existing Property keeps its
 * unchanged, mandatory `community_id` relationship; `phase_id` is purely additive and defaults to
 * NULL for every current row, so no backfill and no behavior change for communities that don't use
 * this structure. `ON DELETE NO ACTION` on all three new/changed FKs matches the existing
 * convention for the rest of the Community→Property→Unit hierarchy (see InitialSchemaBaseline's own
 * FK list for `properties.community_id`/`units.property_id`) — PropertyService/DevelopmentService/
 * PhaseService enforce the actual delete-dependency rules in application code, same as the rest of
 * that hierarchy already does.
 *
 * Idempotent against re-running (checks each table/column first), like this project's other
 * hand-authored migrations. down() drops only what it added, and only while empty, so rolling back
 * can never silently destroy real data (same rule as AddPasswordHistory1797600000000).
 */
export class AddDevelopmentAndPhase1797700000000 implements MigrationInterface {
    name = 'AddDevelopmentAndPhase1797700000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Fresh install: `communities`/`properties` don't exist yet before `synchronize: true`
        // creates every table (including these two new ones) straight from the entities — same
        // confirmed cold-start precedent as AddPasswordHistory1797600000000.
        if (!(await queryRunner.hasTable('communities'))) return;

        if (!(await queryRunner.hasTable('developments'))) {
            await queryRunner.query(`
                CREATE TABLE \`developments\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    \`community_id\` int NOT NULL,
                    \`development_name\` varchar(160) NOT NULL,
                    \`development_code\` varchar(50) NOT NULL,
                    \`business_code\` varchar(20) NULL,
                    \`development_status\` enum ('active', 'inactive') NOT NULL DEFAULT 'active',
                    \`description\` text NULL,
                    \`location\` varchar(255) NULL,
                    \`contact_person\` varchar(160) NULL,
                    \`contact_email\` varchar(160) NULL,
                    \`contact_phone\` varchar(30) NULL,
                    UNIQUE INDEX \`IDX_developments_development_code\` (\`development_code\`),
                    UNIQUE INDEX \`IDX_developments_business_code\` (\`business_code\`),
                    INDEX \`IDX_developments_community_id\` (\`community_id\`),
                    PRIMARY KEY (\`id\`),
                    FOREIGN KEY (\`community_id\`) REFERENCES \`communities\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await queryRunner.hasTable('phases'))) {
            await queryRunner.query(`
                CREATE TABLE \`phases\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    \`development_id\` int NOT NULL,
                    \`phase_name\` varchar(160) NOT NULL,
                    \`phase_code\` varchar(50) NOT NULL,
                    \`business_code\` varchar(20) NULL,
                    \`phase_status\` enum ('active', 'inactive') NOT NULL DEFAULT 'active',
                    \`description\` text NULL,
                    UNIQUE INDEX \`IDX_phases_phase_code\` (\`phase_code\`),
                    UNIQUE INDEX \`IDX_phases_business_code\` (\`business_code\`),
                    INDEX \`IDX_phases_development_id\` (\`development_id\`),
                    PRIMARY KEY (\`id\`),
                    FOREIGN KEY (\`development_id\`) REFERENCES \`developments\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (await queryRunner.hasTable('properties') && !(await queryRunner.hasColumn('properties', 'phase_id'))) {
            await queryRunner.query('ALTER TABLE `properties` ADD COLUMN `phase_id` int NULL');
            await queryRunner.query('ALTER TABLE `properties` ADD INDEX `IDX_properties_phase_id` (`phase_id`)');
            await queryRunner.query(
                'ALTER TABLE `properties` ADD CONSTRAINT `FK_properties_phase_id` FOREIGN KEY (`phase_id`) REFERENCES `phases`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION',
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if (await queryRunner.hasTable('properties') && await queryRunner.hasColumn('properties', 'phase_id')) {
            const [{ row_count }] = await queryRunner.query(
                'SELECT COUNT(*) AS row_count FROM `properties` WHERE `phase_id` IS NOT NULL',
            );
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to remove \`properties.phase_id\`: ${row_count} row(s) still reference a phase. Unassign them deliberately first.`);
            }
            await queryRunner.query('ALTER TABLE `properties` DROP FOREIGN KEY `FK_properties_phase_id`');
            await queryRunner.query('ALTER TABLE `properties` DROP INDEX `IDX_properties_phase_id`');
            await queryRunner.query('ALTER TABLE `properties` DROP COLUMN `phase_id`');
        }

        if (await queryRunner.hasTable('phases')) {
            const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `phases`');
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to drop \`phases\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
            }
            await queryRunner.query('DROP TABLE `phases`');
        }

        if (await queryRunner.hasTable('developments')) {
            const [{ row_count }] = await queryRunner.query('SELECT COUNT(*) AS row_count FROM `developments`');
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to drop \`developments\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
            }
            await queryRunner.query('DROP TABLE `developments`');
        }
    }
}
