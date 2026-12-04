import * as path from 'path';
import * as ExcelJS from 'exceljs';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuditLog } from '../../audit/entities/audit-log.entity';
import { AUDIT_MODULE } from '../../audit/audit.constants';
import { RequestContextService } from '../../common/context/request-context';
import { EntitySourceMapping } from '../integration/entities/entity-source-mapping.entity';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MeterAssignmentService } from '../meter/meter-assignment.service';
import { MeterPlacementService } from '../meter/meter-placement.service';
import { MeterDuplicateService } from '../meter/meter-duplicate.service';
import { MeterMasterDataService } from '../meter/meter-master-data.service';
import { SubMeterSyncHandler } from '../meter/meter-sync.handlers';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MeterMappingImport } from './entities/meter-mapping-import.entity';
import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { MeterAssetMappingApplyService } from './meter-asset-mapping-apply.service';
import { MeterAssetMappingImportService } from './meter-asset-mapping-import.service';
import { MeterAssetMappingQueryService } from './meter-asset-mapping-query.service';
import { MeterAssetMappingReviewService } from './meter-asset-mapping-review.service';
import { MeterAssetResolverService } from './meter-asset-resolver.service';
import { FINDING_CODE, MAPPING_AUDIT_ACTION, MAPPING_METHOD, MAPPING_OUTCOME, MAPPING_STATUS } from './meter-asset-mapping.constants';
import { MeterAssetMapping1800050000000 } from '../../migrations-pending/1800050000000-MeterAssetMapping';

/**
 * DATABASE-BACKED integration spec of the meter asset mapping: the real services, the real MeterAssignmentService, real MySQL transactions and real constraints, against a THROWAWAY clone of the schema.
 * It is skipped unless ASSETMAP_E2E_DATABASE names a database called `ccb_e2e_*` (and never runs against ASSETMAP_REAL_DATABASE) — run it through the driver that clones the schema, runs this and drops the clone
 * (docs/METER_ASSET_MAPPING.md, "Verification"). No other suite in the repository needs a database.
 *
 * NOT UPDATED for the entity-specific codes (2026-12-04, NOT run since): the fixture still names each record only by an external id / alias in entity_source_mappings, but a register code now resolves through the
 * record's own code column (properties.property_code, units.unit_code, master_meters.master_meter_code, sub_meters.sub_meter_code). Set those columns in the fixture, and replace the alias / by-id ambiguity
 * cases (a code is unique in its table), before running it on a throwaway database. The pure resolver cases are in meter-asset-resolver.service.spec.ts.
 */
const DATABASE = process.env.ASSETMAP_E2E_DATABASE;
const runnable = !!DATABASE && /^ccb_e2e_[a-z0-9_]+$/.test(DATABASE) && DATABASE !== process.env.ASSETMAP_REAL_DATABASE;
const suite = runnable ? describe : describe.skip;

const FIELD_MAPPING = { masterMeterReference: 'MasterNo', propertyReference: 'PropertyCode', subMeterReference: 'SubMeterNo', unitReference: 'UnitCode', mappingReference: 'MapId' };
const HEADER = ['MasterNo', 'PropertyCode', 'SubMeterNo', 'UnitCode', 'MapId'];
const csv = (rows: string[][], header: string[] = HEADER): Buffer => Buffer.from([header, ...rows].map((r) => r.join(',')).join('\n'));

suite('meter asset mapping — real database', () => {
  jest.setTimeout(600_000);
  let ds: DataSource;
  let audit: AuditService;
  let assignments: MeterAssignmentService;
  let importer: MeterAssetMappingImportService;
  let review: MeterAssetMappingReviewService;
  let queries: MeterAssetMappingQueryService;
  let handler: SubMeterSyncHandler;
  let resolver: MeterAssetResolverService;
  let apply: MeterAssetMappingApplyService;

  // fixture ids
  const f = {
    A: 0, B: 0, C: 0,
    importer: 0, approver: 0,
    P1: 0, P2: 0,
    MM1: 0, MM2: 0,
    units1: [] as number[], units2: [] as number[],
    sm1: [] as number[], sm2: [] as number[],
  };

  const repo = <T extends object>(entity: new () => T): Repository<T> => ds.getRepository(entity);
  const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => ds.query(sql, params);
  const insert = async (table: string, row: Record<string, unknown>): Promise<number> => {
    const keys = Object.keys(row);
    const res = await ds.query(`INSERT INTO \`${table}\` (${keys.map((k) => `\`${k}\``).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k]));
    return Number(res.insertId);
  };
  const mapIdentity = (source: number, entityType: string, entityId: number, externalId: string, alias: string | null = null) =>
    insert('entity_source_mappings', { source_id: source, entity_type: entityType, entity_id: entityId, external_id: externalId, external_alias: alias });

  const run = (rows: string[][], over: Partial<Parameters<MeterAssetMappingImportService['run']>[0]> = {}) =>
    importer.run({ meterSourceId: f.B, masterDataSourceId: f.A, channel: 'file', content: csv(rows), fileName: 'mapping.csv', fieldMapping: FIELD_MAPPING, dryRun: false, userId: f.importer, ...over });
  const records = () => q<Record<string, any>>('SELECT * FROM meter_mapping_records ORDER BY id');
  const openAssignments = () => q<Record<string, any>>('SELECT * FROM meter_assignments WHERE effective_to IS NULL ORDER BY id');
  const allAssignments = () => q<Record<string, any>>('SELECT * FROM meter_assignments ORDER BY id');
  const unitOf = async (subMeterId: number) => (await q<{ unit_id: number | null }>('SELECT unit_id FROM sub_meters WHERE id = ?', [subMeterId]))[0].unit_id;
  /** A new unit of a property, optionally with the identity a synchronization of Company A would have kept for it. */
  const newUnit = async (property: number, number: string, identity?: { externalId: string; alias?: string }) => {
    const id = await insert('units', { property_id: property, unit_number: number, floor_number: 1, unit_type: 'apartment' });
    if (identity) await mapIdentity(f.A, 'units', id, identity.externalId, identity.alias ?? null);
    return id;
  };

  beforeAll(async () => {
    ds = new DataSource({
      type: 'mysql',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT || 3306),
      username: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
      database: DATABASE,
      entities: [path.join(__dirname, '..', '..', '**', '*.entity.{ts,js}')],
      synchronize: false,
      logging: false,
    });
    await ds.initialize();

    // The schema under test is the one THE MIGRATION builds: the clone's two tables (copied from the developer database, where the entities built them) are dropped and migrated.
    const runner = ds.createQueryRunner();
    try {
      await runner.query('SET FOREIGN_KEY_CHECKS = 0');
      await runner.query('DROP TABLE IF EXISTS `meter_mapping_records`');
      await runner.query('DROP TABLE IF EXISTS `meter_mapping_imports`');
      await runner.query('SET FOREIGN_KEY_CHECKS = 1');
      await new MeterAssetMapping1800050000000().up(runner);
    } finally {
      await runner.release();
    }

    audit = new AuditService(repo(AuditLog), new RequestContextService());
    assignments = new MeterAssignmentService(repo(MeterAssignment), repo(SubMeter), ds, audit);
    resolver = new MeterAssetResolverService(repo(EntitySourceMapping), repo(MasterMeter), repo(SubMeter), repo(Unit), repo(Property), repo(MeterAssignment));
    apply = new MeterAssetMappingApplyService(ds, assignments, new MeterPlacementService(audit), audit);
    importer = new MeterAssetMappingImportService(repo(MeterMappingRecord), repo(MeterMappingImport), repo(IntegrationSource), ds, resolver, apply, audit);
    review = new MeterAssetMappingReviewService(repo(MeterMappingRecord), repo(MeterMappingImport), ds, resolver, apply, audit);
    queries = new MeterAssetMappingQueryService(
      repo(MeterMappingRecord),
      repo(MeterMappingImport),
      repo(IntegrationSource),
      repo(User),
      repo(Property),
      repo(Unit),
      repo(MasterMeter),
      repo(SubMeter),
      audit,
    );
    handler = new SubMeterSyncHandler(repo(SubMeter), repo(MasterMeter), ds, audit, new MeterMasterDataService({ findByCategory: async () => [] } as never), new MeterDuplicateService(repo(MasterMeter), repo(SubMeter), ds));

    // ── the fixture: two providers (+ a third for collisions), two properties with a master meter each, units, sub meters and the identity mappings a synchronization would have kept ──
    f.importer = await insert('users', { email: 'importer@e2e.test', first_name: 'Ivy', last_name: 'Importer' });
    f.approver = await insert('users', { email: 'approver@e2e.test', first_name: 'Ali', last_name: 'Approver' });
    f.A = await insert('integration_sources', { code: 'E2E-A', name: 'Company A (master data)', source_type: 'pms', enabled: 1, supported_entities: JSON.stringify(['communities', 'properties', 'units']) });
    f.B = await insert('integration_sources', { code: 'E2E-B', name: 'Company B (meters)', source_type: 'other_external', enabled: 1, supported_entities: JSON.stringify(['master_meters', 'sub_meters']) });
    f.C = await insert('integration_sources', { code: 'E2E-C', name: 'Company C (other master data)', source_type: 'pms', enabled: 1, supported_entities: JSON.stringify(['properties', 'units']) });
    const community = await insert('communities', { code: 'E2E-COM', name: 'E2E Community' });
    f.P1 = await insert('properties', { community_id: community, property_code: 'E2E-P1', property_name: 'Riviera Tower' });
    f.P2 = await insert('properties', { community_id: community, property_code: 'E2E-P2', property_name: 'Azure Plaza' });
    await mapIdentity(f.A, 'properties', f.P1, 'RIV-T01', '23');
    await mapIdentity(f.A, 'properties', f.P2, 'AZP-T01', '24');
    for (let n = 1; n <= 10; n++) {
      const id = await insert('units', { property_id: f.P1, unit_number: String(100 + n), floor_number: 1, unit_type: 'apartment' });
      f.units1.push(id);
      await mapIdentity(f.A, 'units', id, `RIV-${100 + n}`);
    }
    for (let n = 1; n <= 5; n++) {
      const id = await insert('units', { property_id: f.P2, unit_number: String(200 + n), floor_number: 2, unit_type: 'apartment' });
      f.units2.push(id);
      await mapIdentity(f.A, 'units', id, `AZP-${200 + n}`);
    }
    f.MM1 = await insert('master_meters', { property_id: f.P1, serial_number: 'MM-SN-1' });
    f.MM2 = await insert('master_meters', { property_id: f.P2, serial_number: 'MM-SN-2' });
    await mapIdentity(f.B, 'master_meters', f.MM1, 'B-MM-1', '1');
    await mapIdentity(f.B, 'master_meters', f.MM2, 'B-MM-2', '2');
    for (let n = 1; n <= 10; n++) {
      const id = await insert('sub_meters', { master_meter_id: f.MM1, property_id: f.P1, serial_number: `SM-SN-${n}` });
      f.sm1.push(id);
      await mapIdentity(f.B, 'sub_meters', id, `B-SM-${n}`);
    }
    for (let n = 1; n <= 3; n++) {
      const id = await insert('sub_meters', { master_meter_id: f.MM2, property_id: f.P2, serial_number: `SM-SN-${10 + n}` });
      f.sm2.push(id);
      await mapIdentity(f.B, 'sub_meters', id, `B-SM-${10 + n}`);
    }
  });

  beforeEach(async () => {
    // the mapping tables and every assignment start empty for each test; the master data stays
    await q('DELETE FROM meter_mapping_records');
    await q('DELETE FROM meter_mapping_imports');
    await q('DELETE FROM meter_assignments');
    await q("UPDATE sub_meters SET unit_id = NULL, status = 'active' WHERE id IN (" + [...f.sm1, ...f.sm2].join(',') + ')');
    await q("UPDATE master_meters SET status = 'active'");
    // the codes Company A's synchronizations "learn" in one test (a unit's second identifier) are not there for the next
    await q("UPDATE entity_source_mappings SET external_alias = NULL WHERE source_id = ? AND entity_type = 'units'", [f.A]);
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  // ── 1–4 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('a full mapping import', () => {
    it('1–4. makes every uniquely resolvable mapping through the assignment service: sub meter → unit (with history, notes and audit), master meter → property and sub meter → master meter confirmed (the repeated master meter and property on every row are intentional)', async () => {
      const result = await run([
        ['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'MAP-1'],
        ['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-102', 'MAP-2'],
        ['B-MM-2', 'AZP-T01', 'B-SM-11', 'AZP-201', 'MAP-3'],
        ['B-MM-1', '23', 'B-SM-4', 'RIV-104', 'MAP-4'], // the property named by the provider's second identifier
        ['B-MM-1', 'RIV-T01', 'B-SM-3', 'RIV-103', 'MAP-5'],
      ]);
      expect(result.dryRun).toBe(false);
      expect(result.summary).toMatchObject({ totalRows: 5, mappings: 5, applied: 5, matched: 5, alreadyMapped: 0, unmatched: 0, invalid: 0, duplicate: 0, failed: 0, unchanged: 0 });

      // the assignment service wrote them: open assignments, the pointer, the note naming the import
      const open = await openAssignments();
      expect(open.map((a) => [a.sub_meter_id, a.unit_id]).sort()).toEqual(
        [[f.sm1[0], f.units1[0]], [f.sm1[1], f.units1[1]], [f.sm2[0], f.units2[0]], [f.sm1[3], f.units1[3]], [f.sm1[2], f.units1[2]]].sort(),
      );
      expect(await unitOf(f.sm1[0])).toBe(f.units1[0]);
      expect(open[0].notes).toContain(`Provider mapping import #${result.importId}`);
      expect(open[0].assigned_by_id).toBe(f.importer);

      // the records: made automatically, verified (the master meter stands at the row's property, the sub meter belongs to the row's master meter), pointing at their assignment
      const rows = await records();
      expect(rows).toHaveLength(5);
      for (const r of rows) {
        expect(r).toMatchObject({ status: MAPPING_STATUS.MAPPED, outcome: MAPPING_OUTCOME.MATCHED, method: MAPPING_METHOD.PROVIDER_IMPORT });
        expect(r.assignment_id).not.toBeNull();
        expect(r.verified_at).not.toBeNull();
      }
      // the master meters stay where they are: nothing was written for master meter → property or sub meter → master meter
      expect((await q('SELECT property_id FROM master_meters WHERE id = ?', [f.MM1]))[0]).toEqual({ property_id: f.P1 });
      expect((await q('SELECT master_meter_id FROM sub_meters WHERE id = ?', [f.sm1[0]]))[0]).toEqual({ master_meter_id: f.MM1 });
      // the import row and its audit trail
      expect(Number((await q<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE module_name = ? AND action = ?", [AUDIT_MODULE.METER_ASSET_MAPPING, MAPPING_AUDIT_ACTION.AUTO_MAP]))[0].n)).toBe(5);
      expect(Number((await q<{ n: number }>("SELECT COUNT(*) AS n FROM audit_logs WHERE module_name = ? AND action = ?", [AUDIT_MODULE.METER_ASSET_MAPPING, MAPPING_AUDIT_ACTION.IMPORT]))[0].n)).toBe(1);
      const imp = (await q<Record<string, any>>('SELECT * FROM meter_mapping_imports'))[0];
      expect(imp.completed_at).not.toBeNull();
      expect(imp.apply_mode).toBe('auto');
      expect(JSON.parse(JSON.stringify(imp.field_mapping))).toMatchObject({ subMeterReference: 'SubMeterNo' });
    });

    it('4. a sub meter named under the WRONG master meter is invalid: the provider relationship is never rewritten', async () => {
      const result = await run([['B-MM-2', 'AZP-T01', 'B-SM-1', 'RIV-101', 'X']]);
      expect(result.summary).toMatchObject({ invalid: 1, applied: 0 });
      expect((await records())[0].findings[0].code).toBe(FINDING_CODE.SUB_MASTER_MISMATCH);
      expect(await openAssignments()).toEqual([]);
      expect((await q('SELECT master_meter_id FROM sub_meters WHERE id = ?', [f.sm1[0]]))[0]).toEqual({ master_meter_id: f.MM1 });
    });

    it('a preview (dryRun) reads, matches and reports — and writes nothing at all', async () => {
      const result = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1'], ['B-MM-1', 'RIV-T01', 'B-SM-2', 'NOPE', 'M2']], { dryRun: true });
      expect(result.dryRun).toBe(true);
      expect(result.importId).toBeNull();
      expect(result.summary).toMatchObject({ matched: 1, unmatched: 1 });
      expect(result.rows[0].action).toBe('exception'); // problems first
      expect(await records()).toEqual([]);
      expect(await q('SELECT * FROM meter_mapping_imports')).toEqual([]);
      expect(await allAssignments()).toEqual([]);
    });

    it('apply mode "review": matched mappings wait for approval and nothing is assigned until a person approves', async () => {
      const result = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']], { applyMode: 'review' });
      expect(result.summary).toMatchObject({ reviewRequired: 1, applied: 0 });
      expect(await allAssignments()).toEqual([]);
      const [record] = await records();
      expect(record).toMatchObject({ status: MAPPING_STATUS.PENDING_REVIEW, outcome: MAPPING_OUTCOME.REVIEW_REQUIRED });

      const approved = await review.approve(record.id, { reason: 'Checked against the site plan' }, f.approver);
      expect(approved).toMatchObject({ status: MAPPING_STATUS.MAPPED, method: MAPPING_METHOD.MANUAL_RESOLUTION, decidedById: f.approver, decisionReason: 'Checked against the site plan' });
      expect(await unitOf(f.sm1[0])).toBe(f.units1[0]);
      expect((await openAssignments())[0].assigned_by_id).toBe(f.approver);
    });
  });

  // ── 5–7 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('references that do not exist', () => {
    it('5. a missing property reference', async () => {
      const r = await run([['B-MM-1', 'NO-SUCH-PROP', 'B-SM-1', 'RIV-101', 'M']]);
      expect(r.summary).toMatchObject({ unmatched: 1 });
      const [rec] = await records();
      expect(rec).toMatchObject({ outcome: MAPPING_OUTCOME.UNMATCHED, status: MAPPING_STATUS.PENDING_REVIEW });
      expect(rec.findings.map((x: any) => x.code)).toEqual([FINDING_CODE.PROPERTY_NOT_FOUND]);
      expect(rec.master_meter_id).toBe(f.MM1); // what did resolve is kept
    });
    it('6. a missing unit reference — the sub meter stays in stock', async () => {
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'NO-SUCH-UNIT', 'M']]);
      expect(r.summary).toMatchObject({ unmatched: 1, applied: 0 });
      expect((await records())[0].findings.map((x: any) => x.code)).toEqual([FINDING_CODE.UNIT_NOT_FOUND]);
      expect(await unitOf(f.sm1[0])).toBeNull();
    });
    it('7. a missing master meter reference', async () => {
      const r = await run([['NO-SUCH-MM', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M']]);
      expect((await records())[0].findings.map((x: any) => x.code)).toEqual([FINDING_CODE.MASTER_METER_NOT_FOUND]);
      expect(r.summary.unmatched).toBe(1);
    });
  });

  // ── 8–9 ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('duplicates and ambiguity', () => {
    it('8. an identical row repeated is ONE mapping (the repeat is counted, never a second record)', async () => {
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', ''], ['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', '']]);
      expect(r.summary).toMatchObject({ totalRows: 2, repeatedRows: 1, mappings: 1, applied: 1 });
      expect(await records()).toHaveLength(1);
      expect(r.rows[0].repeatedRowRefs).toHaveLength(1);
      expect(await openAssignments()).toHaveLength(1);
    });

    it('8. one sub meter given two units, or one unit two sub meters: every row of the contradiction is a conflict and none is made', async () => {
      const r = await run([
        ['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-102', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-105', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-3', 'RIV-105', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-4', 'RIV-106', ''], // an innocent row beside them
      ]);
      expect(r.summary).toMatchObject({ duplicate: 4, applied: 1 });
      expect((await openAssignments()).map((a) => a.sub_meter_id)).toEqual([f.sm1[3]]);
    });

    it('8. the same pair listed under TWO provider mapping ids is made once, and the second row finds it already in place — no exception for a person to clear', async () => {
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'ID-A'], ['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'ID-B']]);
      expect(r.summary).toMatchObject({ mappings: 2, applied: 1, matched: 1, alreadyMapped: 1, invalid: 0, duplicate: 0, failed: 0 });
      expect(await openAssignments()).toHaveLength(1);
      const rows = await records();
      expect(rows.map((x) => x.status)).toEqual([MAPPING_STATUS.MAPPED, MAPPING_STATUS.MAPPED]);
      expect(rows.map((x) => x.outcome).sort()).toEqual([MAPPING_OUTCOME.ALREADY_MAPPED, MAPPING_OUTCOME.MATCHED]);
      expect(rows.every((x) => x.findings.length === 0)).toBe(true);
    });

    it('8. the database itself refuses two identities of one source and entity type with the same external id (or alias), and two records with one key', async () => {
      await expect(mapIdentity(f.A, 'units', f.units1[5], 'RIV-101')).rejects.toThrow(/Duplicate entry/);
      await expect(mapIdentity(f.A, 'properties', f.P2, 'OTHER-1', '23')).rejects.toThrow(/Duplicate entry/);
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'KEY']]);
      const { id, created_at, updated_at, findings, overrides, verified, ...copy } = (await records())[0];
      void [id, created_at, updated_at, findings, overrides, verified];
      await expect(insert('meter_mapping_records', copy)).rejects.toThrow(/Duplicate entry/);
    });

    it('9. a reference that is one record\'s id and ANOTHER record\'s alias matches two records: ambiguous, never a pick', async () => {
      await newUnit(f.P1, '901', { externalId: 'AMB-1' });
      await newUnit(f.P1, '902', { externalId: 'AMB-B', alias: 'AMB-1' });
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'AMB-1', '']]);
      expect(r.summary).toMatchObject({ ambiguous: 1, applied: 0 });
      expect((await records())[0].findings[0].code).toBe(FINDING_CODE.UNIT_AMBIGUOUS);
      expect(await unitOf(f.sm1[0])).toBeNull();
    });
  });

  // ── 10–12 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('what CCB already holds, repeated imports, partial files', () => {
    it('10. a mapping CCB already holds is never moved by an import — both directions of the conflict', async () => {
      await assignments.assign(f.sm1[5], { unitId: f.units1[0], notes: 'by hand' }, f.approver); // SM-6 → unit 101
      const r = await run([
        ['B-MM-1', 'RIV-T01', 'B-SM-6', 'RIV-102', 'A'], // SM-6 already on 101
        ['B-MM-1', 'RIV-T01', 'B-SM-7', 'RIV-101', 'B'], // 101 already measured by SM-6
      ]);
      expect(r.summary).toMatchObject({ duplicate: 2, applied: 0 });
      const codes = (await records()).flatMap((x) => x.findings.map((y: any) => y.code)).sort();
      expect(codes).toEqual([FINDING_CODE.SUB_METER_MAPPED_ELSEWHERE, FINDING_CODE.UNIT_HAS_OTHER_METER].sort());
      expect(await openAssignments()).toHaveLength(1); // the hand-made one, untouched
      expect(await unitOf(f.sm1[5])).toBe(f.units1[0]);
    });

    it('11. importing the very same file again is a no-op: nothing is remapped, no record or assignment is duplicated', async () => {
      const rows = [['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1'], ['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-102', 'M2'], ['B-MM-1', 'RIV-T01', 'B-SM-3', 'NOPE', 'M3']];
      const first = await run(rows);
      expect(first.summary).toMatchObject({ applied: 2, unmatched: 1 });
      const assignmentsBefore = await allAssignments();
      const second = await run(rows);
      expect(second.repeatOfImportId).toBe(first.importId);
      expect(second.summary).toMatchObject({ applied: 0, unchanged: 2, unmatched: 1, mappings: 3 });
      expect(await allAssignments()).toEqual(assignmentsBefore); // byte-identical
      expect(await records()).toHaveLength(3);
      expect(Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM meter_mapping_imports'))[0].n)).toBe(2); // the history keeps both runs
    });

    it('12. a partly invalid file: the valid rows are made, the others are exceptions with a reason, the import completes', async () => {
      const r = await run([
        ['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-102', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-3', 'RIV-103', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-4', 'MISSING', ''],
        ['B-MM-1', 'RIV-T01', 'B-SM-5', 'AZP-201', ''], // another property's unit
      ]);
      expect(r.summary).toMatchObject({ applied: 3, unmatched: 1, invalid: 1 });
      const bad = (await records()).filter((x) => x.status === MAPPING_STATUS.PENDING_REVIEW);
      expect(bad).toHaveLength(2);
      for (const x of bad) expect(x.findings.length).toBeGreaterThan(0); // every rejected row says why
      expect((await q<Record<string, any>>('SELECT * FROM meter_mapping_imports'))[0].completed_at).not.toBeNull();
    });
  });

  // ── 13 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('13. transaction rollback on persistence failure', () => {
    it('a failure while writing the audit entry rolls the assignment back too: nothing is left half-made, and the row becomes an exception that says so', async () => {
      const original = audit.record.bind(audit);
      jest.spyOn(audit, 'record').mockImplementation(async (dto, manager, actor) => {
        if (dto.moduleName === AUDIT_MODULE.METER_ASSET_MAPPING && dto.action === MAPPING_AUDIT_ACTION.AUTO_MAP) throw new Error('simulated disk failure');
        return original(dto, manager, actor);
      });
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1'], ['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-102', 'M2']]);
      jest.restoreAllMocks();
      expect(r.summary).toMatchObject({ failed: 2, applied: 0 });
      expect(await allAssignments()).toEqual([]); // the assignment the transaction had already inserted is gone
      expect(await unitOf(f.sm1[0])).toBeNull();
      const rows = await records();
      expect(rows).toHaveLength(2);
      for (const x of rows) {
        expect(x).toMatchObject({ status: MAPPING_STATUS.PENDING_REVIEW, assignment_id: null });
        expect(x.findings[0].code).toBe(FINDING_CODE.APPLY_REFUSED);
      }
      // and once the fault is gone, a retry makes them
      const retried = await review.retryOpen({}, f.approver);
      expect(retried).toMatchObject({ processed: 2, mapped: 2 });
      expect(await openAssignments()).toHaveLength(2);
    });

    it('a unit that somebody takes by hand between the preview and the import is not taken by the file: the conflict is found and the hand-made mapping stays', async () => {
      const first = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']], { dryRun: true });
      expect(first.summary.matched).toBe(1);
      await assignments.assign(f.sm1[1], { unitId: f.units1[0] }, f.approver);
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']]);
      expect(r.summary).toMatchObject({ applied: 0, duplicate: 1 });
      expect(await openAssignments()).toHaveLength(1);
    });
  });

  // ── 14 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('14. a provider sync never overwrites a CCB-owned mapping', () => {
    it('the real sub meter sync handler refreshes the provider\'s data but cannot move a meter, change its master meter, its property or its assignment; a repeated import keeps the mapping', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']]);
      const before = { sub: (await q('SELECT unit_id, master_meter_id, property_id, status FROM sub_meters WHERE id = ?', [f.sm1[0]]))[0], assignments: await allAssignments() };

      // a hostile / careless provider payload: new make and model (provider-owned — applied) and claims about where the meter is (CCB-owned — ignored)
      const result = await handler.update(f.sm1[0], { serialNumber: 'SM-SN-1', meterMake: 'ACME', meterModel: 'Z9', unitId: f.units1[4], masterMeterId: f.MM2, propertyId: f.P2, status: 'inactive' }, f.importer);
      expect(result.changedFields.sort()).toEqual(['meterMake', 'meterModel']);
      const after = { sub: (await q('SELECT unit_id, master_meter_id, property_id, status, meter_make FROM sub_meters WHERE id = ?', [f.sm1[0]]))[0], assignments: await allAssignments() };
      expect(after.sub.meter_make).toBe('ACME');
      expect({ unit_id: after.sub.unit_id, master_meter_id: after.sub.master_meter_id, property_id: after.sub.property_id, status: after.sub.status }).toEqual(before.sub);
      expect(after.assignments).toEqual(before.assignments);

      const again = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']]);
      expect(again.summary).toMatchObject({ unchanged: 1, applied: 0 });
      expect(await allAssignments()).toEqual(before.assignments);
    });
  });

  // ── 16–17 ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('16–17. manual exception resolution and the audit history', () => {
    it('an unmatched property is resolved by choosing the existing record; the mapping then waits for approval; approving makes it — and every step is in the record\'s history', async () => {
      await run([['B-MM-1', 'UNKNOWN-PROP', 'B-SM-1', 'RIV-101', 'M1']]);
      const [rec] = await records();
      expect(rec.outcome).toBe(MAPPING_OUTCOME.UNMATCHED);

      // resolving a reference that is not even in the row, or with a record that does not exist, is refused
      await expect(review.resolve(rec.id, { reference: 'property', entityId: 999_999, reason: 'whatever' }, f.approver)).rejects.toThrow(/No property/);

      const resolved = await review.resolve(rec.id, { reference: 'property', entityId: f.P1, reason: 'Provider calls Riviera Tower UNKNOWN-PROP' }, f.approver);
      expect(resolved).toMatchObject({ outcome: MAPPING_OUTCOME.REVIEW_REQUIRED, status: MAPPING_STATUS.PENDING_REVIEW, propertyId: f.P1 });
      expect(await openAssignments()).toEqual([]); // a person's resolution is never made by itself

      const approved = await review.approve(rec.id, { reason: 'ok' }, f.approver);
      expect(approved).toMatchObject({ status: MAPPING_STATUS.MAPPED, method: MAPPING_METHOD.MANUAL_RESOLUTION });
      expect(await unitOf(f.sm1[0])).toBe(f.units1[0]);

      // an import that happens to carry the record's number must not appear in the record's history (under this audit module `entityId` is the import for IMPORT)
      await insert('audit_logs', { module_name: AUDIT_MODULE.METER_ASSET_MAPPING, entity_id: rec.id, action: MAPPING_AUDIT_ACTION.IMPORT });
      const detail = await queries.getRecord(rec.id);
      expect(detail.history.map((h) => h.action)).toEqual([MAPPING_AUDIT_ACTION.APPROVE, MAPPING_AUDIT_ACTION.RESOLVE]); // newest first
      const resolveEntry = detail.history[1];
      expect(resolveEntry.performedBy).toBe('Ali Approver');
      expect(resolveEntry.oldValue).toMatchObject({ outcome: MAPPING_OUTCOME.UNMATCHED, propertyId: null });
      expect(resolveEntry.newValue).toMatchObject({ outcome: MAPPING_OUTCOME.REVIEW_REQUIRED, propertyId: f.P1, reason: 'Provider calls Riviera Tower UNKNOWN-PROP' });
      expect(detail.decidedBy).toBe('Ali Approver');
    });

    it('a person\'s choice survives the next import of the same row, and is dropped when the row changes', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'NEW-UNIT', 'M1']]);
      const [rec] = await records();
      await review.resolve(rec.id, { reference: 'unit', entityId: f.units1[0], reason: 'Same unit, provider renamed it' }, f.approver);
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'NEW-UNIT', 'M1']]);
      expect((await records())[0]).toMatchObject({ outcome: MAPPING_OUTCOME.REVIEW_REQUIRED, unit_id: f.units1[0] });
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'NEWER-UNIT', 'M1']]); // same mapping id, new content
      expect((await records())[0]).toMatchObject({ outcome: MAPPING_OUTCOME.UNMATCHED, unit_id: null, overrides: null });
    });

    it('rejecting needs a reason and refuses a mapping that already holds; a rejection stands while the row is unchanged', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'OK'], ['B-MM-1', 'RIV-T01', 'B-SM-2', 'NOPE', 'BAD']]);
      const rows = await records();
      const made = rows.find((x) => x.mapping_reference === 'OK')!;
      const bad = rows.find((x) => x.mapping_reference === 'BAD')!;
      await expect(review.reject(made.id, { reason: 'try' }, f.approver)).rejects.toThrow(/Meter Lifecycle/);
      const rejected = await review.reject(bad.id, { reason: 'Provider typo; will resend' }, f.approver);
      expect(rejected).toMatchObject({ status: MAPPING_STATUS.REJECTED, decisionReason: 'Provider typo; will resend', decidedById: f.approver });
      const again = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'OK'], ['B-MM-1', 'RIV-T01', 'B-SM-2', 'NOPE', 'BAD']]);
      expect(again.summary.unchanged).toBe(2); // the refusal stands
      const history = (await queries.getRecord(bad.id)).history;
      expect(history[0]).toMatchObject({ action: MAPPING_AUDIT_ACTION.REJECT, performedBy: 'Ali Approver' });
    });

    it('retry: after the master data is corrected the open mapping is matched and made automatically', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'LATE-UNIT', 'M1']]);
      expect((await records())[0].outcome).toBe(MAPPING_OUTCOME.UNMATCHED);
      // Company A's next synchronization teaches CCB the unit's second code
      await q("UPDATE entity_source_mappings SET external_alias = 'LATE-UNIT' WHERE source_id = ? AND entity_type = 'units' AND entity_id = ?", [f.A, f.units1[0]]);
      const [rec] = await records();
      const retried = await review.retry(rec.id, f.approver);
      expect(retried).toMatchObject({ status: MAPPING_STATUS.MAPPED, outcome: MAPPING_OUTCOME.MATCHED });
      // the audit entry remembers what the mapping WAS: an open exception (not the state the retry had already put the record in)
      expect((await queries.getRecord(rec.id)).history[0]).toMatchObject({ action: MAPPING_AUDIT_ACTION.AUTO_MAP, oldValue: { status: MAPPING_STATUS.PENDING_REVIEW } });
      expect(await unitOf(f.sm1[0])).toBe(f.units1[0]);
      await expect(review.retry(rec.id, f.approver)).rejects.toThrow(/already holds/);
    });

    it('an open mapping that turns out to be in place already is confirmed on the next import — and the audit entry remembers it was open', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'LATE-UNIT', 'M1']]); // the unit's code is not known yet: an exception
      expect((await records())[0].status).toBe(MAPPING_STATUS.PENDING_REVIEW);
      await assignments.assign(f.sm1[0], { unitId: f.units1[0] }, f.approver); // meanwhile somebody mapped the meter by hand …
      await q("UPDATE entity_source_mappings SET external_alias = 'LATE-UNIT' WHERE source_id = ? AND entity_type = 'units' AND entity_id = ?", [f.A, f.units1[0]]); // … and Company A's sync learned the code
      const again = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'LATE-UNIT', 'M1']]);
      expect(again.summary).toMatchObject({ alreadyMapped: 1, applied: 0, unchanged: 0 });
      const [rec] = await records();
      expect(rec).toMatchObject({ status: MAPPING_STATUS.MAPPED, outcome: MAPPING_OUTCOME.ALREADY_MAPPED });
      expect((await queries.getRecord(rec.id)).history[0]).toMatchObject({ action: MAPPING_AUDIT_ACTION.CONFIRM, oldValue: { status: MAPPING_STATUS.PENDING_REVIEW } });
      expect(await openAssignments()).toHaveLength(1); // the hand-made one: the file made nothing
    });

    it('approving a mapping that stopped fitting is refused with the reason, the record shows it, and nothing is mapped', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']], { applyMode: 'review' });
      const [rec] = await records();
      expect(rec.outcome).toBe(MAPPING_OUTCOME.REVIEW_REQUIRED);
      // somebody puts another meter on the unit by hand before the approval
      await assignments.assign(f.sm1[1], { unitId: f.units1[0] }, f.approver);
      await expect(review.approve(rec.id, { reason: 'ok' }, f.approver)).rejects.toThrow(/no longer valid/);
      const after = (await records())[0];
      expect(after).toMatchObject({ outcome: MAPPING_OUTCOME.DUPLICATE, status: MAPPING_STATUS.PENDING_REVIEW, assignment_id: null });
      expect(after.findings[0].code).toBe(FINDING_CODE.UNIT_HAS_OTHER_METER);
      expect(await unitOf(f.sm1[0])).toBeNull();
      expect(await openAssignments()).toHaveLength(1); // only the hand-made one
    });

    it('a rejected mapping is reopened by a retry — and because a person had refused it, a mapping that now fits waits for approval instead of being made', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'LATER-UNIT', 'M1']]);
      const [rec] = await records();
      await review.reject(rec.id, { reason: 'The unit is not synchronized yet' }, f.approver);
      await q("UPDATE entity_source_mappings SET external_alias = 'LATER-UNIT' WHERE source_id = ? AND entity_type = 'units' AND entity_id = ?", [f.A, f.units1[0]]);
      const reopened = await review.retry(rec.id, f.approver);
      expect(reopened).toMatchObject({ status: MAPPING_STATUS.PENDING_REVIEW, outcome: MAPPING_OUTCOME.REVIEW_REQUIRED, decidedById: null });
      expect(await openAssignments()).toEqual([]);
      const approved = await review.approve(rec.id, { reason: 'Now synchronized' }, f.approver);
      expect(approved).toMatchObject({ status: MAPPING_STATUS.MAPPED, method: MAPPING_METHOD.MANUAL_RESOLUTION });
      expect(await unitOf(f.sm1[0])).toBe(f.units1[0]);
    });
  });

  describe('reads: overview counts, the exception queue, candidates, providers', () => {
    it('summarizes what the imports did, lists the open exceptions with their reasons, and finds existing records to resolve a reference with', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'OK'], ['B-MM-1', 'RIV-T01', 'B-SM-2', 'NOPE', 'MISSING'], ['B-MM-1', 'RIV-T01', 'B-SM-3', 'AZP-201', 'WRONG']]);
      const summary = await queries.summary();
      expect(summary).toMatchObject({ total: 3, automaticallyMatched: 1, manuallyMapped: 0, pendingReview: 2, invalidOrConflicting: 1, rejected: 0 });
      expect(summary.openByOutcome).toMatchObject({ unmatched: 1, invalid: 1 });

      const exceptions = await queries.listRecords({ status: MAPPING_STATUS.PENDING_REVIEW, page: 1, limit: 25, sortOrder: 'DESC' } as never);
      expect(exceptions.items).toHaveLength(2);
      expect(exceptions.pagination.total).toBe(2);
      const missing = exceptions.items.find((x) => x.mappingReference === 'MISSING')!;
      expect(missing).toMatchObject({ outcome: MAPPING_OUTCOME.UNMATCHED, subMeter: { reference: 'B-SM-2', code: expect.any(String) }, unit: { reference: 'NOPE', id: null } });
      expect(missing.findings[0].message).toContain('"NOPE"');
      expect((await queries.listRecords({ search: 'AZP-201', page: 1, limit: 25, sortOrder: 'DESC' } as never)).items).toHaveLength(1); // searchable by what the provider sent
      // filtered by what a row is about: every row is a complete mapping, so all three name sub meter → unit, master meter → property and sub meter → master meter
      expect((await queries.listRecords({ relationship: 'sub_unit', page: 1, limit: 25, sortOrder: 'DESC' } as never)).pagination.total).toBe(3);
      expect((await queries.listRecords({ relationship: 'master_property', page: 1, limit: 25, sortOrder: 'DESC' } as never)).pagination.total).toBe(3);

      expect((await queries.candidates({ reference: 'property', search: 'Riviera' })).map((c) => c.id)).toEqual([f.P1]);
      expect((await queries.candidates({ reference: 'unit', search: '10', propertyId: f.P2 })).length).toBe(0); // narrowed to a property
      expect((await queries.candidates({ reference: 'unit', search: '103', propertyId: f.P1 }))[0]).toMatchObject({ id: f.units1[2], label: 'Unit 103', detail: 'Riviera Tower' });
      expect((await queries.candidates({ reference: 'subMeter', search: 'SM-SN-1' })).some((c) => c.id === f.sm1[0])).toBe(true);
      expect((await queries.candidates({ reference: 'masterMeter', search: 'MM-SN-2' })).map((c) => c.id)).toEqual([f.MM2]);

      const providers = await queries.providers();
      expect(providers.meterProviders.map((s) => s.id)).toEqual([f.B]);
      expect(providers.masterDataProviders.map((s) => s.id).sort()).toEqual([f.A, f.C].sort());
      expect((await queries.lastFieldMapping(f.B)).fieldMapping).toMatchObject({ subMeterReference: 'SubMeterNo' });
    });
  });

  describe('decisions that cross each other', () => {
    it('a writer holding an old copy of a record cannot overwrite a decision made meanwhile — and the assignment it had made is rolled back with the refused write', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']], { applyMode: 'review' });
      const [row] = await records();
      const stale = await repo(MeterMappingRecord).findOneByOrFail({ id: row.id }); // the writer's copy: waiting for approval
      await review.reject(row.id, { reason: 'Refused in the meantime' }, f.approver); // somebody else decides first
      const result = await apply.make({
        record: stale,
        evaluation: {
          outcome: MAPPING_OUTCOME.MATCHED,
          findings: [],
          resolved: { masterMeterId: null, propertyId: null, subMeterId: f.sm1[0], unitId: f.units1[0] },
          place: null,
          assign: { subMeterId: f.sm1[0], unitId: f.units1[0] },
          verified: { masterProperty: false, subUnit: false, subMaster: false },
          assignmentId: null,
        },
        method: MAPPING_METHOD.MANUAL_RESOLUTION,
        auditAction: MAPPING_AUDIT_ACTION.APPROVE,
        actorId: f.approver,
        note: 'a writer that read the record before it was refused',
        importId: row.import_id,
        previousStatus: MAPPING_STATUS.PENDING_REVIEW,
      });
      expect(result).toMatchObject({ ok: false, kind: 'refused' });
      expect((result as { message: string }).message).toMatch(/changed by someone else/);
      expect(await allAssignments()).toEqual([]); // the assignment the transaction had written is gone with it
      expect(await unitOf(f.sm1[0])).toBeNull();
      expect((await records())[0]).toMatchObject({ status: MAPPING_STATUS.REJECTED, decision_reason: 'Refused in the meantime', assignment_id: null });
    });

    it('an import that finds a record decided while it was running leaves the decision as it is, reports the mapping as not saved, and makes nothing', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'LATER-UNIT', 'M1']]); // an exception: the unit\'s code is not known yet
      const [row] = await records();
      await q("UPDATE entity_source_mappings SET external_alias = 'LATER-UNIT' WHERE source_id = ? AND entity_type = 'units' AND entity_id = ?", [f.A, f.units1[0]]); // now it would match
      const original = resolver.factsFor.bind(resolver);
      jest.spyOn(resolver, 'factsFor').mockImplementationOnce(async (...args) => {
        // while the import is working, a person refuses the very record it is about to settle
        await review.reject(row.id, { reason: 'The provider will resend this row' }, f.approver);
        return original(...args);
      });
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'LATER-UNIT', 'M1']]);
      expect(r.summary).toMatchObject({ applied: 0, failed: 1 });
      expect(await allAssignments()).toEqual([]);
      expect((await records())[0]).toMatchObject({ status: MAPPING_STATUS.REJECTED, decision_reason: 'The provider will resend this row' });
    });

    it('two people deciding the same record: the second is told it was changed, and the record keeps the first decision', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']], { applyMode: 'review' });
      const [row] = await records();
      const first = await review.approve(row.id, { reason: 'first' }, f.approver);
      expect(first.status).toBe(MAPPING_STATUS.MAPPED);
      await expect(review.approve(row.id, { reason: 'second' }, f.importer)).rejects.toThrow(/Only an open mapping can be approved/);
      await expect(review.reject(row.id, { reason: 'second' }, f.importer)).rejects.toThrow(/Meter Lifecycle/);
      expect((await records())[0]).toMatchObject({ status: MAPPING_STATUS.MAPPED, decided_by_id: f.approver, decision_reason: 'first' });
      expect(await openAssignments()).toHaveLength(1);
    });
  });

  // ── 18 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('18. meter replacement keeps the historical mapping', () => {
    it('after a replacement through the lifecycle workflow the old assignment stays closed in the history, a repeated import does not re-map the retired meter, and the replacement is found already mapped', async () => {
      await run([['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-102', 'OLD']]);
      expect(await unitOf(f.sm1[1])).toBe(f.units1[1]);

      await assignments.replace(f.sm1[1], { replacementSubMeterId: f.sm1[2], reason: 'Failed meter swapped on site' }, f.approver);
      const history = await allAssignments();
      expect(history).toHaveLength(2);
      const closed = history.find((a) => a.sub_meter_id === f.sm1[1])!;
      expect(closed.effective_to).not.toBeNull();
      expect(closed.end_reason).toBe('replaced');
      const successor = history.find((a) => a.sub_meter_id === f.sm1[2])!;
      expect(successor.effective_to).toBeNull();

      const same = await run([['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-102', 'OLD']]); // the provider still sends the old row
      expect(same.summary).toMatchObject({ unchanged: 1, applied: 0 });
      expect(await allAssignments()).toEqual(history); // nothing re-mapped, nothing rewritten

      const changed = await run([['B-MM-1', 'RIV-T01', 'B-SM-2', 'RIV-103', 'OLD']]); // the retired meter named on another unit
      expect(changed.summary).toMatchObject({ invalid: 1, applied: 0 });
      expect((await records())[0].findings[0].code).toBe(FINDING_CODE.SUB_METER_INACTIVE);

      const replacement = await run([['B-MM-1', 'RIV-T01', 'B-SM-3', 'RIV-102', 'NEW']]); // the file now names the replacement
      expect(replacement.summary).toMatchObject({ alreadyMapped: 1, applied: 0 });
      expect(await allAssignments()).toEqual(history);
    });
  });

  // ── 19 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('19. Company A and Company B identifiers cannot collide', () => {
    it('the same text "X-1" as a unit of A, a property of C and a master meter of B is only ever found where the reference belongs', async () => {
      const unitX = await newUnit(f.P1, '991', { externalId: 'X-1' });
      await mapIdentity(f.C, 'properties', f.P2, 'X-1');
      await mapIdentity(f.C, 'units', f.units2[0], 'C-201');
      await q("UPDATE entity_source_mappings SET external_alias = 'X-1' WHERE source_id = ? AND entity_type = 'master_meters' AND entity_id = ?", [f.B, f.MM2]);
      const asProperty = await run([['B-MM-2', 'X-1', 'B-SM-11', 'C-201', 'P']], { masterDataSourceId: f.C });
      expect(asProperty.summary).toMatchObject({ applied: 1 }); // C's property X-1 is P2, where MM2 is installed, and C's unit C-201 is a unit of P2
      const wrongProvider = await run([['B-MM-2', 'X-1', 'B-SM-11', 'AZP-201', 'P2']], { masterDataSourceId: f.A });
      expect(wrongProvider.summary).toMatchObject({ unmatched: 1 }); // A has a UNIT called X-1, not a property
      const asUnit = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'X-1', 'U']], { masterDataSourceId: f.A });
      expect(asUnit.summary).toMatchObject({ applied: 1 });
      expect(await unitOf(f.sm1[0])).toBe(unitX);
      const asMaster = await run([['X-1', 'AZP-T01', 'B-SM-11', 'AZP-201', 'M']]);
      expect(asMaster.summary).toMatchObject({ alreadyMapped: 1 }); // B's master meter X-1 is MM2, parent of SM-11, which already measures that unit (A's AZP-201 is C's C-201)
    });

    it('a CCB primary key is never read as a reference', async () => {
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', String(f.units1[0]), 'K']]); // "the id of unit 101", not the provider's code
      expect(r.summary).toMatchObject({ unmatched: 1, applied: 0 });
    });
  });

  // ── 20 + file validation ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('20. limits, file validation and bulk performance', () => {
    it('refuses unusable files with a clear error and writes nothing: wrong format, binary under a text name, empty, header only, missing mapped column, a required column the file does not have, over the row and size limits', async () => {
      await expect(run([], { content: Buffer.from('a,b'), fileName: 'mapping.txt' })).rejects.toThrow(/Unsupported file format/);
      await expect(run([], { content: Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), fileName: 'mapping.csv' })).rejects.toThrow(/not a text file/);
      await expect(run([], { content: Buffer.from('not a workbook'), fileName: 'mapping.xlsx' })).rejects.toThrow(/not an Excel workbook/);
      await expect(run([], { content: Buffer.alloc(0), fileName: 'mapping.csv' })).rejects.toThrow(/empty/);
      await expect(run([], { content: Buffer.from(HEADER.join(',')), fileName: 'mapping.csv' })).rejects.toThrow(/header but no rows/);
      await expect(run([['B-MM-1', 'RIV-T01', '', '', '']], { fieldMapping: { ...FIELD_MAPPING, unitReference: 'Nope' } })).rejects.toThrow(/not in the file/);
      await expect(run([['B-MM-1', 'RIV-T01', '', '', '']], { fieldMapping: { masterMeterReference: 'MasterNo', mappingReference: 'MapId' } })).rejects.toThrow(/no column for Property Code, Sub Meter Code, Unit Code/);
      await expect(run([['B-MM-1', 'RIV-T01', '', '', '']], { fieldMapping: { ...FIELD_MAPPING, unitReference: 'SubMeterNo' } })).rejects.toThrow(/two fields/);
      const tooMany = Array.from({ length: 5_001 }, (_, i) => ['', '', `B-SM-${i}`, `U-${i}`, '']);
      await expect(run(tooMany)).rejects.toThrow(/at most 5000/);
      await expect(run([], { content: Buffer.alloc(5 * 1024 * 1024 + 1, 0x61), fileName: 'mapping.csv' })).rejects.toThrow(/larger than 5 MB/);
      await expect(run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', '']], { meterSourceId: f.A })).rejects.toThrow(/cannot be the meter provider/);
      await expect(run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', '']], { masterDataSourceId: f.B })).rejects.toThrow(/cannot be the master-data provider/);
      await expect(run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', '']], { meterSourceId: 999_999 })).rejects.toThrow(/not found/);
      expect(await records()).toEqual([]);
      expect(await q('SELECT * FROM meter_mapping_imports')).toEqual([]);
    });

    it('reads an Excel workbook, reports malformed identifiers and unused columns, and never assumes the export\'s column names', async () => {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Installations');
      ws.addRow(['Master', 'Meter', 'Site', 'Flat', 'Remarks']);
      ws.addRow(['B-MM-1', 'B-SM-1', 'RIV-T01', 'RIV-101', 'fine']);
      ws.addRow(['B-MM-1', 'B-SM-2', 'RIV-T01', 'U'.repeat(151), 'too long']);
      ws.addRow(['', '', '', '', '']); // a blank row is not a mapping
      const content = Buffer.from(await wb.xlsx.writeBuffer());
      const r = await run([], { content, fileName: 'asset-mapping.xlsx', fieldMapping: { masterMeterReference: 'Master', subMeterReference: 'Meter', propertyReference: 'Site', unitReference: 'Flat' } });
      expect(r.summary).toMatchObject({ totalRows: 2, applied: 1, invalid: 1, ignoredColumns: ['Remarks'] });
      expect((await records()).find((x) => x.outcome === MAPPING_OUTCOME.INVALID)!.findings[0].code).toBe(FINDING_CODE.INVALID_IDENTIFIER);
      expect(r.rows.find((x) => x.outcome === MAPPING_OUTCOME.INVALID)!.rowRef).toBe('row 3'); // the sheet's own row number
    });

    it('a very long file name is clipped to its column — it cannot turn a valid import into an error', async () => {
      const r = await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', '']], { fileName: `${'x'.repeat(400)}.csv` });
      expect(r.summary.applied).toBe(1);
      const [imp] = await q<{ file_name: string }>('SELECT file_name FROM meter_mapping_imports');
      expect(imp.file_name).toHaveLength(255);
    });

    it('the API channel runs the same engine over posted records', async () => {
      const r = await importer.run({
        meterSourceId: f.B,
        masterDataSourceId: f.A,
        channel: 'api',
        records: [{ master: 'B-MM-1', property: 'RIV-T01', sub: 'B-SM-1', unit: 'RIV-101' }, { master: 'B-MM-1', property: 'RIV-T01', sub: 'B-SM-2', unit: 'NOPE' }],
        fieldMapping: { masterMeterReference: 'master', propertyReference: 'property', subMeterReference: 'sub', unitReference: 'unit' },
        dryRun: false,
        userId: f.importer,
      });
      expect(r.summary).toMatchObject({ applied: 1, unmatched: 1 });
      expect((await records()).find((x) => x.assignment_id !== null)!.method).toBe(MAPPING_METHOD.API);
    });

    it('20. bulk: two thousand rows are made in one run, and importing them again is a fast no-op', async () => {
      const N = 2000;
      const prop = await insert('properties', { community_id: (await q<{ id: number }>('SELECT id FROM communities LIMIT 1'))[0].id, property_code: 'E2E-BULK', property_name: 'Bulk Plaza' });
      const mm = await insert('master_meters', { property_id: prop, serial_number: 'MM-BULK' });
      const chunkInsert = async (table: string, columns: string[], rows: unknown[][]) => {
        for (let i = 0; i < rows.length; i += 500) {
          const part = rows.slice(i, i + 500);
          await ds.query(`INSERT INTO \`${table}\` (${columns.map((c) => `\`${c}\``).join(',')}) VALUES ${part.map(() => `(${columns.map(() => '?').join(',')})`).join(',')}`, part.flat());
        }
      };
      await chunkInsert('units', ['property_id', 'unit_number', 'floor_number', 'unit_type'], Array.from({ length: N }, (_, i) => [prop, `B${i}`, 1, 'apartment']));
      await chunkInsert('sub_meters', ['master_meter_id', 'property_id', 'serial_number'], Array.from({ length: N }, (_, i) => [mm, prop, `BULK-SN-${i}`]));
      const unitIds = (await q<{ id: number }>('SELECT id FROM units WHERE property_id = ? ORDER BY id', [prop])).map((r) => r.id);
      const subIds = (await q<{ id: number }>('SELECT id FROM sub_meters WHERE master_meter_id = ? ORDER BY id', [mm])).map((r) => r.id);
      await chunkInsert('entity_source_mappings', ['source_id', 'entity_type', 'entity_id', 'external_id'], unitIds.map((id, i) => [f.A, 'units', id, `BLK-U-${i}`]));
      await chunkInsert('entity_source_mappings', ['source_id', 'entity_type', 'entity_id', 'external_id'], subIds.map((id, i) => [f.B, 'sub_meters', id, `BLK-S-${i}`]));

      await mapIdentity(f.A, 'properties', prop, 'BLK-P');
      await mapIdentity(f.B, 'master_meters', mm, 'BLK-M');
      const rows = Array.from({ length: N }, (_, i) => ['BLK-M', 'BLK-P', `BLK-S-${i}`, `BLK-U-${i}`, `BLK-${i}`]);
      const t0 = Date.now();
      const first = await run(rows);
      const firstMs = Date.now() - t0;
      expect(first.summary).toMatchObject({ mappings: N, applied: N, failed: 0 });
      expect(Number((await q<{ n: number }>('SELECT COUNT(*) AS n FROM meter_assignments WHERE effective_to IS NULL'))[0].n)).toBe(N);
      expect(first.rows.length).toBeLessThanOrEqual(1000);
      expect(first.truncatedRows).toBe(N - 1000);

      const t1 = Date.now();
      const second = await run(rows);
      const secondMs = Date.now() - t1;
      expect(second.summary).toMatchObject({ unchanged: N, applied: 0 });
      console.log(`bulk ${N} rows: first import ${firstMs} ms (${(firstMs / N).toFixed(1)} ms/row, each made in its own transaction), repeat ${secondMs} ms`);
      expect(secondMs).toBeLessThan(firstMs);
    });
  });

  // ── migration ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('the migration', () => {
    /** Columns, indexes and foreign keys of the two tables, as information_schema reports them — what two schemas have to agree on. */
    const shape = async (database: string, conn: { query: (sql: string, params?: unknown[]) => Promise<any> }) => {
      const tables = ['meter_mapping_imports', 'meter_mapping_records'];
      const columns = await conn.query(
        'SELECT TABLE_NAME t, COLUMN_NAME c, COLUMN_TYPE ty, IS_NULLABLE n, COLUMN_DEFAULT d, EXTRA e FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?, ?) ORDER BY TABLE_NAME, ORDINAL_POSITION',
        [database, ...tables],
      );
      const indexes = await conn.query(
        'SELECT TABLE_NAME t, INDEX_NAME i, NON_UNIQUE u, SEQ_IN_INDEX s, COLUMN_NAME c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?, ?) ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX',
        [database, ...tables],
      );
      const keys = await conn.query(
        'SELECT k.TABLE_NAME t, k.CONSTRAINT_NAME n, k.COLUMN_NAME c, k.REFERENCED_TABLE_NAME r, rc.DELETE_RULE d, rc.UPDATE_RULE u FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS rc ON rc.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND rc.CONSTRAINT_NAME = k.CONSTRAINT_NAME WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME IN (?, ?) AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME',
        [database, ...tables],
      );
      const plain = (rows: unknown[]) => JSON.parse(JSON.stringify(rows));
      return { columns: plain(columns), indexes: plain(indexes), keys: plain(keys) };
    };

    it('builds exactly the schema the entities build (the developer database, where the schema sync created the tables): same columns, indexes and foreign keys', async () => {
      const real = process.env.ASSETMAP_REAL_DATABASE;
      if (!real) return;
      const realConnection = new DataSource({ type: 'mysql', host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: real });
      await realConnection.initialize();
      try {
        await realConnection.query('SET SESSION TRANSACTION READ ONLY');
        expect(await shape(DATABASE as string, ds)).toEqual(await shape(real, realConnection));
      } finally {
        await realConnection.destroy();
      }
    });

    it('is idempotent against a schema that already exists, refuses to drop tables that hold history, and recreates the same schema', async () => {
      const runner = ds.createQueryRunner();
      try {
        const migration = new MeterAssetMapping1800050000000();
        // AUTO_INCREMENT=n is where a table's counter stands, not part of its shape
        const ddl = async (t: string) => ((await runner.query(`SHOW CREATE TABLE \`${t}\``))[0]['Create Table'] as string).replace(/ AUTO_INCREMENT=\d+/, '');
        const before = { imports: await ddl('meter_mapping_imports'), records: await ddl('meter_mapping_records') };
        await migration.up(runner); // already there: a no-op
        expect({ imports: await ddl('meter_mapping_imports'), records: await ddl('meter_mapping_records') }).toEqual(before);

        await run([['B-MM-1', 'RIV-T01', 'B-SM-1', 'RIV-101', 'M1']]);
        await expect(migration.down(runner)).rejects.toThrow(/Refusing to revert/);

        await q('DELETE FROM meter_mapping_records');
        await q('DELETE FROM meter_mapping_imports');
        await q('DELETE FROM meter_assignments');
        await migration.down(runner);
        expect((await runner.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('meter_mapping_records','meter_mapping_imports')"))[0].n).toBe('0');
        await migration.up(runner);
        expect({ imports: await ddl('meter_mapping_imports'), records: await ddl('meter_mapping_records') }).toEqual(before);
      } finally {
        await runner.release();
      }
    });
  });
});
