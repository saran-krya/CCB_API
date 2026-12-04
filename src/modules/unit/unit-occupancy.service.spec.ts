import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { MASTER_DATA_AUDIT_ACTION } from '../../audit/audit.constants';
import { Actor } from '../../common/security/actor';
import { OWNABLE_FIELDS_BY_ENTITY } from '../integration/integration.constants';
import { MappedEntityType } from '../integration/entities/entity-source-mapping.entity';
import { OccupancyEventType, UnitOccupancyEvent } from './entities/unit-occupancy-event.entity';
import { OccupancyStatus, Unit, UnitStatus } from './entities/unit.entity';
import { UnitOccupancyService } from './unit-occupancy.service';

const ACTOR: Actor = { kind: 'user', id: 7, roleNames: ['Estate Manager'] };
const NOW = new Date('2026-11-29T10:00:00.000Z');

/** The service over a fake transaction: a unit store, an event store, a customer-link check and the audit trail. */
function setup(unit: Partial<Unit> | null = { id: 1, status: UnitStatus.ACTIVE, occupancyStatus: OccupancyStatus.UNKNOWN }, linkedCustomers: number[] = []) {
  const units = new Map<number, any>();
  if (unit) units.set(1, { ...unit });
  const events: any[] = [];
  const lockRequests: unknown[] = [];
  const manager = {
    getRepository: (entity: unknown) => {
      if (entity === Unit) {
        return {
          findOne: jest.fn(async ({ where: { id }, lock }: any) => { lockRequests.push(lock); return units.get(id) ?? null; }),
          update: jest.fn(async ({ id }: { id: number }, patch: Record<string, unknown>) => { Object.assign(units.get(id), patch); }),
        };
      }
      if (entity === UnitOccupancyEvent) {
        return {
          create: jest.fn((partial: any) => ({ ...partial })),
          save: jest.fn(async (event: any) => { const saved = { ...event, id: events.length + 1 }; events.push(saved); return saved; }),
        };
      }
      throw new Error('unexpected repository');
    },
    query: jest.fn(async (_sql: string, params: unknown[]) => (linkedCustomers.includes(Number(params[0])) ? [{ id: params[0] }] : [])),
  };
  const dataSource = {
    transaction: jest.fn(async (work: (m: typeof manager) => Promise<unknown>) => work(manager)),
    // the history query that reads the saved event back with names
    query: jest.fn(async (_sql: string, params: unknown[]) =>
      events
        .filter((e) => (params.length > 1 ? e.id === params[1] : true))
        .map((e) => ({
          id: e.id, unit_id: 1, event_type: e.eventType, effective_date: e.effectiveDate, customer_id: e.customer?.id ?? null, customer_name: null,
          previous_status: e.previousStatus, new_status: e.newStatus, notes: e.notes, confirmed_by_id: e.confirmedByUser?.id ?? null, first_name: 'Ravi', last_name: 'Kumar', confirmed_at: e.confirmedAt,
        })),
    ),
  };
  const audit = { record: jest.fn(async () => undefined) };
  const service = new UnitOccupancyService(null as never, dataSource as never, audit as never);
  return { service, units, events, audit, manager, dataSource, lockRequests };
}

const confirm = (over: Record<string, unknown> = {}) => ({ confirmed: true, effectiveDate: '2026-11-28', ...over }) as never;

describe('UnitOccupancyService — the ONLY thing that makes a unit occupied or vacant', () => {
  describe('move-in', () => {
    it('makes an unknown unit OCCUPIED, records who confirmed it and when, and audits it in the same transaction', async () => {
      const t = setup();

      const event = await t.service.moveIn(1, confirm({ notes: ' Keys handed over ' }), ACTOR, NOW);

      expect(t.units.get(1).occupancyStatus).toBe(OccupancyStatus.OCCUPIED);
      expect(event).toMatchObject({
        eventType: OccupancyEventType.MOVE_IN,
        effectiveDate: '2026-11-28',
        previousStatus: OccupancyStatus.UNKNOWN,
        newStatus: OccupancyStatus.OCCUPIED,
        notes: 'Keys handed over',
        confirmedById: 7,
        confirmedByName: 'Ravi Kumar',
        confirmedAt: NOW.toISOString(),
      });
      expect(t.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ moduleName: 'units', entityId: 1, action: MASTER_DATA_AUDIT_ACTION.MOVE_IN, oldValue: { occupancyStatus: 'unknown' }, newValue: expect.objectContaining({ occupancyStatus: 'occupied', effectiveDate: '2026-11-28', eventId: 1 }), performedBy: 7 }),
        t.manager, // the audit row commits with the change, or neither does
        ACTOR,
      );
    });

    it('also makes a vacant unit occupied', async () => {
      const t = setup({ id: 1, status: UnitStatus.ACTIVE, occupancyStatus: OccupancyStatus.VACANT });
      expect(await t.service.moveIn(1, confirm(), ACTOR, NOW)).toMatchObject({ previousStatus: 'vacant', newStatus: 'occupied' });
    });

    it('locks the unit row while it decides, so two people confirming at once cannot both write', async () => {
      const t = setup();
      await t.service.moveIn(1, confirm(), ACTOR, NOW);
      expect(t.lockRequests).toEqual([{ mode: 'pessimistic_write' }]);
    });

    it('is refused for a unit that is already occupied (confirm the move-out first)', async () => {
      const t = setup({ id: 1, status: UnitStatus.ACTIVE, occupancyStatus: OccupancyStatus.OCCUPIED });
      await expect(t.service.moveIn(1, confirm(), ACTOR, NOW)).rejects.toThrow(ConflictException);
      await expect(t.service.moveIn(1, confirm(), ACTOR, NOW)).rejects.toThrow(/already occupied/);
      expect(t.events).toHaveLength(0);
      expect(t.audit.record).not.toHaveBeenCalled();
    });

    it.each([UnitStatus.INACTIVE, UnitStatus.ARCHIVED])('is refused for a %s unit — only an active unit can be occupied', async (status) => {
      const t = setup({ id: 1, status, occupancyStatus: OccupancyStatus.UNKNOWN });
      await expect(t.service.moveIn(1, confirm(), ACTOR, NOW)).rejects.toThrow(new RegExp(`A ${status} unit cannot be moved into`));
      expect(t.units.get(1).occupancyStatus).toBe(OccupancyStatus.UNKNOWN);
    });
  });

  describe('move-out', () => {
    it('makes an occupied unit VACANT', async () => {
      const t = setup({ id: 1, status: UnitStatus.ACTIVE, occupancyStatus: OccupancyStatus.OCCUPIED });
      expect(await t.service.moveOut(1, confirm(), ACTOR, NOW)).toMatchObject({ eventType: OccupancyEventType.MOVE_OUT, previousStatus: 'occupied', newStatus: 'vacant' });
      expect(t.units.get(1).occupancyStatus).toBe(OccupancyStatus.VACANT);
      expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: MASTER_DATA_AUDIT_ACTION.MOVE_OUT }), t.manager, ACTOR);
    });

    it('lets a person who checked confirm that an UNKNOWN unit is vacant', async () => {
      const t = setup();
      expect(await t.service.moveOut(1, confirm(), ACTOR, NOW)).toMatchObject({ previousStatus: 'unknown', newStatus: 'vacant' });
    });

    it('is refused for a unit that is already vacant', async () => {
      const t = setup({ id: 1, status: UnitStatus.ACTIVE, occupancyStatus: OccupancyStatus.VACANT });
      await expect(t.service.moveOut(1, confirm(), ACTOR, NOW)).rejects.toThrow('This unit is already vacant.');
    });

    it('is allowed for an archived unit (the people may well have left a unit that was archived)', async () => {
      const t = setup({ id: 1, status: UnitStatus.ARCHIVED, occupancyStatus: OccupancyStatus.OCCUPIED });
      await expect(t.service.moveOut(1, confirm(), ACTOR, NOW)).resolves.toMatchObject({ newStatus: 'vacant' });
    });
  });

  describe('the confirmation itself', () => {
    it('must be the explicit literal true — anything else changes nothing', async () => {
      const t = setup();
      await expect(t.service.moveIn(1, confirm({ confirmed: false }), ACTOR, NOW)).rejects.toThrow(BadRequestException);
      await expect(t.service.moveIn(1, confirm({ confirmed: 'yes' }), ACTOR, NOW)).rejects.toThrow(/Confirm the move to continue/);
      await expect(t.service.moveOut(1, confirm({ confirmed: undefined }), ACTOR, NOW)).rejects.toThrow(BadRequestException);
      expect(t.dataSource.transaction).not.toHaveBeenCalled();
      expect(t.units.get(1).occupancyStatus).toBe(OccupancyStatus.UNKNOWN);
    });

    it('cannot be dated in the future, but may be dated today or in the past', async () => {
      const t = setup();
      await expect(t.service.moveIn(1, confirm({ effectiveDate: '2026-12-01' }), ACTOR, NOW)).rejects.toThrow('The date of a confirmed move cannot be in the future.');
      await expect(t.service.moveIn(1, confirm({ effectiveDate: '2026-11-29' }), ACTOR, NOW)).resolves.toBeDefined();
    });

    it('reports an unknown unit as not found', async () => {
      const t = setup(null);
      await expect(t.service.moveIn(1, confirm(), ACTOR, NOW)).rejects.toThrow(NotFoundException);
    });
  });

  describe('a named customer', () => {
    it('is recorded when the customer is already linked to the unit', async () => {
      const t = setup(undefined, [12]);
      expect(await t.service.moveIn(1, confirm({ customerId: 12 }), ACTOR, NOW)).toMatchObject({ customerId: 12 });
    });

    it('is refused when the customer is not linked to the unit — naming one never creates the link', async () => {
      const t = setup(undefined, [12]);
      await expect(t.service.moveIn(1, confirm({ customerId: 99 }), ACTOR, NOW)).rejects.toThrow(/not linked to this unit/);
      expect(t.units.get(1).occupancyStatus).toBe(OccupancyStatus.UNKNOWN);
      expect(t.events).toHaveLength(0);
    });

    it('is optional: a move-in without one is a move-in', async () => {
      const t = setup();
      expect(await t.service.moveIn(1, confirm(), ACTOR, NOW)).toMatchObject({ customerId: null });
    });
  });

  describe('what must NEVER change a unit’s occupancy', () => {
    it('a master-data sync cannot own it: occupancy, status, tenant and owner are not among the fields a source may carry', () => {
      const owned = OWNABLE_FIELDS_BY_ENTITY[MappedEntityType.UNIT];
      for (const field of ['occupancyStatus', 'status', 'statusSource', 'tenantId', 'ownerId', 'monthlyRent', 'handoverDate']) expect(owned).not.toContain(field);
      // a source's own unit code IS ownable (stored exactly as sent) — it says nothing about occupancy; there is no generic business code
      expect(owned).toContain('unitCode');
      expect(owned).not.toContain('businessCode');
    });

    it('the events are only ever added: the service has no way to edit or delete one', () => {
      const methods = Object.getOwnPropertyNames(UnitOccupancyService.prototype).filter((name) => name !== 'constructor');
      expect(methods.sort()).toEqual(['confirm', 'history', 'moveIn', 'moveOut']);
    });
  });
});
