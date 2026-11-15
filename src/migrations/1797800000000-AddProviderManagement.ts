import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Provider Master (CSP/BSP) + dynamic CSP assignment architecture. Four new tables, purely
 * additive — nothing existing changes shape. `providers` is deliberately separate from the
 * customer-facing `company` table (see Provider entity's own doc comment). `provider_roles` lets
 * one Provider hold CSP, BSP, or both. `csp_assignment_settings` is a one-row (id=1) runtime toggle
 * (SINGLE/MULTIPLE) — absent row = SINGLE, the safe default, same convention as
 * `app_branding_settings`. `provider_assignments` is the actual Community-wide (or
 * Property-override) assignment, effective-dated, with `ON DELETE NO ACTION` on every FK matching
 * this codebase's existing convention for the Community→Property hierarchy (application-level
 * dependency checks are the real guard, not the FK — see PropertyService/DevelopmentService's own
 * precedent).
 *
 * Idempotent against re-running (checks each table first). down() refuses to drop any table that
 * holds a row, same rule as every other hand-authored migration in this project.
 */
export class AddProviderManagement1797800000000 implements MigrationInterface {
    name = 'AddProviderManagement1797800000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Fresh install: `communities`/`properties` don't exist yet before `synchronize: true`
        // creates every table (including these four new ones) straight from the entities — same
        // confirmed cold-start precedent as the Development/Phase migration.
        if (!(await queryRunner.hasTable('communities'))) return;

        if (!(await queryRunner.hasTable('providers'))) {
            await queryRunner.query(`
                CREATE TABLE \`providers\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    \`provider_name\` varchar(160) NOT NULL,
                    \`provider_code\` varchar(50) NOT NULL,
                    \`business_code\` varchar(20) NULL,
                    \`provider_status\` enum ('active', 'inactive') NOT NULL DEFAULT 'active',
                    \`description\` text NULL,
                    \`address\` varchar(255) NULL,
                    \`city\` varchar(100) NULL,
                    \`country\` varchar(100) NULL DEFAULT 'UAE',
                    \`contact_person\` varchar(160) NULL,
                    \`contact_email\` varchar(160) NULL,
                    \`contact_phone\` varchar(30) NULL,
                    \`registration_number\` varchar(60) NULL,
                    \`trn\` varchar(20) NULL,
                    UNIQUE INDEX \`IDX_providers_provider_code\` (\`provider_code\`),
                    UNIQUE INDEX \`IDX_providers_business_code\` (\`business_code\`),
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await queryRunner.hasTable('provider_roles'))) {
            await queryRunner.query(`
                CREATE TABLE \`provider_roles\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    \`provider_id\` int NOT NULL,
                    \`role\` enum ('CSP', 'BSP') NOT NULL,
                    UNIQUE INDEX \`IDX_provider_roles_provider_role\` (\`provider_id\`, \`role\`),
                    PRIMARY KEY (\`id\`),
                    FOREIGN KEY (\`provider_id\`) REFERENCES \`providers\`(\`id\`) ON DELETE CASCADE ON UPDATE NO ACTION
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await queryRunner.hasTable('csp_assignment_settings'))) {
            await queryRunner.query(`
                CREATE TABLE \`csp_assignment_settings\` (
                    \`id\` int NOT NULL,
                    \`mode\` enum ('SINGLE', 'MULTIPLE') NOT NULL DEFAULT 'SINGLE',
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`updated_by_id\` int NULL,
                    PRIMARY KEY (\`id\`)
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }

        if (!(await queryRunner.hasTable('provider_assignments'))) {
            await queryRunner.query(`
                CREATE TABLE \`provider_assignments\` (
                    \`id\` int NOT NULL AUTO_INCREMENT,
                    \`created_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
                    \`updated_at\` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
                    \`deleted_at\` datetime(6) NULL,
                    \`provider_id\` int NOT NULL,
                    \`role\` enum ('CSP', 'BSP') NOT NULL,
                    \`community_id\` int NOT NULL,
                    \`property_id\` int NULL,
                    \`assignment_status\` enum ('active', 'inactive') NOT NULL DEFAULT 'active',
                    \`effective_from\` date NOT NULL,
                    \`effective_to\` date NULL,
                    \`notes\` text NULL,
                    INDEX \`IDX_provider_assignments_scope\` (\`role\`, \`community_id\`, \`property_id\`, \`assignment_status\`),
                    PRIMARY KEY (\`id\`),
                    FOREIGN KEY (\`provider_id\`) REFERENCES \`providers\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
                    FOREIGN KEY (\`community_id\`) REFERENCES \`communities\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION,
                    FOREIGN KEY (\`property_id\`) REFERENCES \`properties\`(\`id\`) ON DELETE NO ACTION ON UPDATE NO ACTION
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
            `);
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        for (const table of ['provider_assignments', 'csp_assignment_settings', 'provider_roles', 'providers']) {
            if (!(await queryRunner.hasTable(table))) continue;
            const [{ row_count }] = await queryRunner.query(`SELECT COUNT(*) AS row_count FROM \`${table}\``);
            if (Number(row_count) > 0) {
                throw new Error(`Refusing to drop \`${table}\`: it holds ${row_count} row(s). Export or remove them deliberately first.`);
            }
        }
        await queryRunner.query('DROP TABLE IF EXISTS `provider_assignments`');
        await queryRunner.query('DROP TABLE IF EXISTS `csp_assignment_settings`');
        await queryRunner.query('DROP TABLE IF EXISTS `provider_roles`');
        await queryRunner.query('DROP TABLE IF EXISTS `providers`');
    }
}
