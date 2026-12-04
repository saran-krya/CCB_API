import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { MasterMeterSyncHandler, SubMeterSyncHandler } from './meter-sync.handlers';
import { SYSTEM_ACTOR } from '../../common/security/actor';

const ACTOR = { kind: 'user', id: 42, roleNames: [] } as never;

function setup() {
  const saved: any[] = [];
  let nextId = 7;
  // codes already held (deleted meters included): code -> the holder's id
  const heldCodes: Record<string, number> = {};
  const manager = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    save: jest.fn(async (_entity: unknown, data: any) => { if (!data.id) data.id = nextId++; saved.push(data); return data; }),
    update: jest.fn(async (_entity?: unknown, _id?: number, _data?: unknown) => undefined),
    // a code is looked up under the column it is stored in: master_meter_code or sub_meter_code
    getRepository: jest.fn((_entity?: unknown) => ({ findOne: jest.fn(async ({ where }: any) => { const code = where.masterMeterCode ?? where.subMeterCode; return heldCodes[code] !== undefined ? { id: heldCodes[code] } : null; }) })),
  };
  const events: string[] = [];
  const dataSource = { transaction: jest.fn(async (work: (m: typeof manager) => unknown) => { events.push('begin'); const result = await work(manager); events.push('commit'); return result; }) };
  const audit = { record: jest.fn(async () => { events.push('audit'); }) };
  // the real service checks list values against the LOV module; here the answer is "it is a list value" for every key sent
  const masterData = { normalise: jest.fn(async (input: Record<string, unknown>) => Object.fromEntries(Object.entries(input).filter(([k]) => ['meterType', 'meterSize', 'communicationType', 'unitOfMeasure', 'technicalDetails'].includes(k)))) };
  const duplicates = {
    findCandidates: jest.fn(async (_probe?: unknown): Promise<any[]> => []),
    assertSerialFree: jest.fn(async (..._args: unknown[]) => { events.push('serial-free'); }),
    withSerialLock: jest.fn(async (_serials: unknown, work: () => Promise<unknown>) => { events.push('lock'); const result = await work(); events.push('unlock'); return result; }),
  };
  const property = { id: 11, name: 'Tower A' };
  const masterMeterRow = { id: 21, property };
  const properties = { findOne: jest.fn(async ({ where }: any) => (where.id === 11 ? property : null)) };
  const masterRepo = { findOne: jest.fn(async ({ where }: any): Promise<any> => (where.id === 21 ? { ...masterMeterRow } : null)) };
  const subRepo = { findOne: jest.fn(async (_options?: unknown): Promise<any> => null) };
  const master = new MasterMeterSyncHandler(masterRepo as never, dataSource as never, audit as never, masterData as never, duplicates as never);
  const sub = new SubMeterSyncHandler(subRepo as never, masterRepo as never, dataSource as never, audit as never, masterData as never, duplicates as never);
  return { manager, saved, events, dataSource, audit, masterData, duplicates, property, properties, masterRepo, subRepo, master, sub, heldCodes };
}

const createdData = (ctx: ReturnType<typeof setup>) => ctx.manager.create.mock.calls[0][1] as Record<string, any>;

describe('meter sync handlers (how external meter master data enters the inventory)', () => {
  describe('creating a master meter', () => {
    it('stores it with origin EXTERNAL, the source that created it and NO property (a sync never places a master meter), then audits it as the actor', async () => {
      const ctx = setup();

      const created = await ctx.master.create({ serialNumber: ' SN-1 ', meterMake: 'Kamstrup', meterType: 'water', propertyId: 11, originSourceId: 3 }, 42, ACTOR);

      expect(created).toEqual({ id: 7 });
      expect(ctx.manager.create).toHaveBeenCalledWith(MasterMeter, expect.objectContaining({ serialNumber: ' SN-1 ', meterMake: 'Kamstrup', meterType: 'water', origin: 'EXTERNAL', originSourceId: 3, property: null }));
      // a meter whose source sent no code gets CCB's own, in its OWN code field (the register needs every meter to have one) — never in a generic one
      expect(ctx.manager.update).toHaveBeenCalledWith(MasterMeter, 7, { masterMeterCode: 'MMT-000007' });
      expect(ctx.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ moduleName: 'Meter', entityId: 7, action: 'CREATE', performedBy: 42, newValue: expect.objectContaining({ origin: 'EXTERNAL', originSourceId: 3, propertyId: null, masterMeterCode: 'MMT-000007' }) }),
        ctx.manager,
        ACTOR,
      );
    });

    it('on a scheduled run the actor is the SYSTEM: no person is credited with the meter or with its audit entry', async () => {
      const ctx = setup();

      await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3 }, undefined, SYSTEM_ACTOR);

      expect(createdData(ctx)).not.toHaveProperty('createdByUser');
      expect(createdData(ctx)).not.toHaveProperty('lastModifiedByUser');
      const [entry, , actor] = ctx.audit.record.mock.calls[0] as unknown as [{ performedBy?: number }, unknown, unknown];
      expect(entry.performedBy).toBeUndefined();
      expect(actor).toEqual({ kind: 'system' });
    });

    it('stores the serial number, DTU id, M-Bus address, make and model EXACTLY as the source sent them: no trimming, no collapsing, no re-casing', async () => {
      const ctx = setup();
      await ctx.master.create({ serialNumber: '  Sn \t 001 ', dtuId: ' dtu-A ', mBusAddress: ' 05 ', meterMake: '  Acme  ', meterModel: '', propertyId: 11, originSourceId: 3 });
      expect(createdData(ctx)).toMatchObject({ serialNumber: '  Sn \t 001 ', dtuId: ' dtu-A ', mBusAddress: ' 05 ', meterMake: '  Acme  ', meterModel: '' });
    });

    it('stores a whitespace-only identifier as "no value" (it cannot be an identifier) but keeps whitespace-only descriptive text as sent', async () => {
      const ctx = setup();
      await ctx.master.create({ serialNumber: 'S-1', dtuId: '   ', mBusAddress: '\t', meterMake: '  ', propertyId: 11, originSourceId: 3 });
      expect(createdData(ctx)).toMatchObject({ serialNumber: 'S-1', dtuId: null, mBusAddress: null, meterMake: '  ' });
    });

    it('takes nothing a source does not own: no status, no unit, no installation date, no origin of its choosing', async () => {
      const ctx = setup();

      await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3, status: 'inactive', origin: 'CCB', unitId: 5, installationDate: '2020-01-01' });

      const data = createdData(ctx);
      for (const forbidden of ['status', 'unitId', 'unit', 'installationDate']) expect(data).not.toHaveProperty(forbidden);
      expect(data.origin).toBe('EXTERNAL');
    });

    it('stores the master meter code the source sent EXACTLY as sent (MM-RIV-001 stays MM-RIV-001, spaces and all) — CCB's own code is not generated for it', async () => {
      const ctx = setup();

      await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3, masterMeterCode: ' MM-RIV-001 ' });

      expect(createdData(ctx)).toMatchObject({ masterMeterCode: ' MM-RIV-001 ' });
      // no MMT-0000NN replaces it and nothing is written after the insert: there is no other code column to fill
      expect(ctx.manager.update).not.toHaveBeenCalled();
      expect(ctx.audit.record).toHaveBeenCalledWith(expect.objectContaining({ newValue: expect.objectContaining({ masterMeterCode: ' MM-RIV-001 ' }) }), ctx.manager, undefined);
    });

    it('has no generic business code: a `businessCode` the caller passes is not a master meter field and is never stored', async () => {
      const ctx = setup();

      await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3, businessCode: 'BC-1', masterMeterCode: 'MM-RIV-001' });

      expect(createdData(ctx)).toMatchObject({ masterMeterCode: 'MM-RIV-001' });
      expect(createdData(ctx)).not.toHaveProperty('businessCode');
      expect(ctx.manager.update).not.toHaveBeenCalled();
    });

    it('refuses a master meter code another master meter already holds (deleted meters keep theirs) with a named conflict, and creates nothing', async () => {
      const ctx = setup();
      ctx.heldCodes['MM-RIV-009'] = 98;

      await expect(ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3, masterMeterCode: 'MM-RIV-009' })).rejects.toThrow(/Master meter code is already used by another master meter/);

      expect(ctx.manager.save).not.toHaveBeenCalled();
    });

    it('refuses a master meter code longer than its 50-character column, naming the field', async () => {
      const ctx = setup();

      await expect(ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3, masterMeterCode: 'M'.repeat(51) })).rejects.toThrow(/Master meter code is longer than 50/);

      expect(ctx.manager.save).not.toHaveBeenCalled();
    });

    it('a source that sent no master meter code (or only spaces) gets CCB's own code, in the master meter code field', async () => {
      const ctx = setup();

      await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3, masterMeterCode: '   ' });

      expect(ctx.manager.update).toHaveBeenCalledWith(MasterMeter, 7, { masterMeterCode: 'MMT-000007' });
    });

    it('needs a serial number, the creating source and a property that exists', async () => {
      const ctx = setup();
      await expect(ctx.master.create({ serialNumber: '  ', propertyId: 11, originSourceId: 3 })).rejects.toThrow(/Serial number is required/);
      await expect(ctx.master.create({ serialNumber: 'S', propertyId: 11 })).rejects.toThrow(/integration source/);
      expect(ctx.dataSource.transaction).not.toHaveBeenCalled();
      expect(ctx.duplicates.withSerialLock).not.toHaveBeenCalled();
    });

    it('refuses text longer than the column, naming the field', async () => {
      const ctx = setup();
      await expect(ctx.master.create({ serialNumber: 'x'.repeat(101), propertyId: 11, originSourceId: 3 })).rejects.toThrow(/Serial number is longer than 100/);
    });

    it('answers a duplicate-key race with a named 409, never as a silent "already synced" — the new normalized-serial index included', async () => {
      const ctx = setup();
      ctx.manager.save.mockRejectedValueOnce(Object.assign(new Error("Duplicate entry 'SN-1' for key 'master_meters.UQ_master_meters_serial_number'"), { code: 'ER_DUP_ENTRY' }));
      const error = await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3 }).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(ConflictException);
      expect((error as Error).message).toBe('Serial number is already used by another master meter');

      ctx.manager.save.mockRejectedValueOnce(Object.assign(new Error("Duplicate entry 'SN 1' for key 'master_meters.UQ_master_meters_serial_key'"), { code: 'ER_DUP_ENTRY' }));
      const byKey = await ctx.master.create({ serialNumber: 'sn  1', propertyId: 11, originSourceId: 3 }).catch((e: unknown) => e as Error);
      expect(byKey).toBeInstanceOf(ConflictException);
      expect((byKey as Error).message).toBe('Serial number is already used by another master meter');
    });

    describe('one serial number, one writer, across both kinds of meter', () => {
      it('takes the serial\'s lock, then checks the other table INSIDE the transaction, then writes', async () => {
        const ctx = setup();
        await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3 });

        expect(ctx.duplicates.withSerialLock).toHaveBeenCalledWith(['SN-1'], expect.any(Function));
        expect(ctx.duplicates.assertSerialFree).toHaveBeenCalledWith('master', 'SN-1', undefined, ctx.manager);
        expect(ctx.events.slice(0, 4)).toEqual(['lock', 'begin', 'serial-free', 'audit']);
        expect(ctx.events.slice(-2)).toEqual(['commit', 'unlock']); // the lock is released only AFTER the commit
      });

      it('writes nothing when a meter of the other kind already holds the serial number', async () => {
        const ctx = setup();
        ctx.duplicates.assertSerialFree.mockRejectedValueOnce(new ConflictException('Serial number "SN-1" is already used by a sub meter (SMT-000009).'));
        await expect(ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3 })).rejects.toThrow(/already used by a sub meter/);
        expect(ctx.manager.save).not.toHaveBeenCalled();
        expect(ctx.audit.record).not.toHaveBeenCalled();
      });
    });

    describe('what is written together with the meter', () => {
      it('runs the caller\'s step INSIDE the same transaction, after the meter and its audit entry, with the meter\'s id', async () => {
        const ctx = setup();
        const afterCreate = jest.fn(async (_manager: unknown, _created: { id: number }) => { ctx.events.push('mapping'); });

        await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3 }, undefined, ACTOR, { afterCreate });

        expect(afterCreate).toHaveBeenCalledWith(ctx.manager, expect.objectContaining({ id: 7 }));
        expect(ctx.events.indexOf('audit')).toBeLessThan(ctx.events.indexOf('mapping'));
        expect(ctx.events.indexOf('mapping')).toBeLessThan(ctx.events.indexOf('commit'));
      });

      it('lets a failing step abort the creation: its error comes out of the transaction, so the meter is rolled back with it', async () => {
        const ctx = setup();
        const failure = Object.assign(new Error("Duplicate entry for key 'entity_source_mappings.UQ_esm_source_external'"), { code: 'ER_DUP_ENTRY' });
        const error = await ctx.master.create({ serialNumber: 'SN-1', propertyId: 11, originSourceId: 3 }, undefined, ACTOR, { afterCreate: async () => { throw failure; } }).catch((e: unknown) => e);
        expect(error).toBe(failure); // untouched: the engine recognises a duplicate mapping by it
        expect(ctx.events).not.toContain('commit');
      });
    });
  });

  describe('creating a sub meter', () => {
    it('creates it IN STOCK under its master meter and that meter\'s property: no unit, and nothing written to any assignment', async () => {
      const ctx = setup();

      const created = await ctx.sub.create({ serialNumber: 'SM-1', masterMeterId: 21, originSourceId: 3, communicationType: 'm-bus', unitId: 5, floor: 4, customerAccountNumber: 'ACC', installationDate: '2020-01-01', status: 'inactive' }, undefined, ACTOR);

      expect(created).toEqual({ id: 7 });
      const data = createdData(ctx);
      expect(data).toMatchObject({ serialNumber: 'SM-1', communicationType: 'm-bus', origin: 'EXTERNAL', originSourceId: 3, unit: null, property: ctx.property });
      expect(data.masterMeter).toMatchObject({ id: 21 });
      for (const forbidden of ['unitId', 'floor', 'customerAccountNumber', 'installationDate', 'status', 'businessCode']) expect(data).not.toHaveProperty(forbidden);
      // the sub meter row is the only entity written: no MeterAssignment, no reading, no pointer
      expect(ctx.manager.save.mock.calls.every(([entity]) => entity === SubMeter)).toBe(true);
      expect(ctx.manager.update.mock.calls.every(([entity]) => entity === SubMeter)).toBe(true);
      expect(ctx.manager.update).toHaveBeenCalledWith(SubMeter, 7, { subMeterCode: 'SMT-000007' });
    });

    it('stores the sub meter code the source sent EXACTLY as sent, and refuses one another sub meter already holds', async () => {
      const ctx = setup();

      await ctx.sub.create({ serialNumber: 'SM-1', masterMeterId: 21, originSourceId: 3, subMeterCode: 'SM-RIV-001' }, undefined, ACTOR);

      expect(createdData(ctx)).toMatchObject({ subMeterCode: 'SM-RIV-001' });
      expect(ctx.manager.update).not.toHaveBeenCalled(); // the code the source sent is stored by the insert and stays

      const held = setup();
      held.heldCodes['SM-RIV-001'] = 55;
      await expect(held.sub.create({ serialNumber: 'SM-2', masterMeterId: 21, originSourceId: 3, subMeterCode: 'SM-RIV-001' })).rejects.toThrow(/Sub meter code is already used by another sub meter/);
      expect(held.manager.save).not.toHaveBeenCalled();
    });

    it('refuses a master meter that does not exist', async () => {
      const ctx = setup();
      await expect(ctx.sub.create({ serialNumber: 'SM-1', masterMeterId: 999, originSourceId: 3 })).rejects.toThrow(/Master meter 999 not found/);
    });

    it('checks the OTHER table for the serial number, under the lock, before it writes', async () => {
      const ctx = setup();
      await ctx.sub.create({ serialNumber: 'SM-1', masterMeterId: 21, originSourceId: 3 });
      expect(ctx.duplicates.assertSerialFree).toHaveBeenCalledWith('sub', 'SM-1', undefined, ctx.manager);
      expect(ctx.events.slice(0, 3)).toEqual(['lock', 'begin', 'serial-free']);
    });
  });

  describe('the values a source may send are checked, never turned into something they are not', () => {
    it.each([
      ['an object', { a: 1 }, 'Serial number must be text, not an object.'],
      ['a list', ['x'], 'Serial number must be text, not a list.'],
      ['true', true, 'Serial number must be text, not true/false.'],
      ['false', false, 'Serial number must be text, not true/false.'],
    ])('refuses %s for the serial number with a field-specific error, and writes nothing', async (_label, value, message) => {
      const ctx = setup();
      await expect(ctx.master.create({ serialNumber: value, propertyId: 11, originSourceId: 3 })).rejects.toThrow(message);
      expect(ctx.manager.save).not.toHaveBeenCalled();
    });

    it('names EVERY field that is wrong in one answer', async () => {
      const ctx = setup();
      const error = await ctx.master.create({ serialNumber: 'S', meterMake: { x: 1 }, meterModel: [1], dtuId: true, propertyId: 11, originSourceId: 3 }).catch((e: unknown) => e as Error);
      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as Error).message).toBe('DTU id must be text, not true/false. Make must be text, not an object. Model must be text, not a list.');
    });

    it('accepts a whole number as its digits (a numeric serial number) and refuses one that cannot be kept exactly', async () => {
      const ctx = setup();
      await ctx.master.create({ serialNumber: 12345678, propertyId: 11, originSourceId: 3 });
      expect(createdData(ctx).serialNumber).toBe('12345678');
      await expect(ctx.master.create({ serialNumber: 2 ** 60, propertyId: 11, originSourceId: 3 })).rejects.toThrow(/cannot be kept exactly/);
    });

    it('adds the list and size problems to the same answer instead of hiding them behind the first', async () => {
      const ctx = setup();
      ctx.masterData.normalise.mockRejectedValueOnce(new BadRequestException('Meter type "plasma" is not an active value of the meter type list. Add it to the list, or correct the value.'));
      const error = await ctx.master.validate({ serialNumber: { a: 1 }, meterType: 'plasma' }).catch((e: unknown) => e as Error);
      expect((error as Error).message).toBe('Serial number must be text, not an object. Meter type "plasma" is not an active value of the meter type list. Add it to the list, or correct the value.');
    });

    it('previews what a source would write without throwing: the stored form, or the reason it would be refused', async () => {
      const ctx = setup();
      expect(await ctx.master.preview({ serialNumber: ' a  b ', meterMake: 'K' })).toEqual({ values: { serialNumber: ' a  b ', meterMake: 'K' }, errors: [] });
      expect(await ctx.master.preview({ serialNumber: ['x'] })).toEqual({ values: {}, errors: ['Serial number must be text, not a list.'] });
    });
  });

  describe('updating a meter', () => {
    const existing = () => ({ id: 3, serialNumber: 'OLD', meterMake: 'Make', meterType: null, status: 'active', origin: 'CCB' });

    it('writes only the OWNED fields that changed, audits old and new values, says what it wrote, and never touches status or origin', async () => {
      const ctx = setup();
      const meter: any = existing();
      ctx.masterRepo.findOne.mockResolvedValueOnce(meter);

      const result = await ctx.master.update(3, { serialNumber: 'NEW', meterType: 'water', meterMake: 'Make', status: 'inactive', propertyId: 9, origin: 'EXTERNAL' }, 42, ACTOR);

      expect(result).toEqual({ id: 3, changed: true, changedFields: ['serialNumber', 'meterType'] });
      expect(ctx.manager.save).toHaveBeenCalledWith(MasterMeter, expect.objectContaining({ serialNumber: 'NEW', meterType: 'water' }));
      expect(meter).toMatchObject({ status: 'active', origin: 'CCB' });
      expect(meter).not.toHaveProperty('propertyId');
      expect(ctx.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ moduleName: 'Meter', entityId: 3, action: 'UPDATE', oldValue: { serialNumber: 'OLD', meterType: null }, newValue: { serialNumber: 'NEW', meterType: 'water' } }),
        ctx.manager,
        ACTOR,
      );
    });

    it('writes nothing, and says so, when the meter already holds what the source sent', async () => {
      const ctx = setup();
      ctx.masterRepo.findOne.mockResolvedValueOnce(existing());

      const result = await ctx.master.update(3, { serialNumber: 'OLD', meterMake: 'Make' });

      expect(result).toEqual({ id: 3, changed: false, changedFields: [] });
      expect(ctx.dataSource.transaction).not.toHaveBeenCalled();
      expect(ctx.audit.record).not.toHaveBeenCalled();
    });

    it('a sub meter does not own a DTU id (a master meter field)', async () => {
      const ctx = setup();
      ctx.subRepo.findOne.mockResolvedValueOnce({ id: 8, serialNumber: 'S' } as never);

      expect(await ctx.sub.update(8, { dtuId: 'D-1' })).toEqual({ id: 8, changed: false, changedFields: [] });
    });

    it('reports a meter that is not there', async () => {
      const ctx = setup();
      await expect(ctx.master.update(404, { serialNumber: 'X' })).rejects.toThrow(NotFoundException);
    });

    describe('the serial number is the meter\'s identity', () => {
      it.each([[''], ['   '], [null]])('a serial number sent blank (%p) is REFUSED and the meter keeps the one it has: nothing is written', async (blank) => {
        const ctx = setup();
        const meter: any = existing();
        ctx.masterRepo.findOne.mockResolvedValueOnce(meter);

        await expect(ctx.master.update(3, { serialNumber: blank, meterMake: 'Other' })).rejects.toThrow(/Serial number cannot be blank: the serial number CCB already holds for this meter was kept\./);

        expect(meter.serialNumber).toBe('OLD');
        expect(meter.meterMake).toBe('Make'); // not even the other field of the same record
        expect(ctx.dataSource.transaction).not.toHaveBeenCalled();
        expect(ctx.audit.record).not.toHaveBeenCalled();
      });

      it('still clears an OPTIONAL field the source sent as null, and leaves a field it did not send alone', async () => {
        const ctx = setup();
        const meter: any = existing();
        ctx.masterRepo.findOne.mockResolvedValueOnce(meter);

        const result = await ctx.master.update(3, { meterMake: null });

        expect(result).toEqual({ id: 3, changed: true, changedFields: ['meterMake'] });
        expect(meter).toMatchObject({ meterMake: null, serialNumber: 'OLD' });
      });

      it('writes descriptive text exactly as sent — a blank string is a value the source sent, not a clearing', async () => {
        const ctx = setup();
        const meter: any = existing();
        ctx.masterRepo.findOne.mockResolvedValueOnce(meter);

        const result = await ctx.master.update(3, { meterMake: '  ' });

        expect(result).toEqual({ id: 3, changed: true, changedFields: ['meterMake'] });
        expect(meter).toMatchObject({ meterMake: '  ', serialNumber: 'OLD' });
      });

      it('refuses a serial number a meter of EITHER kind already holds, under the lock, and writes nothing', async () => {
        const ctx = setup();
        const meter: any = existing();
        ctx.masterRepo.findOne.mockResolvedValueOnce(meter);
        ctx.duplicates.assertSerialFree.mockRejectedValueOnce(new ConflictException('Serial number "TAKEN" is already used by a sub meter (SMT-000009).'));

        await expect(ctx.master.update(3, { serialNumber: 'TAKEN' })).rejects.toThrow(/already used by a sub meter/);

        expect(ctx.duplicates.withSerialLock).toHaveBeenCalledWith(['TAKEN'], expect.any(Function));
        expect(ctx.duplicates.assertSerialFree).toHaveBeenCalledWith('master', 'TAKEN', 3, ctx.manager);
        expect(ctx.manager.save).not.toHaveBeenCalled();
        expect(ctx.audit.record).not.toHaveBeenCalled();
      });

      it('does not take a lock or look for a collision when the serial number is not what changes', async () => {
        const ctx = setup();
        ctx.masterRepo.findOne.mockResolvedValueOnce(existing());
        await ctx.master.update(3, { serialNumber: 'OLD', meterMake: 'New make' });
        expect(ctx.duplicates.assertSerialFree).not.toHaveBeenCalled();
        expect(ctx.duplicates.withSerialLock).toHaveBeenCalledWith([null], expect.any(Function));
      });

      it('compares a sub meter\'s new serial number as a sub meter', async () => {
        const ctx = setup();
        ctx.subRepo.findOne.mockResolvedValueOnce({ id: 8, serialNumber: 'S' } as never);
        await ctx.sub.update(8, { serialNumber: 's-2' });
        expect(ctx.duplicates.assertSerialFree).toHaveBeenCalledWith('sub', 's-2', 8, ctx.manager);
      });
    });

    it('refuses a value of the wrong type on an update too, with the field named', async () => {
      const ctx = setup();
      ctx.masterRepo.findOne.mockResolvedValueOnce(existing());
      await expect(ctx.master.update(3, { meterMake: { brand: 'x' } })).rejects.toThrow('Make must be text, not an object.');
      expect(ctx.dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('is the meter still there, and what does it hold', () => {
    it('answers whether a meter exists (a deleted one does not)', async () => {
      const ctx = setup();
      ctx.masterRepo.findOne.mockResolvedValueOnce({ id: 21 });
      expect(await ctx.master.exists(21)).toBe(true);
      ctx.masterRepo.findOne.mockResolvedValueOnce(null);
      expect(await ctx.master.exists(22)).toBe(false);
      ctx.subRepo.findOne.mockResolvedValueOnce(null);
      expect(await ctx.sub.exists(5)).toBe(false);
    });

    it('lists the current values of the fields a source may own, for the comparison a link shows', async () => {
      const ctx = setup();
      ctx.masterRepo.findOne.mockResolvedValueOnce({ id: 21, serialNumber: 'S', meterMake: 'M', status: 'active', property: { id: 1 } });
      const current = await ctx.master.currentValues(21);
      expect(current).toMatchObject({ serialNumber: 'S', meterMake: 'M', dtuId: null, meterType: null });
      expect(current).not.toHaveProperty('status');
      ctx.masterRepo.findOne.mockResolvedValueOnce(null);
      expect(await ctx.master.currentValues(404)).toBeNull();
    });
  });

  it('asks the duplicate probe about its own kind of meter, under its own parent, by the serial number\'s canonical form', async () => {
    const ctx = setup();
    await ctx.master.findDuplicateCandidates({ serialNumber: ' S  1 ', dtuId: 'D', mBusAddress: '5' }, 11);
    await ctx.sub.findDuplicateCandidates({ serialNumber: 'S', mBusAddress: '2' }, 21);
    expect(ctx.duplicates.findCandidates).toHaveBeenNthCalledWith(1, { kind: 'master', serialNumber: 'S 1', dtuId: 'D', mBusAddress: '5', propertyId: 11 });
    expect(ctx.duplicates.findCandidates).toHaveBeenNthCalledWith(2, { kind: 'sub', serialNumber: 'S', mBusAddress: '2', masterMeterId: 21 });
  });
});
