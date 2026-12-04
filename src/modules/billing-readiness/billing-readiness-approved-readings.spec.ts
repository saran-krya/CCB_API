import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BillingCycleService } from '../billing-cycle/billing-cycle.service';
import { BillRun } from '../bill-run/entities/bill-run.entity';
import { CustomerService } from '../customer/customer.service';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { TariffService } from '../tariff/tariff.service';
import { Unit } from '../unit/entities/unit.entity';
import { BillingReadinessReason, BillingReadinessService, BillingReadinessStatus } from './billing-readiness.service';
import { MeterChangeReadinessService } from './meter-change-readiness.service';
import { OpeningReadingService } from './opening-reading.service';
import { UNAPPROVED_CLEAN_READING_SQL, UNRESOLVED_READING_SQL, UNRESOLVED_SEVERITY_SQL } from './unresolved-reading.util';

/**
 * Property readiness and approved readings, against the confirmed rules (BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md):
 *  item 1/2  READY needs every expected reading of the billable units approved;
 *  item 3    unresolved CRITICAL/HIGH stops the property, unresolved MEDIUM/LOW puts it on hold; an approved reading never blocks;
 *  item 5    a billable unit needs "a reading recorded in the window" — one reading satisfies that;
 *  items 1/3 an unresolved anomaly counts for the PROPERTY (not only for billable units).
 * Every dependency is stubbed; the queries are recorded, and what they select on real rows is exercised against MySQL by the throw-away-database check.
 */

type Row = Record<string, string | number>;
type Where = { sql: string; params?: Record<string, unknown> };

/** A readings query builder that records what it was asked and answers the way MySQL would: the per-unit count, or the severity count. */
function readingsQb(counts: Row[], anomalies: Row[], wheres: Where[]) {
  const selects: string[] = [];
  const q: Record<string, jest.Mock> = {};
  q.select = jest.fn((s: string) => { selects.push(s); return q; });
  q.addSelect = jest.fn((s: string) => { selects.push(s); return q; });
  q.where = jest.fn((sql: string, params?: Record<string, unknown>) => { wheres.push({ sql, params }); return q; });
  q.andWhere = jest.fn((sql: string, params?: Record<string, unknown>) => { wheres.push({ sql, params }); return q; });
  q.groupBy = jest.fn(() => q);
  q.getRawMany = jest.fn(async () => (selects.includes(UNRESOLVED_SEVERITY_SQL) ? anomalies : counts));
  return q;
}
const unitsQb = (units: Unit[]) => ({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getMany: jest.fn().mockResolvedValue(units) });
const unitOf = (id: number) => ({ id, unitNumber: `U${id}`, status: 'active' }) as unknown as Unit;

describe('BillingReadinessService.getReadiness — approved readings', () => {
  const CYCLE = { periodStart: '2026-11-01', periodEnd: '2026-11-15', closed: true, versionId: 22, masterId: 9 };

  async function build(opts: { unitIds: number[]; counts?: Row[]; anomalies?: Row[] }) {
    const units = opts.unitIds.map(unitOf);
    const wheres: Where[] = [];
    const counts = opts.counts ?? opts.unitIds.map((unitId) => ({ unitId, count: '2' }));
    const moduleRef = await Test.createTestingModule({
      providers: [
        BillingReadinessService,
        { provide: getRepositoryToken(Property), useValue: { find: jest.fn().mockResolvedValue([{ id: 41, name: 'Tower', propertyCode: 'PRP-41', community: { id: 14, name: 'Community' } }]) } },
        { provide: getRepositoryToken(Unit), useValue: { createQueryBuilder: jest.fn().mockReturnValue(unitsQb(units)) } },
        { provide: getRepositoryToken(SubMeter), useValue: { find: jest.fn().mockResolvedValue(opts.unitIds.map((id) => ({ unit: { id }, subMeterCode: `SM-${id}` }))) } },
        { provide: getRepositoryToken(MeterReading), useValue: { createQueryBuilder: jest.fn(() => readingsQb(counts, opts.anomalies ?? [], wheres)) } },
        { provide: getRepositoryToken(BillRun), useValue: { findOne: jest.fn() } },
        { provide: BillingCycleService, useValue: { getReadingPeriodForProperty: jest.fn().mockResolvedValue(CYCLE) } },
        { provide: TariffService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(new Map(units.map((u) => [u.id, { id: 26 }]))) } },
        { provide: CustomerService, useValue: { findByUnitIds: jest.fn().mockResolvedValue(new Map()) } },
        { provide: MeterChangeReadinessService, useValue: { evaluate: jest.fn().mockResolvedValue(new Map()) } },
        { provide: OpeningReadingService, useValue: { resolveForUnits: jest.fn().mockResolvedValue(new Map()) } },
      ],
    }).compile();
    return { service: moduleRef.get(BillingReadinessService), wheres };
  }

  describe('items 1 and 2 — a clean reading that is not approved is unresolved, for the billable units', () => {
    it('the unresolved query ORs the pending clean readings of the BILLABLE units onto the anomaly / rejected definition', async () => {
      const { service, wheres } = await build({ unitIds: [1, 2, 3] });
      await service.getReadiness({});
      const unresolved = wheres.find((w) => w.sql.includes(UNRESOLVED_READING_SQL));
      expect(unresolved?.sql).toBe(`(${UNRESOLVED_READING_SQL} OR ${UNAPPROVED_CLEAN_READING_SQL})`);
      expect(unresolved?.params).toEqual({ billableUnitIds: [1, 2, 3] });
    });

    it('a pending clean reading comes back counted as HIGH (no severity) and makes the property NOT READY with the existing reason', async () => {
      const { service } = await build({ unitIds: [1, 2, 3], anomalies: [{ severity: 'high', count: '1' }] });
      const [item] = await service.getReadiness({});
      expect(item.status).toBe(BillingReadinessStatus.NOT_READY);
      expect(item.reasons).toEqual([BillingReadinessReason.CRITICAL_OR_HIGH_ANOMALY]);
      expect(item.highAnomalies).toBe(1);
    });

    it('with no billable unit there is nothing to scope to: the query is the unchanged definition, with no unit list', async () => {
      const { service, wheres } = await build({ unitIds: [] });
      await service.getReadiness({});
      const unresolved = wheres.find((w) => w.sql.includes(UNRESOLVED_READING_SQL));
      expect(unresolved?.sql).toBe(UNRESOLVED_READING_SQL);
    });
  });

  describe('item 3 — unchanged', () => {
    it('nothing unresolved: READY', async () => {
      const { service } = await build({ unitIds: [1, 2, 3] });
      const [item] = await service.getReadiness({});
      expect(item.status).toBe(BillingReadinessStatus.READY);
      expect(item.reasons).toEqual([]);
    });

    it('an unresolved MEDIUM or LOW anomaly puts the property ON HOLD, not NOT READY', async () => {
      const { service } = await build({ unitIds: [1, 2, 3], anomalies: [{ severity: 'low', count: '2' }] });
      const [item] = await service.getReadiness({});
      expect(item.status).toBe(BillingReadinessStatus.ON_HOLD);
      expect(item.reasons).toEqual([BillingReadinessReason.MEDIUM_OR_LOW_ANOMALY]);
      expect(item.lowAnomalies).toBe(2);
    });

    it('an unresolved CRITICAL anomaly makes the property NOT READY', async () => {
      const { service } = await build({ unitIds: [1, 2, 3], anomalies: [{ severity: 'critical', count: '1' }] });
      const [item] = await service.getReadiness({});
      expect(item.status).toBe(BillingReadinessStatus.NOT_READY);
      expect(item.criticalAnomalies).toBe(1);
    });
  });

  describe('items 1 and 3 — an unresolved anomaly counts for the property, not only for billable units (unchanged)', () => {
    it('the anomaly clause is filtered by property and dates, never by unit; the only unit-scoped part is the pending clean readings', async () => {
      const { service, wheres } = await build({ unitIds: [1, 2, 3] });
      await service.getReadiness({});
      expect(wheres).toContainEqual({ sql: 'r.property_id = :propertyId', params: { propertyId: 41 } });
      expect(wheres.some((w) => w.sql.includes('reading_date BETWEEN') && w.params?.periodStart === '2026-11-01' && w.params?.periodEnd === '2026-11-15')).toBe(true);
    });
  });

  describe('item 5 — one reading in the window is a reading (D6, unchanged)', () => {
    it('a unit with exactly one reading is not "missing a reading": the property stays READY (the unit view shows an advisory only)', async () => {
      const { service } = await build({ unitIds: [1, 2, 3], counts: [{ unitId: 1, count: '1' }, { unitId: 2, count: '1' }, { unitId: 3, count: '1' }] });
      const [item] = await service.getReadiness({});
      expect(item.unitsMissingReading).toBe(0);
      expect(item.status).toBe(BillingReadinessStatus.READY);
    });

    it('a unit with no reading at all is missing a reading: NOT READY', async () => {
      const { service } = await build({ unitIds: [1, 2, 3], counts: [{ unitId: 1, count: '2' }, { unitId: 2, count: '2' }] });
      const [item] = await service.getReadiness({});
      expect(item.unitsMissingReading).toBe(1);
      expect(item.status).toBe(BillingReadinessStatus.NOT_READY);
      expect(item.reasons).toEqual([BillingReadinessReason.MISSING_READING]);
    });
  });

  describe('D8 — a property with no billable unit (the confirmed rules say nothing about it: today\'s behaviour is recorded here, not endorsed)', () => {
    it('has no reason of its own: it is READY with 0 billable units', async () => {
      const { service } = await build({ unitIds: [] });
      const [item] = await service.getReadiness({});
      expect(item.billableUnits).toBe(0);
      expect(item.reasons).toEqual([]);
      expect(item.status).toBe(BillingReadinessStatus.READY);
    });
  });
});
