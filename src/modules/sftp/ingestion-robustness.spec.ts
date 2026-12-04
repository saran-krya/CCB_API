import { createHash } from 'crypto';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { IngestionService } from './ingestion.service';
import { ValidationService } from './validation.service';
import { SftpIngestionStatus } from './entities/sftp-ingestion-status.enum';
import { ReadingAnomalyCode, ReadingApprovalStatus, ReadingValidationStatus } from './entities/meter-reading.entity';
import { MeterReading } from './entities/meter-reading.entity';
import { SftpIngestionLog } from './entities/sftp-ingestion-log.entity';
import { DEFAULT_READING_CHECK_SETTINGS } from './reading-checks';
import { billCoverageQueryBuilder, neutralCheckContext } from '../reading-ingestion/reading-ingestion-testspec';

// What these cases pin down (all found by running the whole pipeline end to end on 2026-11-16):
//  * a cell MySQL would reject (text in the DECIMAL column, a bad date) used to abort the whole file with NO log row — the file was then
//    retried every night forever; now the row is stored as an anomaly and the rest of the file imports;
//  * any failure that still rolls the import back is recorded as a FAILED log row (and the caller moves the file to failed/);
//  * a file delivered again leaves a trace (a duplicate row) instead of being skipped silently and left in the incoming folder;
//  * the reading-level duplicate pre-check really matches (its key compared a Date with a string and never did).
const CONTENT = 'meter_id,reading_date,reading_value,unit\nSMT-1,2026-11-02,1012.5,101\n';
const CHECKSUM = createHash('sha256').update(CONTENT).digest('hex');

describe('IngestionService — robustness of the import', () => {
  let localPath: string;
  let sftp: { downloadFile: jest.Mock; parseFile: jest.Mock };
  let resolver: { resolveBatch: jest.Mock };
  let checks: Record<string, jest.Mock>;
  let managerUpdate: jest.Mock;
  let logs: { findOne: jest.Mock; create: jest.Mock; save: jest.Mock; update: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let savedLogs: Array<Record<string, unknown>>;
  let storedReadings: Array<Record<string, unknown>>;
  let existingPairs: Array<{ subMeterId: number; readingDate: string }>;
  let service: IngestionService;

  const cleanRow = { meter_id: 'SMT-1', reading_date: '2026-11-02', reading_value: '1012.5', unit: '101' };

  beforeEach(() => {
    localPath = join(mkdtempSync(join(tmpdir(), 'ingest-')), 'DTU_DTU-X_20261102.csv');
    writeFileSync(localPath, CONTENT);
    savedLogs = [];
    storedReadings = [];
    existingPairs = [];

    sftp = { downloadFile: jest.fn().mockResolvedValue({ localPath }), parseFile: jest.fn().mockResolvedValue({ rows: [cleanRow] }) };
    resolver = {
      resolveBatch: jest.fn().mockResolvedValue(new Map([['SMT-1', { subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2 }]])),
    };
    // the automatic checks: the approved default limits, and no accepted history unless a case supplies one
    checks = { loadSettings: jest.fn().mockResolvedValue(DEFAULT_READING_CHECK_SETTINGS), loadHistories: jest.fn().mockResolvedValue(new Map()), ...neutralCheckContext() };
    logs = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v) => ({ ...v })),
      save: jest.fn(async (v) => { const row = { id: 100 + savedLogs.length, ...v }; savedLogs.push(row); return row; }),
      update: jest.fn().mockResolvedValue(undefined),
    };

    // A chainable stand-in for the existing-readings query plus the manager methods the import uses inside its transaction.
    const qb: Record<string, jest.Mock> = {};
    for (const m of ['withDeleted', 'select', 'addSelect', 'where']) qb[m] = jest.fn(() => qb);
    qb.getRawMany = jest.fn(async () => existingPairs);
    const manager = {
      getRepository: jest.fn(() => ({ createQueryBuilder: jest.fn(() => qb), insert: jest.fn() })),
      createQueryBuilder: jest.fn(() => billCoverageQueryBuilder()),
      create: jest.fn((_entity: unknown, v: Record<string, unknown>) => ({ ...v })),
      save: jest.fn(async (entity: unknown, v: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (entity === SftpIngestionLog) { const row = { id: 900, ...(v as Record<string, unknown>) }; return row; }
        if (entity === MeterReading) { storedReadings.push(...(Array.isArray(v) ? v : [v])); return v; }
        return v;
      }),
      update: jest.fn(),
    };
    managerUpdate = manager.update;
    dataSource = { transaction: jest.fn(async (cb: (m: typeof manager) => unknown) => cb(manager)) };

    service = new IngestionService(sftp as never, new ValidationService(), resolver as never, dataSource as never, logs as never, checks as never);
  });

  it('stores a non-numeric cell as a NULL value + VAL-003 anomaly (pending) and still imports the rest of the file', async () => {
    sftp.parseFile.mockResolvedValue({ rows: [cleanRow, { ...cleanRow, meter_id: 'SMT-1', reading_date: '2026-11-03', reading_value: 'N/A' }] });

    const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

    expect(result).toMatchObject({ outcome: 'success', rowsInserted: 2 });
    const [clean, bad] = storedReadings;
    expect(clean).toMatchObject({ readingValue: '1012.5000', validationStatus: ReadingValidationStatus.CLEAN, approvalStatus: ReadingApprovalStatus.APPROVED, approvedBy: 'SYSTEM' });
    expect(bad).toMatchObject({ readingValue: null, validationStatus: ReadingValidationStatus.ANOMALY, anomalyCode: ReadingAnomalyCode.NON_NUMERIC_READING_VALUE, approvalStatus: ReadingApprovalStatus.PENDING, approvedBy: null });
  });

  it('dates a row with a missing or unreadable date with the date in the FILE NAME (never "today") and flags it', async () => {
    sftp.parseFile.mockResolvedValue({ rows: [{ ...cleanRow, reading_date: '' }, { ...cleanRow, meter_id: 'SMT-1', reading_date: '9/28/2026', reading_value: '5' }] });

    await service.ingestFile('DTU_DTU-X_20261102.csv');

    expect(storedReadings).toHaveLength(1); // both rows are for the same meter and (fallback) day: the second is a duplicate of the first
    expect(storedReadings[0]).toMatchObject({ readingDate: '2026-11-02', validationStatus: ReadingValidationStatus.ANOMALY, anomalyCode: ReadingAnomalyCode.MISSING_READING_DATE, approvalStatus: ReadingApprovalStatus.PENDING });
  });

  it('counts a reading that already exists for the same meter and day as a duplicate (the pre-check key now matches) and keeps the original', async () => {
    existingPairs = [{ subMeterId: 7, readingDate: '2026-11-02' }];

    const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

    expect(result).toMatchObject({ outcome: 'success', rowsInserted: 0, duplicateReadingsSkipped: 1 });
    expect(storedReadings).toHaveLength(0);
  });

  it('records a FAILED log row (with the reason) when the import still rolls back, instead of leaving no trace', async () => {
    dataSource.transaction.mockRejectedValue(new Error("Incorrect decimal value: 'x' for column 'reading_value'"));

    const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

    expect(result).toMatchObject({ outcome: 'validation_failure', success: false, fileId: 100 });
    expect(savedLogs).toHaveLength(1);
    expect(savedLogs[0]).toMatchObject({ fileStatus: SftpIngestionStatus.FAILED, fileChecksumSha256: CHECKSUM });
    expect(String(savedLogs[0].errorMessage)).toMatch(/rolled back.*Incorrect decimal value/);
  });

  it('records a FAILED log row for a file that cannot be parsed (it would never parse by being retried)', async () => {
    sftp.parseFile.mockRejectedValue(new Error('Failed to parse the CSV file'));

    const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

    expect(result).toMatchObject({ outcome: 'validation_failure', fileErrors: ['Failed to parse the CSV file'] });
    expect(savedLogs[0]).toMatchObject({ fileStatus: SftpIngestionStatus.FAILED });
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  describe('a file whose content was seen before', () => {
    it('re-delivered after it was processed AND archived: leaves a DUPLICATE row pointing at the original, imports nothing, asks for a move to duplicate/', async () => {
      logs.findOne.mockResolvedValue({ id: 41, fileStatus: SftpIngestionStatus.PROCESSED, movedToFolder: 'processed/2026/11/02' });

      const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(result).toMatchObject({ outcome: 'skipped', existingFileId: 41, moveTo: { bucket: 'duplicate', logId: 100 } });
      expect(savedLogs[0]).toMatchObject({ fileStatus: SftpIngestionStatus.DUPLICATE, existingFileId: 41, fileChecksumSha256: null });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('is the original whose archive move never happened: asks for THAT log to be moved to processed/, writes no second row', async () => {
      logs.findOne.mockResolvedValue({ id: 41, fileStatus: SftpIngestionStatus.PROCESSED, movedToFolder: null });

      const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(result).toMatchObject({ outcome: 'skipped', moveTo: { bucket: 'processed', logId: 41 } });
      expect(savedLogs).toHaveLength(0);
    });

    it('previously FAILED to import: the new delivery is the retry — the old row gives up the checksum and counts the retry', async () => {
      logs.findOne.mockResolvedValue({ id: 41, fileStatus: SftpIngestionStatus.FAILED, retryCount: 0 });

      const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(result).toMatchObject({ outcome: 'success', rowsInserted: 1 });
      expect(logs.update).toHaveBeenCalledWith(41, expect.objectContaining({ fileChecksumSha256: null, retryCount: 1, lastRetryAt: expect.any(Date) }));
    });
  });

  // The checks the row-by-row validation cannot make: it judges one row, these compare a reading with its meter's mapping and history.
  // A finding only FLAGS the reading (anomaly + pending, so it waits for a reviewer and holds readiness); nothing is dropped or changed.
  describe('automatic reading checks', () => {
    // ten days of a healthy meter, +10 a day, newest first: 2026-11-01 = 500 ... 2026-10-23 = 410
    const healthyHistory = Array.from({ length: 10 }, (_, i) => ({ date: `2026-${i === 0 ? '11-01' : `10-${String(32 - i).padStart(2, '0')}`}`, value: 500 - i * 10 }));
    const row = (date: string, value: string, meter = 'SMT-1') => ({ meter_id: meter, reading_date: date, reading_value: value, unit: '101' });

    it('holds a reading from a meter CCB does not know (VAL-007): pending, linked to no unit, and counted in the file\'s own totals', async () => {
      resolver.resolveBatch.mockResolvedValue(new Map());
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '510', 'SMT-999')] });

      const result = await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(result).toMatchObject({ outcome: 'success', rowsInserted: 1 });
      expect(storedReadings[0]).toMatchObject({
        validationStatus: ReadingValidationStatus.ANOMALY,
        anomalyCode: ReadingAnomalyCode.UNMAPPED_METER,
        anomalySeverity: 'high',
        approvalStatus: ReadingApprovalStatus.PENDING,
        approvedBy: null,
        subMeter: null,
        propertyUnit: null,
        property: null,
      });
      expect(String(storedReadings[0].anomalyMessage)).toMatch(/Meter SMT-999 is not registered in CCB/);
      expect(managerUpdate).toHaveBeenCalledWith(SftpIngestionLog, 900, expect.objectContaining({ validReadingCount: 0, anomalyCount: 1, highAnomalyCount: 1 }));
    });

    it('holds a registered meter that measured no unit on the reading date (VAL-007) but still records its meter, property and community', async () => {
      resolver.resolveBatch.mockResolvedValue(
        new Map([['SMT-1', { subMeterId: 7, unitId: 70, propertyId: 5, communityId: 2, assignments: [{ unitId: 70, effectiveFrom: '2026-11-10', effectiveTo: null }] }]]),
      );
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '510')] });

      await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(storedReadings[0]).toMatchObject({
        anomalyCode: ReadingAnomalyCode.UNMAPPED_METER,
        approvalStatus: ReadingApprovalStatus.PENDING,
        subMeter: { id: 7 },
        propertyUnit: null,
        property: { id: 5 },
        community: { id: 2 },
      });
      expect(String(storedReadings[0].anomalyMessage)).toMatch(/not mapped to a unit on 2026-11-02/);
    });

    it('attributes a late file to the unit the meter measured on THAT date, not the one it measures today', async () => {
      resolver.resolveBatch.mockResolvedValue(
        new Map([['SMT-1', { subMeterId: 7, unitId: 71, propertyId: 5, communityId: 2, assignments: [
          { unitId: 70, effectiveFrom: '2026-10-01', effectiveTo: '2026-11-05' },
          { unitId: 71, effectiveFrom: '2026-11-05', effectiveTo: null },
        ] }]]),
      );
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '1012.5')] });

      await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(storedReadings[0]).toMatchObject({ propertyUnit: { id: 70 }, validationStatus: ReadingValidationStatus.CLEAN, approvalStatus: ReadingApprovalStatus.APPROVED });
    });

    it('flags a reading lower than the previous accepted one (VAL-008)', async () => {
      checks.loadHistories.mockResolvedValue(new Map([[7, healthyHistory]]));
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '480')] });

      await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(storedReadings[0]).toMatchObject({ validationStatus: ReadingValidationStatus.ANOMALY, anomalyCode: ReadingAnomalyCode.READING_DECREASED, approvalStatus: ReadingApprovalStatus.PENDING, readingValue: '480.0000' });
    });

    it('flags an abnormal spike (VAL-010) and lets a normal day through as clean + approved', async () => {
      checks.loadHistories.mockResolvedValue(new Map([[7, healthyHistory]]));
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '700')] });
      await service.ingestFile('DTU_DTU-X_20261102.csv');
      expect(storedReadings[0]).toMatchObject({ anomalyCode: ReadingAnomalyCode.CONSUMPTION_SPIKE, approvalStatus: ReadingApprovalStatus.PENDING });

      storedReadings.length = 0;
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '510')] });
      await service.ingestFile('DTU_DTU-X_20261102.csv');
      expect(storedReadings[0]).toMatchObject({ validationStatus: ReadingValidationStatus.CLEAN, anomalyCode: null, approvalStatus: ReadingApprovalStatus.APPROVED, approvedBy: 'SYSTEM' });
    });

    it('a clean reading becomes history for the later days of the same file (so a file carrying several days is checked day by day)', async () => {
      checks.loadHistories.mockResolvedValue(new Map([[7, healthyHistory]]));
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '510'), row('2026-11-03', '520'), row('2026-11-04', '500')] });

      await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(storedReadings.map((r) => r.anomalyCode)).toEqual([null, null, ReadingAnomalyCode.READING_DECREASED]); // 500 < the 520 the file itself delivered a day earlier
    });

    it('a reading the row-level validation already rejects keeps THAT anomaly and adds nothing to the totals', async () => {
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '-5')] });

      await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(storedReadings[0]).toMatchObject({ anomalyCode: ReadingAnomalyCode.NEGATIVE_READING_VALUE, approvalStatus: ReadingApprovalStatus.PENDING });
      expect(managerUpdate).not.toHaveBeenCalled();
    });

    it('uses the limits an administrator set (a looser spike multiplier lets the same reading through)', async () => {
      checks.loadHistories.mockResolvedValue(new Map([[7, healthyHistory]]));
      checks.loadSettings.mockResolvedValue({ ...DEFAULT_READING_CHECK_SETTINGS, spikeMultiplier: 10 });
      sftp.parseFile.mockResolvedValue({ rows: [row('2026-11-02', '560')] }); // +60 = 6x: a spike at the default 3x, normal at 10x

      await service.ingestFile('DTU_DTU-X_20261102.csv');

      expect(storedReadings[0]).toMatchObject({ validationStatus: ReadingValidationStatus.CLEAN });
    });
  });
});
