import * as ExcelJS from 'exceljs';
import { NotFoundException } from '@nestjs/common';
import { PhaseService } from './phase.service';
import { ImportFailureReason } from '../../common/utils/bulk-import.util';

/**
 * Phase 4 ("Client Data Management") — PhaseService.importPhases(), mirroring
 * CommunityService.importCommunities()'s own test file (community-import.spec.ts) exactly in shape: a
 * REAL .xlsx workbook built in memory via `exceljs` (not a mocked-away parser), and `create()` exercised
 * for real too (against fake in-memory `phases`/`developments` repos + a fake transactional `manager`),
 * since the whole point of this importer's design is reusing `create()`'s own
 * validation/business-code/audit logic rather than re-deriving it. The one addition over Community's
 * template: a "Development" column resolved by name-or-code against a fake Development repository, plus
 * its own NOT_FOUND case when that lookup comes up empty.
 */
describe('PhaseService.importPhases', () => {
  let service: PhaseService;
  let phasesRepo: { findOne: jest.Mock };
  let developmentsRepo: { findOne: jest.Mock };
  let developmentsService: { findOneEntity: jest.Mock };
  let audit: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let rows: Array<Record<string, any>>;
  let developmentsList: Array<{ id: number; name: string; code: string }>;
  let nextId: number;

  const HEADERS = ['Development', 'Name', 'Code', 'Status', 'Description'];

  async function buildWorkbookBuffer(dataRows: (string | null)[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Phases');
    sheet.addRow(HEADERS);
    for (const row of dataRows) sheet.addRow(row);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  beforeEach(() => {
    rows = [];
    nextId = 1;
    developmentsList = [{ id: 7, name: 'North Development', code: 'DEV-N' }];

    phasesRepo = {
      findOne: jest.fn(async ({ where }: any) => rows.find((r) => r.code === where.code) ?? null),
    };
    developmentsRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        const conditions = Array.isArray(where) ? where : [where];
        return (
          developmentsList.find((d) =>
            conditions.some(
              (cond: any) => (cond.name !== undefined && cond.name === d.name) || (cond.code !== undefined && cond.code === d.code),
            ),
          ) ?? null
        );
      }),
    };
    developmentsService = {
      findOneEntity: jest.fn(async (id: number) => {
        const d = developmentsList.find((x) => x.id === id);
        if (!d) throw new NotFoundException('Development not found');
        return d;
      }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    dataSource = {
      transaction: jest.fn(async (cb: any) => {
        const manager = {
          create: (_entity: any, payload: any) => payload,
          save: async (_entity: any, payload: any) => {
            const arr = Array.isArray(payload) ? payload : [payload];
            for (const item of arr) {
              if (item.id === undefined) {
                item.id = nextId++;
                rows.push(item);
              }
            }
            return payload;
          },
        };
        return cb(manager);
      }),
    };
    service = new PhaseService(
      phasesRepo as never,
      {} as never,
      developmentsService as never,
      audit as never,
      dataSource as never,
      developmentsRepo as never,
    );
  });

  it('creates a phase from a valid row, going through the real create() (business code, audit)', async () => {
    const buffer = await buildWorkbookBuffer([['North Development', 'Phase 1', 'P1', 'active', null]]);

    const summary = await service.importPhases(buffer, 'phases.xlsx', undefined, 42);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
    expect(summary.importedIds).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Phase 1', code: 'P1', businessCode: expect.stringMatching(/^PHS-/) });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 42 }), undefined, undefined);
  });

  it('throws before processing any row when a required column is missing', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Phases');
    sheet.addRow(['Development', 'Name']); // missing the required 'Code' column entirely
    sheet.addRow(['North Development', 'Phase 1']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(service.importPhases(buffer, 'phases.xlsx', undefined)).rejects.toThrow(/Missing required column/);
    expect(rows).toHaveLength(0);
  });

  it('reports a row missing a required FIELD VALUE as a failed row, not a thrown exception, and keeps processing', async () => {
    const buffer = await buildWorkbookBuffer([
      ['North Development', null, 'P1', null, null], // name missing
      ['North Development', 'Phase Pearl', 'PP', null, null],
    ]);

    const summary = await service.importPhases(buffer, 'phases.xlsx', undefined);

    expect(summary.totalRows).toBe(2);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].rowNumber).toBe(2); // row 1 is the header
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(rows.map((r) => r.code)).toEqual(['PP']);
  });

  it('reports a duplicate code (against an already-existing phase) as DUPLICATE, never silently creating a second row', async () => {
    rows.push({ id: 99, code: 'P1', name: 'Existing Phase 1' });
    const buffer = await buildWorkbookBuffer([['North Development', 'New Name', 'P1', null, null]]);

    const summary = await service.importPhases(buffer, 'phases.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.DUPLICATE);
  });

  it('one bad row never blocks the others in the same file', async () => {
    const buffer = await buildWorkbookBuffer([
      ['North Development', 'Phase 1', 'P1', null, null],
      ['North Development', null, 'BAD', null, null], // name missing
      ['North Development', 'Phase Pearl', 'PP', null, null],
    ]);

    const summary = await service.importPhases(buffer, 'phases.xlsx', undefined);

    expect(summary.totalRows).toBe(3);
    expect(summary.successfulRows).toBe(2);
    expect(summary.failedRows).toBe(1);
    expect(rows.map((r) => r.code).sort()).toEqual(['P1', 'PP']);
  });

  it('skips entirely blank rows without counting them or failing', async () => {
    const buffer = await buildWorkbookBuffer([
      ['North Development', 'Phase 1', 'P1', null, null],
      [null, null, null, null, null],
    ]);

    const summary = await service.importPhases(buffer, 'phases.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
  });

  it('fails a row referencing a Development that does not exist, with reasonType NOT_FOUND', async () => {
    const buffer = await buildWorkbookBuffer([['Nonexistent Development', 'Phase X', 'PX', null, null]]);

    const summary = await service.importPhases(buffer, 'phases.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.NOT_FOUND);
    expect(rows).toHaveLength(0);
  });
});
