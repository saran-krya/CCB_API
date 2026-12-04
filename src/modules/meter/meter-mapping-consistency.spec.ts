import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MeterService } from './meter.service';
import { MeterAssignmentService } from './meter-assignment.service';
import { MeterDuplicateService } from './meter-duplicate.service';
import { ReadingReevaluationService } from '../reading-source/reading-reevaluation.service';
import { MeterMasterDataService } from './meter-master-data.service';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { AttributeService } from '../attribute/attribute.service';
import { AuditService } from '../../audit/audit.service';
import { CustomerService } from '../customer/customer.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';

// A sub meter, the master meter above it and the unit it measures belong to ONE property, and a unit holds at most one meter. Before this
// check the API accepted a unit of another property (its readings then landed on the wrong estate) and answered a second meter on the same
// unit with the database index's generic "same unique value" text. The rules live in meter-mapping.rules.ts / MeterAssignmentService (their
// own specs); this suite proves MeterService applies them, in ONE transaction with the meter row, and writes nothing when a rule refuses.
describe('MeterService sub-meter mapping consistency', () => {
  const TOWER_A = { id: 1, name: 'Tower A' };
  const TOWER_B = { id: 2, name: 'Tower B' };

  let service: MeterService;
  let subMeters: { findOne: jest.Mock };
  let masterMeters: { findOne: jest.Mock };
  let properties: { findOne: jest.Mock };
  let units: { findOne: jest.Mock };
  let manager: { create: jest.Mock; save: jest.Mock; update: jest.Mock };
  let transaction: jest.Mock;
  let meterAssignments: { assertFreeForNewMeter: jest.Mock; openForNewMeter: jest.Mock; remap: jest.Mock; currentBySubMeterIds: jest.Mock };
  let audit: { record: jest.Mock };
  let rolesHaveAction: jest.Mock;

  const create = (overrides: Record<string, unknown> = {}) =>
    service.createSubMeter({ propertyId: 1, masterMeterId: 10, serialNumber: 'SN-1', ...overrides } as never, 7);

  beforeEach(async () => {
    subMeters = { findOne: jest.fn() };
    masterMeters = { findOne: jest.fn().mockResolvedValue({ id: 10, masterMeterCode: 'MMT-10', property: TOWER_A }) };
    properties = { findOne: jest.fn().mockResolvedValue(TOWER_A) };
    units = { findOne: jest.fn().mockResolvedValue({ id: 101, unitNumber: '101', property: TOWER_A }) };
    manager = {
      create: jest.fn((_type: unknown, data: object) => ({ ...data })),
      save: jest.fn(async (_type: unknown, entity: object) => ({ id: 900, ...entity })),
      update: jest.fn().mockResolvedValue(undefined),
    };
    transaction = jest.fn((work: (m: unknown) => unknown) => work(manager));
    meterAssignments = {
      assertFreeForNewMeter: jest.fn().mockResolvedValue(undefined),
      openForNewMeter: jest.fn().mockResolvedValue(undefined),
      remap: jest.fn().mockResolvedValue(undefined),
      currentBySubMeterIds: jest.fn().mockResolvedValue(new Map()),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    rolesHaveAction = jest.fn().mockResolvedValue(true);

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeterService,
        { provide: getRepositoryToken(MasterMeter), useValue: masterMeters },
        { provide: getRepositoryToken(SubMeter), useValue: subMeters },
        { provide: getRepositoryToken(Community), useValue: {} },
        { provide: getRepositoryToken(Property), useValue: properties },
        { provide: getRepositoryToken(Unit), useValue: units },
        { provide: getRepositoryToken(User), useValue: {} },
        { provide: getRepositoryToken(MeterReading), useValue: {} },
        { provide: AttributeService, useValue: {} },
        { provide: AuditService, useValue: audit },
        { provide: CustomerService, useValue: {} },
        { provide: DataSource, useValue: { transaction } },
        { provide: RolePermissionsService, useValue: { rolesHaveAction } },
        { provide: MeterAssignmentService, useValue: meterAssignments },
        { provide: MeterMasterDataService, useValue: { normalise: jest.fn(async () => ({})) } },
        // the serial lock and the cross-kind check are not what this spec is about: the lock just runs the work, the check finds nothing
        { provide: MeterDuplicateService, useValue: { withSerialLock: jest.fn(async (_serials: unknown, work: () => Promise<unknown>) => work()), assertSerialFree: jest.fn(async () => undefined) } },
        { provide: ReadingReevaluationService, useValue: { reevaluate: jest.fn().mockResolvedValue([]) } },
      ],
    }).compile();
    service = moduleRef.get(MeterService);
    jest.spyOn(service, 'findOneSubMeter').mockResolvedValue({ id: 900 } as never);
  });

  describe('createSubMeter', () => {
    it('registers the meter in stock — one transaction, no unit, NO assignment — and writes the audit row', async () => {
      await expect(create()).resolves.toBeDefined();

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledWith(SubMeter, expect.objectContaining({ serialNumber: 'SN-1', unit: null }));
      expect(meterAssignments.assertFreeForNewMeter).not.toHaveBeenCalled();
      expect(meterAssignments.openForNewMeter).not.toHaveBeenCalled();
      expect(units.findOne).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ entityId: 900, action: 'CREATE' }), manager);
    });

    it('answers a serial number that is already used with its own message, not the generic duplicate conflict', async () => {
      manager.save.mockRejectedValue(Object.assign(new Error("Duplicate entry 'SN-1' for key 'sub_meters.UQ_sub_meters_serial_number'"), { code: 'ER_DUP_ENTRY' }));

      const error = await create().catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('Serial Number is already used by another Sub Meter');
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses a master meter that belongs to another property, naming both, before anything is written', async () => {
      masterMeters.findOne.mockResolvedValue({ id: 10, masterMeterCode: 'MMT-10', property: TOWER_B });

      const error = await create().catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe(
        'Master meter MMT-10 belongs to property "Tower B", not "Tower A" — a sub meter must be registered on the same property as its master meter',
      );
      expect(transaction).not.toHaveBeenCalled();
    });

    // A unit can no longer be part of a registration (CreateSubMeterDto refuses one — see meter-registration.dto.spec.ts); the unit rules (same property, one meter per
    // unit) now apply only where a meter is put on a unit: the Meter Assignment workflow and updateSubMeter below.
  });

  describe('updateSubMeter — changing the unit', () => {
    const EXISTING = () => ({ id: 55, serialNumber: 'SN-55', unit: null as unknown, masterMeter: { id: 10 }, property: TOWER_A });
    const update = (dto: Record<string, unknown>) => service.updateSubMeter(55, dto as never, 7, [3]);

    beforeEach(() => {
      subMeters.findOne.mockResolvedValue(EXISTING());
      units.findOne.mockResolvedValue({ id: 42, unitNumber: '42', property: TOWER_A });
    });

    it('hands the new unit to the assignment history inside the transaction, then saves the meter pointing at it', async () => {
      await expect(update({ unitId: 42 })).resolves.toBeDefined();

      expect(meterAssignments.remap).toHaveBeenCalledWith(manager, expect.objectContaining({ id: 55 }), expect.objectContaining({ id: 42 }), 7);
      expect(manager.save).toHaveBeenCalledWith(SubMeter, expect.objectContaining({ id: 55, unit: expect.objectContaining({ id: 42 }) }));
    });

    it('null takes the meter off its unit through the history too', async () => {
      await expect(update({ unitId: null })).resolves.toBeDefined();

      expect(meterAssignments.remap).toHaveBeenCalledWith(manager, expect.anything(), null, 7);
      expect(units.findOne).not.toHaveBeenCalled();
      expect(manager.save).toHaveBeenCalledWith(SubMeter, expect.objectContaining({ unit: null }));
    });

    it('an unknown unit is a 400 and nothing is written', async () => {
      units.findOne.mockResolvedValue(null);

      const error = await update({ unitId: 999 }).catch((e) => e);

      expect(error).toBeInstanceOf(BadRequestException);
      expect(error.message).toBe('Unit 999 not found');
      expect(meterAssignments.remap).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('a rule refusing the move (unit of another property / held by another meter) stops the save', async () => {
      meterAssignments.remap.mockRejectedValue(new ConflictException('Unit 42 already has meter SMT-8 mapped to it — unmap that meter first, or choose another unit.'));

      const error = await update({ unitId: 42 }).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('a request that does not mention the unit never touches the assignment history', async () => {
      await expect(service.updateSubMeter(55, { floor: 3 } as never, 7, [3])).resolves.toBeDefined();

      expect(meterAssignments.remap).not.toHaveBeenCalled();
      expect(manager.save).toHaveBeenCalledTimes(1);
    });
  });
});
