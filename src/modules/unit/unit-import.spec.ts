import { NotFoundException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { UnitService } from './unit.service';
import { ImportFailureReason } from '../../common/utils/bulk-import.util';

/**
 * Phase 4 ("Client Data Management") — UnitService.importUnits(), mirroring
 * CommunityService.importCommunities()'s own spec (community-import.spec.ts), the template this file
 * copies. Builds a REAL .xlsx workbook in memory via `exceljs` (the same library the real endpoint
 * parses with) rather than mocking the parser away, so these tests exercise the actual
 * column-mapping/row-iteration logic, not a stand-in for it. `create()` itself is exercised for real
 * too (against fake in-memory `units`/`propertiesRepo` repos + a fake transactional `manager`), since
 * the whole point of this importer's design is reusing `create()`'s own validation/business-code/audit
 * logic rather than re-deriving it — a test that mocked `create()` away would not prove that reuse
 * actually happens.
 */
describe('UnitService.importUnits', () => {
  let service: UnitService;
  let units: { findOne: jest.Mock };
  let propertiesRepo: { find: jest.Mock };
  let propertyService: { findOneEntity: jest.Mock };
  let audit: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let unitRows: Array<Record<string, any>>;
  let propertyRows: Array<{ id: number; name: string; propertyCode: string }>;
  let nextId: number;

  const HEADERS = [
    'Property', 'Unit Number', 'Floor Number', 'Unit Type', 'Unit Size', 'Status',
    'Bedrooms', 'Bathrooms', 'Balcony', 'Parking Spaces', 'Monthly Rent', 'Handover Date', 'Owner Id',
    'Tenant Id', 'Amenities', 'Description',
  ];

  /** Builds one data row as a HEADERS-ordered array from a partial map keyed by header text, so adding
   *  or reordering columns above never silently miscounts a hand-written positional array. */
  function row(overrides: Partial<Record<(typeof HEADERS)[number], string | null>>): (string | null)[] {
    return HEADERS.map((h) => (h in overrides ? (overrides[h] ?? null) : null));
  }

  async function buildWorkbookBuffer(dataRows: (string | null)[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Units');
    sheet.addRow(HEADERS);
    for (const r of dataRows) sheet.addRow(r);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  beforeEach(() => {
    unitRows = [];
    nextId = 1;
    propertyRows = [{ id: 10, name: 'Azizi Riviera Tower A', propertyCode: 'ART-A' }];

    units = {
      findOne: jest.fn(async ({ where }: any) => {
        return (
          unitRows.find((u) => u.unitNumber === where.unitNumber && u.property?.id === where.property?.id) ?? null
        );
      }),
    };
    // Fakes the `propertiesRepo.find({ where: { propertyCode } | { name }, take })` calls the shared parent resolver
    // issues, against an in-memory list.
    propertiesRepo = {
      find: jest.fn(async ({ where, take }: any) =>
        propertyRows
          .filter((p) => (where.propertyCode !== undefined && p.propertyCode === where.propertyCode) || (where.name !== undefined && p.name === where.name))
          .slice(0, take),
      ),
    };
    propertyService = {
      findOneEntity: jest.fn(async (id: number) => {
        const found = propertyRows.find((p) => p.id === id);
        if (!found) throw new NotFoundException('Property not found');
        return found;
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
                unitRows.push(item);
              }
            }
            return payload;
          },
        };
        return cb(manager);
      }),
    };
    service = new UnitService(
      units as never,
      propertiesRepo as never,
      propertyService as never,
      {} as never,
      audit as never,
      dataSource as never,
    );
  });

  it('creates a unit from a valid row, going through the real create() (property resolution, audit)', async () => {
    const buffer = await buildWorkbookBuffer([
      row({
        Property: 'Azizi Riviera Tower A',
        'Unit Number': '1204',
        'Floor Number': '12',
        'Unit Type': 'apartment',
        'Unit Size': '1350.5',
        Status: 'active',
        Bedrooms: '2',
        Bathrooms: '2',
        Balcony: 'true',
        'Parking Spaces': '1',
        'Monthly Rent': '7500',
        'Handover Date': '2024-01-01',
        'Owner Id': 'OWN-001',
        'Tenant Id': 'TNT-001',
        Amenities: 'gym, pool',
        Description: 'Corner unit with sea view.',
      }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined, 42);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
    expect(summary.importedIds).toHaveLength(1);
    expect(unitRows[0]).toMatchObject({
      unitNumber: '1204',
      floorNumber: 12,
      unitType: 'apartment',
      balcony: true,
      amenities: ['gym', 'pool'],
    });
    // a unit has only its own code (unitCode), and the import has no column for it: none is made up
    expect(unitRows[0]).not.toHaveProperty('businessCode');
    expect(unitRows[0].unitCode ?? null).toBeNull();
    expect(unitRows[0].property.id).toBe(10);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 42 }), undefined, undefined);
  });

  it('resolves the Property column by CODE as well as by name', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'ART-A', 'Unit Number': '1205', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(1);
    expect(unitRows[0].property.id).toBe(10);
  });

  it('throws before processing any row when a required column is missing', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Units');
    sheet.addRow(['Property', 'Unit Number']); // missing the required 'Floor Number'/'Unit Type' columns entirely
    sheet.addRow(['Azizi Riviera Tower A', '1204']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(service.importUnits(buffer, 'units.xlsx', undefined)).rejects.toThrow(/Missing required column/);
    expect(unitRows).toHaveLength(0);
  });

  it('reports a row missing a required FIELD VALUE as a failed row, not a thrown exception, and keeps processing', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': null, 'Floor Number': '12', 'Unit Type': 'apartment' }), // unit number missing
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1205', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.totalRows).toBe(2);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].rowNumber).toBe(2); // row 1 is the header
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(unitRows.map((r) => r.unitNumber)).toEqual(['1205']);
  });

  it('reports a duplicate unit number (within the same property) as DUPLICATE, never silently creating a second row', async () => {
    unitRows.push({ id: 99, unitNumber: '1204', property: { id: 10 } });
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.DUPLICATE);
  });

  it('one bad row never blocks the others in the same file', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': null, 'Floor Number': '12', 'Unit Type': 'apartment' }), // unit number missing
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1206', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.totalRows).toBe(3);
    expect(summary.successfulRows).toBe(2);
    expect(summary.failedRows).toBe(1);
    expect(unitRows.map((r) => r.unitNumber).sort()).toEqual(['1204', '1206']);
  });

  it('skips entirely blank rows without counting them or failing', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
      row({}),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
  });

  it('fails a row with reasonType NOT_FOUND when the named Property does not exist', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Nonexistent Tower', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.NOT_FOUND);
    expect(unitRows).toHaveLength(0);
  });

  it('fails a row with reasonType OTHER when a numeric field is given non-numeric text', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1204', 'Floor Number': 'not-a-number', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(unitRows).toHaveLength(0);
  });

  it('round-trips a 2-value comma-separated Amenities cell into a real 2-element array on the created row', async () => {
    const buffer = await buildWorkbookBuffer([
      row({
        Property: 'Azizi Riviera Tower A',
        'Unit Number': '1204',
        'Floor Number': '12',
        'Unit Type': 'apartment',
        Amenities: 'gym, pool',
      }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(1);
    expect(unitRows[0].amenities).toEqual(['gym', 'pool']);
  });

  it('refuses a Property NAME shared by several properties instead of attaching the unit to a guessed one', async () => {
    // Property names repeat across Communities ("Tower A"); only the code is unique.
    propertyRows.push({ id: 11, name: 'Azizi Riviera Tower A', propertyCode: 'ART-A2' });
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'Azizi Riviera Tower A', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reason).toMatch(/matches more than one record — use its code/);
    expect(unitRows).toHaveLength(0);
    expect(propertyService.findOneEntity).not.toHaveBeenCalled();
  });

  it('lets the Property CODE pick one property out of several that share a name', async () => {
    propertyRows.push({ id: 11, name: 'Azizi Riviera Tower A', propertyCode: 'ART-A2' });
    const buffer = await buildWorkbookBuffer([
      row({ Property: 'ART-A2', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.successfulRows).toBe(1);
    expect(unitRows[0].property.id).toBe(11);
  });

  it('reports a blank Property cell as MISSING_REQUIRED', async () => {
    const buffer = await buildWorkbookBuffer([
      row({ Property: null, 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }),
    ]);

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.failedRecords[0]).toMatchObject({ reasonType: ImportFailureReason.MISSING_REQUIRED, reason: 'Property is required' });
    expect(unitRows).toHaveLength(0);
  });

  it('accepts a real Excel DATE cell in Handover Date (not only a typed ISO string)', async () => {
    // An uploader types a date into Excel; it is stored as a date-formatted cell, which exceljs reads back as
    // a JS Date — String(Date) would have failed @IsDateString for every such row.
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Units');
    sheet.addRow(HEADERS);
    sheet.addRow(row({ Property: 'ART-A', 'Unit Number': '1204', 'Floor Number': '12', 'Unit Type': 'apartment' }));
    const handover = sheet.getCell(2, HEADERS.indexOf('Handover Date') + 1);
    handover.value = new Date(Date.UTC(2024, 0, 15));
    handover.numFmt = 'yyyy-mm-dd';
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const summary = await service.importUnits(buffer, 'units.xlsx', undefined);

    expect(summary.failedRecords).toEqual([]);
    expect(summary.successfulRows).toBe(1);
    expect(unitRows[0].handoverDate).toBe('2024-01-15');
  });
});
