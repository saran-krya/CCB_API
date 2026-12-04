import { getMetadataArgsStorage } from 'typeorm';
import { AddReadingReviewTrail1798810000000 as Migration } from '../../migrations/1798810000000-AddReadingReviewTrail';
import { MeterReading, ReadingAnomalyCode, ReadingApprovalStatus, UNRESOLVED_READING_STATUSES } from './entities/meter-reading.entity';

/**
 * The reading review trail is additive: four new nullable columns, `rejected` appended to the approval statuses, five anomaly codes appended to the
 * anomaly codes. These specs keep the entity and the migration saying the same thing (TypeORM's dev-machine schema sync compares them at every start),
 * and pin what the migration does to a database — nothing destructive, nothing twice.
 * (Specs must not live in `src/migrations`: TypeORM loads every file there as a migration.)
 */
describe('meter_readings review trail', () => {
  const storage = getMetadataArgsStorage();

  describe('the entity', () => {
    it.each([
      ['originalReadingValue', 'original_reading_value', 'decimal'],
      ['reviewNote', 'review_note', 'varchar'],
      ['reviewedAt', 'reviewed_at', 'datetime'],
    ])('maps %s to the nullable %s column', (property, name, type) => {
      const column = storage.columns.find((c) => c.target === MeterReading && c.propertyName === property);
      expect(column?.options).toMatchObject({ name, type, nullable: true });
    });

    it('keeps decimal(14,4) for the original value, like the value itself', () => {
      const original = storage.columns.find((c) => c.target === MeterReading && c.propertyName === 'originalReadingValue');
      const value = storage.columns.find((c) => c.target === MeterReading && c.propertyName === 'readingValue');
      expect(original?.options).toMatchObject({ precision: 14, scale: 4 });
      expect(value?.options).toMatchObject({ precision: 14, scale: 4 });
    });

    it('references the reviewer as a user (FK_mr_reviewed_by) and names the constraint as the migration does', () => {
      const join = storage.joinColumns.find((j) => j.target === MeterReading && j.propertyName === 'reviewedByUser');
      expect(join?.name).toBe('reviewed_by_id');
      expect(join?.foreignKeyConstraintName).toBe('FK_mr_reviewed_by');
    });

    it('appends — never reorders — the enum members the table already holds', () => {
      expect(Object.values(ReadingApprovalStatus)).toEqual(['pending', 'approved', 'rejected']);
      expect(Object.values(ReadingAnomalyCode)).toEqual([
        'VAL-001', 'VAL-002', 'VAL-003', 'VAL-004', 'VAL-005', 'VAL-006', 'VAL-007', 'VAL-008', 'VAL-009', 'VAL-010', 'VAL-011',
        // appended by the risk-based approval work: replaced device, billed period, excessive consumption, unit mismatch, out-of-scope meter
        'VAL-012', 'VAL-013', 'VAL-014', 'VAL-015', 'VAL-016',
      ]);
    });

    it('a rejected reading is still UNRESOLVED for readiness (resolved = approved)', () => {
      expect(UNRESOLVED_READING_STATUSES).toEqual([ReadingApprovalStatus.PENDING, ReadingApprovalStatus.REJECTED]);
      expect(UNRESOLVED_READING_STATUSES).not.toContain(ReadingApprovalStatus.APPROVED);
    });
  });

  describe('the migration', () => {
    interface State {
      tables: string[];
      columns: string[];
      fk: boolean;
      approvalType: string;
      anomalyType: string;
      inUse?: number;
      fkConstraint?: boolean;
    }
    const OLD_APPROVAL = "enum('pending','approved')";
    const OLD_ANOMALY = "enum('VAL-001','VAL-002','VAL-003','VAL-004','VAL-005','VAL-006')";

    function fakeRunner(state: State) {
      const writes: string[] = [];
      const runner = {
        query: async (sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> => {
          const text = sql.replace(/\s+/g, ' ').trim();
          if (text.includes('FROM information_schema.TABLES')) return [{ cnt: Number(state.tables.includes(String(params[0]))) }];
          if (text.includes('FROM information_schema.TABLE_CONSTRAINTS')) return [{ cnt: Number(state.fkConstraint ?? false) }];
          if (text.includes('FROM information_schema.KEY_COLUMN_USAGE')) return [{ cnt: Number(state.fk) }];
          if (text.includes('SELECT COLUMN_TYPE AS type')) return [{ type: params[1] === 'approval_status' ? state.approvalType : state.anomalyType }];
          if (text.includes('FROM information_schema.COLUMNS')) return [{ cnt: Number(state.columns.includes(String(params[1]))) }];
          if (text.startsWith('SELECT COUNT(*) AS cnt FROM `meter_readings`')) return [{ cnt: state.inUse ?? 0 }];
          writes.push(text);
          return [];
        },
      };
      return { runner: runner as never, writes };
    }
    const migration = new Migration();

    it('on a real database: adds the four columns, the FK, and widens both enums by APPENDING', async () => {
      const { runner, writes } = fakeRunner({ tables: ['meter_readings', 'users'], columns: [], fk: false, approvalType: OLD_APPROVAL, anomalyType: OLD_ANOMALY });
      await migration.up(runner);

      expect(writes).toHaveLength(7);
      expect(writes.slice(0, 4).map((w) => /ADD COLUMN `(\w+)` (.+)$/.exec(w)?.slice(1))).toEqual([
        ['original_reading_value', 'decimal(14,4) NULL'],
        ['review_note', 'varchar(500) NULL'],
        ['reviewed_by_id', 'int NULL'],
        ['reviewed_at', 'datetime NULL'],
      ]);
      expect(writes[4]).toContain('ADD CONSTRAINT `FK_mr_reviewed_by` FOREIGN KEY (`reviewed_by_id`) REFERENCES `users`(`id`)');
      expect(writes[5]).toContain("MODIFY COLUMN `approval_status` enum('pending','approved','rejected') NOT NULL DEFAULT 'pending'");
      expect(writes[6]).toContain("MODIFY COLUMN `anomaly_code` enum('VAL-001','VAL-002','VAL-003','VAL-004','VAL-005','VAL-006','VAL-007','VAL-008','VAL-009','VAL-010','VAL-011') NULL");
    });

    it('is additive only: it never drops, deletes, updates or truncates anything', async () => {
      const { runner, writes } = fakeRunner({ tables: ['meter_readings', 'users'], columns: [], fk: false, approvalType: OLD_APPROVAL, anomalyType: OLD_ANOMALY });
      await migration.up(runner);
      // (the foreign key's own "ON DELETE / ON UPDATE NO ACTION" clauses are referential rules, not data changes)
      for (const w of writes) expect(w.replace(/ON (DELETE|UPDATE) NO ACTION/g, '')).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i);
    });

    it('does nothing when everything is already there (a re-run, or schema sync got there first)', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['meter_readings', 'users'],
        columns: ['original_reading_value', 'review_note', 'reviewed_by_id', 'reviewed_at'],
        fk: true,
        approvalType: "enum('pending','approved','rejected')",
        anomalyType: "enum('VAL-001','VAL-002','VAL-003','VAL-004','VAL-005','VAL-006','VAL-007','VAL-008','VAL-009','VAL-010','VAL-011')",
      });
      await migration.up(runner);
      expect(writes).toEqual([]);
    });

    it('does nothing on a brand-new database that has no meter_readings yet', async () => {
      const { runner, writes } = fakeRunner({ tables: [], columns: [], fk: false, approvalType: '', anomalyType: '' });
      await migration.up(runner);
      expect(writes).toEqual([]);
    });

    it('down refuses while a reading is rejected, carries a new code or holds review data', async () => {
      const { runner, writes } = fakeRunner({ tables: ['meter_readings'], columns: [], fk: false, approvalType: '', anomalyType: '', inUse: 4 });
      await expect(migration.down(runner)).rejects.toThrow(/Refusing to undo the reading review trail: 4 reading\(s\)/);
      expect(writes).toEqual([]);
    });

    it('down restores the narrower enums and drops its columns once nothing uses them', async () => {
      const { runner, writes } = fakeRunner({
        tables: ['meter_readings'],
        columns: ['original_reading_value', 'review_note', 'reviewed_by_id', 'reviewed_at'],
        fk: true,
        fkConstraint: true,
        approvalType: '',
        anomalyType: '',
        inUse: 0,
      });
      await migration.down(runner);
      expect(writes[0]).toContain("MODIFY COLUMN `anomaly_code` enum('VAL-001','VAL-002','VAL-003','VAL-004','VAL-005','VAL-006') NULL");
      expect(writes[1]).toContain("MODIFY COLUMN `approval_status` enum('pending','approved') NOT NULL DEFAULT 'pending'");
      expect(writes[2]).toContain('DROP FOREIGN KEY `FK_mr_reviewed_by`');
      expect(writes.slice(3).map((w) => /DROP COLUMN `(\w+)`/.exec(w)?.[1])).toEqual(['reviewed_at', 'reviewed_by_id', 'review_note', 'original_reading_value']);
    });
  });
});
