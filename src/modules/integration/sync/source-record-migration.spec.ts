import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getMetadataArgsStorage } from 'typeorm';
import { EntitySourceMapping } from '../entities/entity-source-mapping.entity';

/**
 * The migration of the record as the source sent it (`entity_source_mappings.source_record`) against a stand-in for the database that answers the schema questions it asks and records what it is given. No database
 * is touched. What it pins down: the column it creates is the one the entity declares (a database built from the migration and one built by the development schema sync agree), it only ADDS, it can be run again or
 * after the schema sync without doing anything, and `down()` refuses to throw stored source records away. Staged in src/migrations-pending until promoted; this finds it in either.
 */

const NAME = '1800070000000-SourceRecordOnEntitySourceMappings';
const location = [join(__dirname, '../../../migrations', NAME), join(__dirname, '../../../migrations-pending', NAME)].find((candidate) => existsSync(`${candidate}.ts`));
if (!location) throw new Error(`The migration ${NAME} is in neither src/migrations nor src/migrations-pending.`);
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { SourceRecordOnEntitySourceMappings1800070000000: Migration } = require(location) as { SourceRecordOnEntitySourceMappings1800070000000: new () => { up(runner: never): Promise<void>; down(runner: never): Promise<void> } };

class FakeDatabase {
  hasColumn = false;
  storedRecords = 0;
  readonly executed: string[] = [];
  readonly query = jest.fn(async (sql: string): Promise<unknown> => {
    const text = sql.replace(/\s+/g, ' ').trim();
    if (text.includes('information_schema.COLUMNS')) return [{ cnt: this.hasColumn ? 1 : 0 }];
    if (text.startsWith('SELECT COUNT(*) AS cnt FROM `entity_source_mappings` WHERE `source_record` IS NOT NULL')) return [{ cnt: this.storedRecords }];
    this.executed.push(text);
    if (/^ALTER TABLE `entity_source_mappings` ADD COLUMN `source_record`/.test(text)) this.hasColumn = true;
    if (/^ALTER TABLE `entity_source_mappings` DROP COLUMN `source_record`/.test(text)) this.hasColumn = false;
    return undefined;
  });
}

const up = (database: FakeDatabase) => new Migration().up(database as never);
const down = (database: FakeDatabase) => new Migration().down(database as never);

describe('the source record migration', () => {
  it('adds one nullable json column and does nothing else — it only ADDS', async () => {
    const database = new FakeDatabase();

    await up(database);

    expect(database.executed).toEqual(['ALTER TABLE `entity_source_mappings` ADD COLUMN `source_record` json NULL']);
    for (const statement of database.executed) expect(statement).not.toMatch(/\b(DROP|DELETE|TRUNCATE|INSERT|UPDATE|RENAME|MODIFY)\b/i);
  });

  it('is the column the entity declares — json and nullable — so a database built from the migration and one built by the schema sync agree', () => {
    const column = getMetadataArgsStorage().columns.find((candidate) => candidate.target === EntitySourceMapping && candidate.propertyName === 'sourceRecord');
    expect(column?.options).toMatchObject({ name: 'source_record', type: 'json', nullable: true });
  });

  it('can be run again, and does nothing on a development database whose schema sync already added the column', async () => {
    const database = new FakeDatabase();
    await up(database);
    await up(database);
    expect(database.executed).toHaveLength(1);

    const synced = new FakeDatabase();
    synced.hasColumn = true;
    await up(synced);
    expect(synced.executed).toEqual([]);
  });

  it('down() refuses to throw stored source records away, removes the column once none is stored, and does nothing where it is not there', async () => {
    const database = new FakeDatabase();
    database.hasColumn = true;
    database.storedRecords = 3;

    await expect(down(database)).rejects.toThrow('Refusing to revert: 3 stored source record(s) would be lost.');
    expect(database.executed).toEqual([]);

    database.storedRecords = 0;
    await down(database);
    expect(database.hasColumn).toBe(false);

    await expect(down(database)).resolves.toBeUndefined();
  });
});
