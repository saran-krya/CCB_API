import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MeterService } from './meter.service';
import { MeterAssignmentService } from './meter-assignment.service';
import { MeterDuplicateService } from './meter-duplicate.service';
import { ReadingReevaluationService } from '../reading-source/reading-reevaluation.service';
import { MeterMasterDataService } from './meter-master-data.service';
import { MeterStatus } from './entities/meter-status.enum';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { AttributeService } from '../attribute/attribute.service';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION } from '../../audit/audit.constants';
import { CustomerService } from '../customer/customer.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';

// A sub meter is deactivated like a master meter: only while nothing depends on it, and with a recorded reason. A meter that is assigned to a unit or commissioned is refused —
// the assignment workflow (take off / replace) is the way out, so no assignment, final reading or reading history is ever bypassed. These tests drive MeterService.setSubMeterStatus
// against a mocked transaction: what the status route lets through, what it refuses, and what it writes.
describe('MeterService.setSubMeterStatus', () => {
  let service: MeterService;
  let transaction: jest.Mock;
  let lockQuery: { setLock: jest.Mock; where: jest.Mock; getOne: jest.Mock };
  let installationQuery: { leftJoin: jest.Mock; select: jest.Mock; addSelect: jest.Mock; where: jest.Mock; getRawOne: jest.Mock };
  let manager: { createQueryBuilder: jest.Mock; getRepository: jest.Mock; save: jest.Mock };
  let audit: { record: jest.Mock };

  const stockMeter = (status: MeterStatus = MeterStatus.ACTIVE) => ({ id: 5, status });
  const standing = (installed: boolean, commissioned: boolean, unitNumber: string | null) =>
    installationQuery.getRawOne.mockResolvedValue({ unitNumber, installed: installed ? '1' : '0', commissioned: commissioned ? '1' : '0' });

  beforeEach(async () => {
    lockQuery = { setLock: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(stockMeter()) };
    installationQuery = {
      leftJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue({ unitNumber: null, installed: '0', commissioned: '0' }),
    };
    manager = {
      createQueryBuilder: jest.fn(() => lockQuery),
      getRepository: jest.fn(() => ({ createQueryBuilder: jest.fn(() => installationQuery) })),
      save: jest.fn(async (_type: unknown, entity: object) => entity),
    };
    transaction = jest.fn((work: (m: unknown) => unknown) => work(manager));
    audit = { record: jest.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeterService,
        { provide: getRepositoryToken(MasterMeter), useValue: {} },
        { provide: getRepositoryToken(SubMeter), useValue: {} },
        { provide: getRepositoryToken(Community), useValue: {} },
        { provide: getRepositoryToken(Property), useValue: {} },
        { provide: getRepositoryToken(Unit), useValue: {} },
        { provide: getRepositoryToken(User), useValue: {} },
        { provide: getRepositoryToken(MeterReading), useValue: {} },
        { provide: AttributeService, useValue: {} },
        { provide: AuditService, useValue: audit },
        { provide: CustomerService, useValue: {} },
        { provide: DataSource, useValue: { transaction } },
        { provide: RolePermissionsService, useValue: {} },
        { provide: MeterAssignmentService, useValue: {} },
        { provide: MeterMasterDataService, useValue: { normalise: jest.fn(async () => ({})) } },
        { provide: MeterDuplicateService, useValue: {} },
        { provide: ReadingReevaluationService, useValue: { reevaluate: jest.fn().mockResolvedValue([]) } },
      ],
    }).compile();
    service = moduleRef.get(MeterService);
    jest.spyOn(service, 'findOneSubMeter').mockResolvedValue({ id: 5 } as never);
  });

  describe('deactivating', () => {
    it('deactivates a meter that is in stock, keeping the reason in the audit entry', async () => {
      await expect(service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason: '  Faulty M-Bus module  ' }, 7)).resolves.toBeDefined();

      expect(manager.save).toHaveBeenCalledWith(SubMeter, expect.objectContaining({ id: 5, status: MeterStatus.INACTIVE }));
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          entityId: 5,
          action: AUDIT_ACTION.DEACTIVATE,
          oldValue: { status: MeterStatus.ACTIVE },
          newValue: { status: MeterStatus.INACTIVE, reason: 'Faulty M-Bus module' },
          performedBy: 7,
        }),
        manager,
      );
    });

    it('needs a reason — a missing or blank one is refused before anything is read or written', async () => {
      for (const reason of [undefined, '', '   ']) {
        const error = await service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason }, 7).catch((e) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        expect(error.message).toBe('A reason is required to deactivate a sub meter.');
      }
      expect(transaction).not.toHaveBeenCalled();
    });

    it('refuses a meter that is assigned to a unit (409), naming the unit and the workflow, and writes nothing', async () => {
      standing(true, false, '101');

      const error = await service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason: 'No longer needed' }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('assigned to unit 101');
      expect(error.message).toContain('Meter Unassignment');
      expect(manager.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses an installed and commissioned meter (409): taking it off or replacing it is the way out', async () => {
      standing(true, true, '101');

      const error = await service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason: 'No longer needed' }, 7).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.message).toContain('installed and commissioned on unit 101');
      expect(error.message).toContain('Meter Replacement');
      expect(manager.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('reads the lock first: the meter row is locked before the unit state is read', async () => {
      await service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason: 'Retired' }, 7);

      expect(lockQuery.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(lockQuery.setLock.mock.invocationCallOrder[0]).toBeLessThan(installationQuery.getRawOne.mock.invocationCallOrder[0]);
    });

    it('a meter that does not exist is a 404', async () => {
      lockQuery.getOne.mockResolvedValue(null);

      await expect(service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason: 'Retired' }, 7)).rejects.toBeInstanceOf(NotFoundException);
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('a meter that is already inactive is left as it is, with no second audit entry', async () => {
      lockQuery.getOne.mockResolvedValue(stockMeter(MeterStatus.INACTIVE));

      await expect(service.setSubMeterStatus(5, { status: MeterStatus.INACTIVE, reason: 'Retired' }, 7)).resolves.toBeDefined();

      expect(manager.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });
  });

  describe('activating', () => {
    it('activates an inactive meter directly — no reason, no unit check — and audits it', async () => {
      lockQuery.getOne.mockResolvedValue(stockMeter(MeterStatus.INACTIVE));

      await expect(service.setSubMeterStatus(5, { status: MeterStatus.ACTIVE }, 7)).resolves.toBeDefined();

      expect(installationQuery.getRawOne).not.toHaveBeenCalled();
      expect(manager.save).toHaveBeenCalledWith(SubMeter, expect.objectContaining({ id: 5, status: MeterStatus.ACTIVE }));
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 5, action: AUDIT_ACTION.ACTIVATE, newValue: { status: MeterStatus.ACTIVE } }),
        manager,
      );
    });
  });
});
