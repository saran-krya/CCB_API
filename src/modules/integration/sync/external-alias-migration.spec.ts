import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getMetadataArgsStorage } from 'typeorm';
import { EntitySourceMapping } from '../entities/entity-source-mapping.entity';

/**
 * The migration of the source's second identifier (`entity_source_mappings.external_alias`) against a stand-in for the database that answers the schema questions it asks and records what it is given. No database
 * is touched. What it pins down: the column and the unique key it creates are the ones the entity declares (a database built from the migration and one built by the development schema sync agree), it only
 * ADDS, it can be run again or after the schema sync without doing anything, and `down()` refuses to throw stored aliases away. Staged in src/migrations-pending until promoted; this finds it in either.
 */

const NAME = '1800040000000-ExternalAliasOnEntitySourceMappings';
const location = [join(__dirname, '../../../migrations', NAME), join(__dirname, '../../../migrations-pending', NAME)].find((candidate) => existsSync(`${candidate}.ts`));
if (!location) throw new Error(`The migration ${NAME} is in neither src/migrations nor src/migrations-pending.`);
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { ExternalAliasOnEntitySourceMappings1800040000000: Migration } = require(location) as { ExternalAliasOnEntitySourceMappings1800040000000: new () => { up(runner: never): Promise<void>; down(runner: never): Promise<void> } };

class FakeDatabase {
  hasColumn = false;
  hasIndex = false;
  storedAliases = 0;
  readonly executed: string[] = [];
  readonly query = jest.fn(async (sql: string): Promise<unknown> => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.includes('information_schema.COLUMNS')) return [{ cnt: this.hasColumn ? 1 : 0 }];
    if (text.includes('information_schema.STATISTICS')) return [{ cnt: this.hasIndex ? 1 : 0 }];
    if (text.startsWith('SELECT COUNT(*) AS cnt FROM `entity_source_mappings` WHERE `external_alias` IS NOT NULL')) return [{ cnt: this.storedAliases }];
    this.executed.push(text);
    if (/^ALTER TABLE `entity_source_mappings` ADD COLUMN `external_alias`/.test(text)) this.hasColumn = true;
    if (/^CREATE UNIQUE INDEX `UQ_esm_source_alias`/.test(text)) this.hasIndex = true;
    if (/^DROP INDEX `UQ_esm_source_alias`/.test(text)) this.hasIndex = false;
    if (/^ALTER TABLE `entity_source_mappings` DROP COLUMN `external_alias`/.test(text)) this.hasColumn = false;
    return undefined;
  });
}

const up = (database: FakeDatabase) => new Migration().up(database as never);
const down = (database: FakeDatabase) => new Migration().down(database as never);

describe('the external alias migration', () => {
  it('adds one nullable column and one unique key and does nothing else — it only ADDS', async () => {
    const database = new FakeDatabase();

    await up(database);

    expect(database.executed).toEqual([
      'ALTER TABLE `entity_source_mappings` ADD COLUMN `external_alias` varchar(150) NULL',
      'CREATE UNIQUE INDEX `UQ_esm_source_alias` ON `entity_source_mappings` (`source_id`, `entity_type`, `external_alias`)',
    ]);
    for (const statement of database.executed) expect(statement).not.toMatch(/\b(DROP|DELETE|TRUNCATE|INSERT|UPDATE|RENAME|MODIFY)\b/i);
  });

  it('is the column and the key the entity declares — length, nullability and the three key columns — so a database built from the migration and one built by the schema sync agree', () => {
    const storage = getMetadataArgsStorage();
    const column = storage.columns.find((candidate) => candidate.target === EntitySourceMapping && candidate.propertyName === 'externalAlias');
    expect(column?.options).toMatchObject({ name: 'external_alias', type: 'varchar', length: 150, nullable: true });
    const index = storage.indices.find((candidate) => candidate.target === EntitySourceMapping && candidate.name === 'UQ_esm_source_alias');
    expect(index?.unique).toBe(true);
    expect(index?.columns).toEqual(['source', 'entityType', 'externalAlias']);
  });

  it('can be run again, and does nothing on a development database whose schema sync already added the column and the key', async () => {
    const database = new FakeDatabase();
    await up(database);
    await up(database);
    expect(database.executed).toHaveLength(2);

    const synced = new FakeDatabase();
    synced.hasColumn = true;
    synced.hasIndex = true;
    await up(synced);
    expect(synced.executed).toEqual([]);
  });

  it('finishes the job when the schema sync added the column but not the key', async () => {
    const database = new FakeDatabase();
    database.hasColumn = true;

    await up(database);

    expect(database.executed).toEqual(['CREATE UNIQUE INDEX `UQ_esm_source_alias` ON `entity_source_mappings` (`source_id`, `entity_type`, `external_alias`)']);
  });

  it('down() refuses to throw stored aliases away, removes the key and the column once none is stored, and does nothing where they are not there', async () => {
    const database = new FakeDatabase();
    database.hasColumn = true;
    database.hasIndex = true;
    database.storedAliases = 2;

    await expect(down(database)).rejects.toThrow('Refusing to revert: 2 stored alias(es) would be lost.');
    expect(database.executed).toEqual([]);

    database.storedAliases = 0;
    await down(database);
    expect(database.hasIndex).toBe(false);
    expect(database.hasColumn).toBe(false);

    await expect(down(database)).resolves.toBeUndefined();
  });
});
