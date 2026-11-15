import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Adds a UNIQUE index on `attributes.key` (Phase 4 — "add missing database indexes/constraints
 * where required").
 *
 * `attributes` has carried only `PRIMARY KEY (id)` since the baseline schema (no unique index on
 * `key` at all), yet every read in AttributeService treats `key` as if it were already globally
 * unique: getValueByKey/getCustomerValueByKey/findByKeys/findAll's `key` filter all do a bare
 * `WHERE key = ?` with no `module`/`scope`/`group_key` qualifier, the Redis cache key is simply
 * `attribute:${key}` (module/scope-independent), and both write paths that insert new rows
 * (AttributeService.seedValues / ensureCriticalDefaults) treat "a row with this key already
 * exists anywhere in the table" as the sole existence check before inserting. `module`/`groupKey`
 * on the entity are purely organizational/display groupings (which screen section an attribute's
 * row renders under) — they are never part of any lookup `WHERE` clause — so the real invariant
 * the application already depends on is a single GLOBAL unique key, not a composite one scoped to
 * `module` or `scope`. This migration makes that invariant enforced by the database instead of
 * merely assumed by application code.
 *
 * *** BEFORE RUNNING THIS MIGRATION ***, an operator MUST check for pre-existing duplicate keys —
 * this session had no access to any real database, so it could not verify none exist, and adding a
 * UNIQUE index over duplicate data fails outright. Run this first:
 *
 *     SELECT `key`, COUNT(*) AS occurrences
 *     FROM attributes
 *     GROUP BY `key`
 *     HAVING COUNT(*) > 1;
 *
 * (Omit a soft-delete filter deliberately: a UNIQUE index applies table-wide regardless of
 * `deleted_at`, exactly like every other unique index/soft-deleted-row pair in this codebase —
 * see AddMfaToUsers/AddPasswordRecoveryTokens' own token_hash indexes for the same tradeoff — so
 * duplicates must be resolved even if one of the colliding rows is soft-deleted.) If any key comes
 * back with occurrences > 1, resolve it manually first (rename, merge, or delete the extra row, as
 * appropriate for that key) — this migration does not and cannot do that for you.
 *
 * Index name (`IDX_b478f4646843565d265c124fc3`) matches what TypeORM's DefaultNamingStrategy
 * generates for `@Index({ unique: true })` on `Attribute.key` (sha1 of `attributes_key`), so a
 * developer machine running with `synchronize: true` (dev-only — see runtime-config.ts) sees no
 * drift between this migration and the entity's own decorator and never tries to add/drop the
 * same index again on next start.
 *
 * Idempotent against re-running (checks index existence first via information_schema, the same way
 * AddSessionTableCompositeIndexes/AddPrincipalTypeToAuthTables do), like this project's other
 * hand-authored migrations. down() drops only the index it added; no column, row or other index is
 * touched.
 */
export class AddAttributeKeyUniqueConstraint1796200000000 implements MigrationInterface {
    name = 'AddAttributeKeyUniqueConstraint1796200000000'

    private readonly attributesKeyIndex = 'IDX_b478f4646843565d265c124fc3';

    /** QueryRunner has no `hasIndex`, so check information_schema directly — the same technique
     *  AddSessionTableCompositeIndexes/AddPrincipalTypeToAuthTables use. */
    private async hasIndex(queryRunner: QueryRunner, table: string, indexName: string): Promise<boolean> {
        const rows = await queryRunner.query(
            `SELECT 1 FROM information_schema.STATISTICS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
            [table, indexName],
        );
        return rows.length > 0;
    }

    public async up(queryRunner: QueryRunner): Promise<void> {
        // Fresh install: migrations run before `synchronize: true` does (see 1788342228029's own
        // comment for the confirmed cold-start evidence), so `attributes` doesn't exist yet. Safe to
        // skip: `synchronize` creates it immediately after migrations finish, already carrying this
        // unique index from the entity's own `@Index({ unique: true })` decorator.
        if (!(await queryRunner.hasTable('attributes'))) return;

        if (!(await this.hasIndex(queryRunner, 'attributes', this.attributesKeyIndex))) {
            // See this file's own doc comment: run the duplicate-check SELECT above first. This
            // statement fails outright (ER_DUP_ENTRY) if any duplicate `key` remains.
            await queryRunner.query(
                `ALTER TABLE \`attributes\` ADD UNIQUE INDEX \`${this.attributesKeyIndex}\` (\`key\`)`,
            );
        }
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        if ((await queryRunner.hasTable('attributes')) && (await this.hasIndex(queryRunner, 'attributes', this.attributesKeyIndex))) {
            await queryRunner.query(`ALTER TABLE \`attributes\` DROP INDEX \`${this.attributesKeyIndex}\``);
        }
    }
}
