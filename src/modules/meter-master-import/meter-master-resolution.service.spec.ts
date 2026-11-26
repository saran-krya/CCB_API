import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { READING_SOURCE_AUDIT_ACTION } from '../../audit/audit.constants';
import { EXCEPTION_TYPE, RECORD_STATUS } from './meter-master.constants';
import { MeterMasterResolutionService } from './meter-master-resolution.service';

const METER = { id: 4, businessCode: 'SMT-4', serialNumber: 'SN-4', status: 'active', assignment: { unitId: 14, unitNumber: '104', propertyId: 1, propertyName: 'Azure', effectiveFrom: '2025-03-01' }, mappedExternalIds: [] };
const pending = (over: Record<string, unknown> = {}) => ({
  id: 20,
  source: { id: 3, code: 'provider-a' },
  lastImport: { id: 10, mapping: null },
  recordKey: 'E9',
  externalMeterId: 'E9',
  serialNumber: 'SN-4',
  propertyRef: 'AZR',
  unitRef: '104',
  additionalIdentifier: null,
  installedAt: null,
  manufacturer: null,
  model: null,
  rowRef: 'row 3',
  raw: {},
  contentHash: 'h',
  status: RECORD_STATUS.PENDING,
  exceptionType: EXCEPTION_TYPE.MULTIPLE_MATCHES,
  exceptionDetail: 'two meters',
  candidates: [],
  matchedSubMeter: null,
  resolvedBy: null,
  resolvedAt: null,
  resolutionNote: null,
  ...over,
});

describe('MeterMasterResolutionService (the exception queue: decided by hand, with a reason, audited)', () => {
  let record: ReturnType<typeof pending> | null;
  let saved: Array<Record<string, unknown>>;
  let audits: Array<Record<string, unknown>>;
  let mapCalls: Array<Record<string, unknown>>;
  let mapImpl: jest.Mock;
  let meters: Map<number, unknown>;
  let service: MeterMasterResolutionService;
  let queue: Array<ReturnType<typeof pending>>;
  let applied: Array<{ decision: unknown }>;

  beforeEach(() => {
    record = pending();
    queue = [];
    saved = [];
    audits = [];
    mapCalls = [];
    applied = [];
    meters = new Map([[4, METER]]);
    mapImpl = jest.fn(async (input: Record<string, unknown>) => (mapCalls.push(input), { mapping: { id: 77, validFrom: input.validFrom }, created: true, closed: [{ id: 50 }] }));
    const qb: Record<string, jest.Mock> = {};
    for (const m of ['innerJoinAndSelect', 'leftJoinAndSelect', 'where', 'andWhere', 'orderBy', 'take']) qb[m] = jest.fn(() => qb);
    qb.getMany = jest.fn(async () => queue);
    service = new MeterMasterResolutionService(
      { findOne: jest.fn(async () => record), save: jest.fn(async (r: Record<string, unknown>) => (saved.push({ ...r }), r)), createQueryBuilder: () => qb } as never,
      { metersById: jest.fn(async () => meters), buildContext: jest.fn(async () => ({})), decide: jest.fn(() => ({ outcome: 'auto_map', meter: METER, evidence: 'serial_number', validFrom: '2025-03-01' })) } as never,
      { map: mapImpl, closeEndedMappings: jest.fn(async () => 0) } as never,
      { apply: jest.fn(async (_s: unknown, _i: unknown, _e: unknown, _row: unknown, decision: unknown) => (applied.push({ decision }), 'autoMapped')) } as never,
      { record: jest.fn(async (entry: Record<string, unknown>) => void audits.push(entry)) } as never,
    );
  });

  it('maps the record to the chosen CCB meter: the mapping starts at CCB\'s own installation date, the decision keeps who / when / why, and it is audited', async () => {
    await service.resolve(20, { action: 'map', subMeterId: 4, reason: 'Confirmed with the provider by phone' }, 7);
    expect(mapCalls[0]).toMatchObject({ sourceId: 3, subMeterId: 4, externalId: 'E9', validFrom: '2025-03-01', method: 'manual_resolution', recordId: 20, importId: 10, userId: 7, note: 'Confirmed with the provider by phone' });
    expect(saved[0]).toMatchObject({ status: RECORD_STATUS.MAPPED, resolution: 'manual', evidence: 'manual', resolvedBy: 7, resolutionNote: 'Confirmed with the provider by phone', exceptionType: null, matchedSubMeter: { id: 4 } });
    expect(saved[0].resolvedAt).toBeInstanceOf(Date);
    expect(audits[0]).toMatchObject({ entityId: 20, action: READING_SOURCE_AUDIT_ACTION.METER_MAP_MANUAL, performedBy: 7, newValue: { subMeterId: 4, meter: 'SMT-4', mappingId: 77, replacedMappingIds: [50], reason: 'Confirmed with the provider by phone' } });
  });

  it('replacing a current mapping is explicit: supersede is passed on only when the administrator asked for it', async () => {
    await service.resolve(20, { action: 'map', subMeterId: 4, reason: 'The provider re-issued the id' }, 7);
    expect(mapCalls[0].supersede).toBeUndefined();
    record = pending(); // the first decision mapped it
    await service.resolve(20, { action: 'map', subMeterId: 4, supersede: true, reason: 'The provider re-issued the id' }, 7);
    expect(mapCalls[1].supersede).toEqual({});
  });

  it('a decision needs a reason of at least 5 characters, a meter to map to, and an active meter', async () => {
    await expect(service.resolve(20, { action: 'map', subMeterId: 4, reason: ' ok ' }, 7)).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.resolve(20, { action: 'map', reason: 'a good reason' }, 7)).rejects.toThrow(/Choose the CCB meter/);
    meters.set(4, { ...METER, status: 'inactive' });
    await expect(service.resolve(20, { action: 'map', subMeterId: 4, reason: 'a good reason' }, 7)).rejects.toThrow(/inactive meter cannot take a mapping/);
    meters.clear();
    await expect(service.resolve(20, { action: 'map', subMeterId: 4, reason: 'a good reason' }, 7)).rejects.toBeInstanceOf(NotFoundException);
    expect(mapCalls).toHaveLength(0);
    expect(saved).toHaveLength(0);
  });

  it('a clash the mapping service reports (the identifier is mapped to another meter) stays a clash: the record is not touched', async () => {
    mapImpl.mockRejectedValueOnce(new ConflictException('"E9" is already mapped to another CCB meter.'));
    await expect(service.resolve(20, { action: 'map', subMeterId: 4, reason: 'a good reason' }, 7)).rejects.toBeInstanceOf(ConflictException);
    expect(saved).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('an already mapped record, and a row with no identifier, cannot be mapped', async () => {
    record = pending({ status: RECORD_STATUS.MAPPED });
    await expect(service.resolve(20, { action: 'map', subMeterId: 4, reason: 'a good reason' }, 7)).rejects.toBeInstanceOf(ConflictException);
    record = pending({ externalMeterId: null, recordKey: 'invalid:abc' });
    await expect(service.resolve(20, { action: 'map', subMeterId: 4, reason: 'a good reason' }, 7)).rejects.toThrow(/no provider meter identifier/);
  });

  it('rejecting keeps the reason and who decided, and is audited', async () => {
    await service.resolve(20, { action: 'reject', reason: 'Not a meter of this estate' }, 7);
    expect(saved[0]).toMatchObject({ status: RECORD_STATUS.REJECTED, resolvedBy: 7, resolutionNote: 'Not a meter of this estate', matchedSubMeter: null });
    expect(audits[0]).toMatchObject({ entityId: 20, action: READING_SOURCE_AUDIT_ACTION.METER_MAP_REJECT, performedBy: 7 });
    expect(mapCalls).toHaveLength(0);
  });

  it('re-running matching evaluates the waiting records again with the rules they were imported with, applies the decisions the engine itself would, and audits it', async () => {
    queue = [pending({ id: 21 }), pending({ id: 22, recordKey: 'E10', externalMeterId: 'E10' })];
    const totals = await service.rematch({ sourceId: 3 }, 7);
    expect(totals).toEqual({ evaluated: 2, autoMapped: 2, alreadyMapped: 0, stillPending: 0 });
    expect(applied).toHaveLength(2);
    expect(audits[0]).toMatchObject({ entityId: 3, action: READING_SOURCE_AUDIT_ACTION.METER_MAP_REMATCH, newValue: { records: 2 } });
    expect(mapCalls).toHaveLength(0); // the mapping itself is written by the engine's own apply, never here
  });
});
