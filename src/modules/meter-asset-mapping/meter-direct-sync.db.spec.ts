import * as path from 'path';
import { DataSource, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AuditLog } from '../../audit/entities/audit-log.entity';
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
import { MasterMeterSyncHandler, SubMeterSyncHandler } from '../meter/meter-sync.handlers';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MeterMappingImport } from './entities/meter-mapping-import.entity';
import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { MeterAssetMappingApplyService } from './meter-asset-mapping-apply.service';
import { MeterAssetMappingImportService } from './meter-asset-mapping-import.service';
import { MeterAssetResolverService } from './meter-asset-resolver.service';
import { FINDING_CODE, MAPPING_OUTCOME, MAPPING_STATUS } from './meter-asset-mapping.constants';
import { MeterAssetMapping1800050000000 } from '../../migrations-pending/1800050000000-MeterAssetMapping';
import { IntegrationDirectSync1800060000000 } from '../../migrations-pending/1800060000000-IntegrationDirectSync';

/**
 * DATABASE-BACKED proof of the direct-sync architecture on real MySQL: a meter provider's sync creates UNPLACED meters (no property, no unit), the CCB-owned Meter Asset Mapping places a master meter and puts
 * its sub meters on units through the same services a person uses, a sync never touches what the mapping decided, and the rules (one master meter per property, never moved, one complete row per mapping in
 * any order, concurrent placement) hold under real constraints. Skipped unless ASSETMAP_E2E_DATABASE names a `ccb_e2e_*` database (never ASSETMAP_REAL_DATABASE); run through
 * D:\saran\ccb-integration-simplification-2026-12-03\run-direct-sync-spec.cjs (clone the schema, run, drop).
 *
 * NOT UPDATED for the entity-specific codes (2026-12-04, NOT run since): the fixture still names each record only by an external id in entity_source_mappings, but a register code now resolves through the record's
 * own code column (properties.property_code, units.unit_code, master_meters.master_meter_code, sub_meters.sub_meter_code). Set those columns in the fixture before running it on a throwaway database.
 */
const DATABASE = process.env.ASSETMAP_E2E_DATABASE;
const runnable = !!DATABASE && /^ccb_e2e_[a-z0-9_]+$/.test(DATABASE) && DATABASE !== process.env.ASSETMAP_REAL_DATABASE;
const suite = runnable ? describe : describe.skip;

const FIELD_MAPPING = { masterMeterReference: 'MasterNo', propertyReference: 'PropertyCode', subMeterReference: 'SubMeterNo', unitReference: 'UnitCode', mappingReference: 'MapId' };
const HEADER = ['MasterNo', 'PropertyCode', 'SubMeterNo', 'UnitCode', 'MapId'];
const csv = (rows: string[][]): Buffer => Buffer.from([HEADER, ...rows].map((r) => r.join(',')).join('\n'));

suite('direct sync — meters are synced unplaced and placed by CCB (real database)', () => {
  jest.setTimeout(300_000);
  let ds: DataSource;
  let audit: AuditService;
  let assignments: MeterAssignmentService;
  let placements: MeterPlacementService;
  let importer: MeterAssetMappingImportService;
  let masterHandler: MasterMeterSyncHandler;
  let subHandler: SubMeterSyncHandler;

  const f = { A: 0, B: 0, user: 0, P1: 0, P2: 0, P3: 0, units1: [] as number[], units2: [] as number[] };
  const repo = <T extends object>(entity: new () => T): Repository<T> => ds.getRepository(entity);
  const q = <T = Record<string, any>>(sql: string, params: unknown[] = []): Promise<T[]> => ds.query(sql, params);
  const insert = async (table: string, row: Record<string, unknown>): Promise<number> => {
    const keys = Object.keys(row);
    const res = await ds.query(`INSERT INTO \`${table}\` (${keys.map((k) => `\`${k}\``).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, keys.map((k) => row[k]));
    return Number(res.insertId);
  };
  const identify = (source: number, entityType: string, entityId: number, externalId: string) =>
    insert('entity_source_mappings', { source_id: source, entity_type: entityType, entity_id: entityId, external_id: externalId });
  /** What Company B's sync does for a record: the real handlers create the meter (unplaced), and its identity is recorded. */
  const syncMaster = async (externalId: string, serial: string) => {
    const created = await masterHandler.create({ serialNumber: serial, originSourceId: f.B });
    await identify(f.B, 'master_meters', created.id, externalId);
    return created.id;
  };
  const syncSub = async (externalId: string, serial: string, masterId: number) => {
    const created = await subHandler.create({ serialNumber: serial, masterMeterId: masterId, originSourceId: f.B });
    await identify(f.B, 'sub_meters', created.id, externalId);
    return created.id;
  };
  const run = (rows: string[][]) =>
    importer.run({ meterSourceId: f.B, masterDataSourceId: f.A, channel: 'file', content: csv(rows), fileName: 'assets.csv', fieldMapping: FIELD_MAPPING, dryRun: false, userId: f.user });
  const master = async (id: number) => (await q('SELECT * FROM master_meters WHERE id = ?', [id]))[0];
  const sub = async (id: number) => (await q('SELECT * FROM sub_meters WHERE id = ?', [id]))[0];
  const openAssignments = () => q('SELECT * FROM meter_assignments WHERE effective_to IS NULL ORDER BY id');
  const records = () => q('SELECT * FROM meter_mapping_records ORDER BY id');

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
    const runner = ds.createQueryRunner();
    try {
      // the schema under test: the clone of the developer database, taken through the migration of this change (nullable property columns, ingestion method, …) and the mapping tables as THEIR migration builds them
      await new IntegrationDirectSync1800060000000().up(runner);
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
    placements = new MeterPlacementService(audit);
    const resolver = new MeterAssetResolverService(repo(EntitySourceMapping), repo(MasterMeter), repo(SubMeter), repo(Unit), repo(Property), repo(MeterAssignment));
    const apply = new MeterAssetMappingApplyService(ds, assignments, placements, audit);
    importer = new MeterAssetMappingImportService(repo(MeterMappingRecord), repo(MeterMappingImport), repo(IntegrationSource), ds, resolver, apply, audit);
    const masterData = new MeterMasterDataService({ findByCategory: async () => [] } as never);
    const duplicates = new MeterDuplicateService(repo(MasterMeter), repo(SubMeter), ds);
    masterHandler = new MasterMeterSyncHandler(repo(MasterMeter), ds, audit, masterData, duplicates);
    subHandler = new SubMeterSyncHandler(repo(SubMeter), repo(MasterMeter), ds, audit, masterData, duplicates);

    f.user = await insert('users', { email: 'ds@e2e.test', first_name: 'Dee', last_name: 'Sync' });
    f.A = await insert('integration_sources', { code: 'DS-A', name: 'Company A', source_type: 'pms', enabled: 1, supported_entities: JSON.stringify(['communities', 'properties', 'units']) });
    f.B = await insert('integration_sources', { code: 'DS-B', name: 'Company B', source_type: 'other_external', enabled: 1, supported_entities: JSON.stringify(['master_meters', 'sub_meters']) });
    const community = await insert('communities', { code: 'DS-COM', name: 'DS Community' });
    f.P1 = await insert('properties', { community_id: community, property_code: 'DS-P1', property_name: 'Riviera Tower' });
    f.P2 = await insert('properties', { community_id: community, property_code: 'DS-P2', property_name: 'Azure Plaza' });
    f.P3 = await insert('properties', { community_id: community, property_code: 'DS-P3', property_name: 'Coral House' });
    await identify(f.A, 'properties', f.P1, 'RIV-T01');
    await identify(f.A, 'properties', f.P2, 'AZP-T01');
    await identify(f.A, 'properties', f.P3, 'COR-T01');
    for (let n = 1; n <= 3; n++) {
      const id = await insert('units', { property_id: f.P1, unit_number: String(100 + n), floor_number: 1, unit_type: 'apartment' });
      f.units1.push(id);
      await identify(f.A, 'units', id, `RIV-${100 + n}`);
    }
    for (let n = 1; n <= 3; n++) {
      const id = await insert('units', { property_id: f.P2, unit_number: String(200 + n), floor_number: 2, unit_type: 'apartment' });
      f.units2.push(id);
      await identify(f.A, 'units', id, `AZP-${200 + n}`);
    }
  });

  // every test builds its own meters (fresh serials) on top of the properties and units above
  let t = 0;
  beforeEach(async () => {
    t += 1;
    await q('DELETE FROM meter_mapping_records');
    await q('DELETE FROM meter_mapping_imports');
    await q('DELETE FROM meter_assignments');
    await q('UPDATE sub_meters SET unit_id = NULL');
    await q('UPDATE master_meters SET property_id = NULL');
    await q('UPDATE sub_meters SET property_id = NULL');
    await q("DELETE FROM entity_source_mappings WHERE source_id = ? AND entity_type IN ('master_meters','sub_meters')", [f.B]);
    await q('DELETE FROM sub_meters');
    await q('DELETE FROM master_meters');
  });
  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });

  it('a provider sync creates UNPLACED meters: a master meter with no property, a sub meter with no property and no unit, and no assignment of any kind', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    const sm = await syncSub(`B-SM-${t}`, `DS-SM-${t}`, mm);
    expect(await master(mm)).toMatchObject({ property_id: null, origin: 'EXTERNAL', origin_source_id: f.B });
    expect(await sub(sm)).toMatchObject({ property_id: null, unit_id: null, master_meter_id: mm });
    expect(await q('SELECT COUNT(*) AS n FROM meter_assignments')).toEqual([{ n: 0 }]);
  });

  it('a sub meter of an UNPLACED master meter cannot be put on a unit — by the assignment service itself — and nothing is written', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    const sm = await syncSub(`B-SM-${t}`, `DS-SM-${t}`, mm);
    await expect(assignments.assign(sm, { unitId: f.units1[0] } as never, f.user)).rejects.toThrow(/has not been placed at a property yet/);
    expect((await sub(sm)).unit_id).toBeNull();
    expect(await q('SELECT COUNT(*) AS n FROM meter_assignments')).toEqual([{ n: 0 }]);
  });

  it('the mapping PLACES the master meter, gives its sub meters the property, and maps the sub meter to a unit — in one transaction, audited, with the record verified', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    const s1 = await syncSub(`B-SM-${t}-1`, `DS-SM-${t}-1`, mm);
    const s2 = await syncSub(`B-SM-${t}-2`, `DS-SM-${t}-2`, mm);
    const result = await run([[`B-MM-${t}`, 'RIV-T01', `B-SM-${t}-1`, 'RIV-101', 'M1']]);

    expect(result.summary).toMatchObject({ applied: 1, matched: 1, invalid: 0, duplicate: 0, failed: 0 });
    expect((await master(mm)).property_id).toBe(f.P1);
    // BOTH sub meters of the master meter stand where it stands now; only the one the row names is on a unit
    expect((await sub(s1)).property_id).toBe(f.P1);
    expect((await sub(s2)).property_id).toBe(f.P1);
    expect((await sub(s1)).unit_id).toBe(f.units1[0]);
    expect((await sub(s2)).unit_id).toBeNull();
    expect(await openAssignments()).toHaveLength(1);
    const [record] = await records();
    expect(record).toMatchObject({ status: MAPPING_STATUS.MAPPED, outcome: MAPPING_OUTCOME.MATCHED });
    expect(typeof record.verified === 'string' ? JSON.parse(record.verified) : record.verified).toEqual({ masterProperty: true, subUnit: true, subMaster: true });
    const history = await q("SELECT action, old_value, new_value FROM audit_logs WHERE module_name = 'Meter' AND entity_id = ? AND action = 'UPDATE'", [mm]);
    expect(history).toHaveLength(1);
    expect(JSON.stringify(history[0].new_value)).toContain(`"propertyId":${f.P1}`);
    expect(JSON.stringify(history[0].new_value)).toContain('"subMetersPlaced":2');
  });

  it('one row is one complete mapping, and the master meter and property repeat on every row of its sub meters ON PURPOSE: the rows, in any order, place the master meter ONCE and map every sub meter', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    const s1 = await syncSub(`B-SM-${t}-1`, `DS-SM-${t}-1`, mm);
    const s2 = await syncSub(`B-SM-${t}-2`, `DS-SM-${t}-2`, mm);
    const s3 = await syncSub(`B-SM-${t}-3`, `DS-SM-${t}-3`, mm);
    const result = await run([
      [`B-MM-${t}`, 'AZP-T01', `B-SM-${t}-3`, 'AZP-203', 'M3'],
      [`B-MM-${t}`, 'AZP-T01', `B-SM-${t}-1`, 'AZP-201', 'M1'],
      [`B-MM-${t}`, 'AZP-T01', `B-SM-${t}-2`, 'AZP-202', 'M2'],
    ]);

    expect(result.summary).toMatchObject({ applied: 3, invalid: 0, unmatched: 0, duplicate: 0, failed: 0 });
    expect((await master(mm)).property_id).toBe(f.P2);
    expect((await sub(s1)).unit_id).toBe(f.units2[0]);
    expect((await sub(s2)).unit_id).toBe(f.units2[1]);
    expect((await sub(s3)).unit_id).toBe(f.units2[2]);
    expect(await openAssignments()).toHaveLength(3);
    // the placement was made by the first row only: the others found the master meter already standing there
    expect(await q("SELECT action FROM audit_logs WHERE module_name = 'Meter' AND entity_id = ? AND action = 'UPDATE'", [mm])).toHaveLength(1);
  });

  it('a row with a value missing is rejected with the column named — an exception, never a guess — and nothing is placed or mapped', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    const s1 = await syncSub(`B-SM-${t}-1`, `DS-SM-${t}-1`, mm);
    const result = await run([[`B-MM-${t}`, '', `B-SM-${t}-1`, 'AZP-201', 'M1']]);

    expect(result.summary).toMatchObject({ applied: 0, invalid: 1 });
    const [record] = await records();
    expect(record.outcome).toBe(MAPPING_OUTCOME.INVALID);
    expect(JSON.stringify(record.findings)).toContain(FINDING_CODE.INCOMPLETE_ROW);
    expect(JSON.stringify(record.findings)).toContain('Property Code is missing');
    expect((await sub(s1)).unit_id).toBeNull();
    expect((await master(mm)).property_id).toBeNull();
  });

  it('a property has ONE master meter: a second one is refused, stays unplaced, and the first is untouched', async () => {
    const m1 = await syncMaster(`B-MM-${t}-1`, `DS-MM-${t}-1`);
    const m2 = await syncMaster(`B-MM-${t}-2`, `DS-MM-${t}-2`);
    await syncSub(`B-SM-${t}-1`, `DS-SM-${t}-1`, m1);
    await syncSub(`B-SM-${t}-2`, `DS-SM-${t}-2`, m2);
    await run([[`B-MM-${t}-1`, 'RIV-T01', `B-SM-${t}-1`, 'RIV-101', 'M1']]);
    const second = await run([[`B-MM-${t}-2`, 'RIV-T01', `B-SM-${t}-2`, 'RIV-102', 'M2']]);

    expect(second.summary).toMatchObject({ applied: 0, duplicate: 1 });
    expect((await master(m1)).property_id).toBe(f.P1);
    expect((await master(m2)).property_id).toBeNull();
    expect(JSON.stringify((await records()).find((r) => r.map_reference === 'M2' || r.mapping_reference === 'M2')?.findings)).toContain(FINDING_CODE.PROPERTY_HAS_OTHER_MASTER_METER);
  });

  it('an import NEVER moves a master meter that is placed: a row naming another property is an exception and the meter stays where it is', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    await syncSub(`B-SM-${t}-1`, `DS-SM-${t}-1`, mm);
    await syncSub(`B-SM-${t}-2`, `DS-SM-${t}-2`, mm);
    await run([[`B-MM-${t}`, 'RIV-T01', `B-SM-${t}-1`, 'RIV-101', 'M1']]);
    const again = await run([[`B-MM-${t}`, 'AZP-T01', `B-SM-${t}-2`, 'AZP-201', 'M2']]);

    expect(again.summary).toMatchObject({ applied: 0, invalid: 1 });
    expect((await master(mm)).property_id).toBe(f.P1);
  });

  it('is idempotent: importing the same file again makes nothing new', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    await syncSub(`B-SM-${t}`, `DS-SM-${t}`, mm);
    const rows = [[`B-MM-${t}`, 'RIV-T01', `B-SM-${t}`, 'RIV-101', 'M1']];
    await run(rows);
    const again = await run(rows);

    expect(again.summary).toMatchObject({ applied: 0, unchanged: 1 });
    expect(await openAssignments()).toHaveLength(1);
    expect(await records()).toHaveLength(1);
  });

  it('a later SYNC of the same meters changes only what the provider owns: the property, the unit and the assignment the mapping made stay', async () => {
    const mm = await syncMaster(`B-MM-${t}`, `DS-MM-${t}`);
    const sm = await syncSub(`B-SM-${t}`, `DS-SM-${t}`, mm);
    await run([[`B-MM-${t}`, 'RIV-T01', `B-SM-${t}`, 'RIV-101', 'M1']]);

    const m = await masterHandler.update(mm, { meterMake: 'Kamstrup', propertyId: f.P2 } as never);
    const s = await subHandler.update(sm, { meterMake: 'Itron', unitId: f.units1[2], masterMeterId: 1 } as never);
    expect(m).toMatchObject({ changed: true, changedFields: ['meterMake'] });
    expect(s).toMatchObject({ changed: true, changedFields: ['meterMake'] });
    expect((await master(mm)).property_id).toBe(f.P1);
    expect(await sub(sm)).toMatchObject({ property_id: f.P1, unit_id: f.units1[0] });
    expect(await openAssignments()).toHaveLength(1);
  });

  it('placement is safe under concurrency: two placements of one master meter at one property leave it placed once; two master meters for one property leave exactly one', async () => {
    const solo = await syncMaster(`B-MM-${t}-solo`, `DS-MM-${t}-solo`);
    const results = await Promise.all([0, 1].map(() => ds.transaction((m) => placements.placeMasterMeterWithin(m, solo, f.P3, f.user))));
    expect(results.filter((r) => !r.alreadyPlaced)).toHaveLength(1);
    expect((await master(solo)).property_id).toBe(f.P3);

    await q('UPDATE master_meters SET property_id = NULL');
    const x = await syncMaster(`B-MM-${t}-x`, `DS-MM-${t}-x`);
    const y = await syncMaster(`B-MM-${t}-y`, `DS-MM-${t}-y`);
    const settled = await Promise.allSettled([x, y].map((id) => ds.transaction((m) => placements.placeMasterMeterWithin(m, id, f.P3, f.user))));
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(settled.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await q('SELECT COUNT(*) AS n FROM master_meters WHERE property_id = ?', [f.P3]))[0].n).toBe(1);
  });
});
