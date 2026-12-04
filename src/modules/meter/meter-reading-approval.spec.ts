import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { MeterService } from './meter.service';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { Bill } from '../billing-management/entities/bill.entity';
import { MeterReading, ReadingApprovalStatus } from '../sftp/entities/meter-reading.entity';
import { AttributeService } from '../attribute/attribute.service';
import { AuditService } from '../../audit/audit.service';
import { CustomerService } from '../customer/customer.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { MeterAssignmentService } from './meter-assignment.service';
import { MeterDuplicateService } from './meter-duplicate.service';
import { ReadingReevaluationService } from '../reading-source/reading-reevaluation.service';
import { MeterMasterDataService } from './meter-master-data.service';

// Isolated unit tests for MeterService's review of readings (approve / revoke / reject / correct): every dependency mocked, no real database connection. They pin the
// persisted transitions, the review trail, and the safeguards: a rejected reading is never approved directly, a billed reading is never revoked / rejected / corrected,
// a reading already in the state asked for is never rewritten, and the decision is made from the row locked INSIDE the transaction. (The real row lock and a real
// simultaneous double-submit are exercised against MySQL, not here.) The transition table itself has its own spec: meter-reading-review.rules.spec.ts.
describe('MeterService — review of readings', () => {
  let service: MeterService;
  let usersRepo: { findOne: jest.Mock };
  let auditService: { record: jest.Mock };
  let reevaluation: { reevaluate: jest.Mock; reevaluateInside: jest.Mock };
  let manager: { find: jest.Mock; save: jest.Mock; createQueryBuilder: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let linkRows: Array<{ id: number; unitId: number | null }>;
  let billRows: Array<Record<string, unknown>>;
  let billQueryCalls: Array<[string, unknown[]]>;

  const APPROVED_READING = {
    id: 101,
    meterId: 'SMT-TEST-001',
    readingDate: '2026-09-20',
    readingValue: '100.0000',
    approvalStatus: ReadingApprovalStatus.APPROVED,
    approvedAt: new Date('2026-09-20T00:00:00.000Z'),
    approvedBy: 'SYSTEM',
  } as MeterReading;

  const PENDING_READING = {
    id: 102,
    meterId: 'SMT-TEST-002',
    readingDate: '2026-09-20',
    readingValue: '100.0000',
    approvalStatus: ReadingApprovalStatus.PENDING,
    approvedAt: null,
    approvedBy: null,
  } as unknown as MeterReading;

  const REJECTED_READING = {
    ...PENDING_READING,
    id: 103,
    approvalStatus: ReadingApprovalStatus.REJECTED,
    reviewNote: 'Meter was under test',
  } as unknown as MeterReading;

  /** A query builder whose every method returns itself, records the call, and answers `getRawMany` with the given rows. */
  const chain = (rows: unknown[], calls?: Array<[string, unknown[]]>) => {
    const proxy: Record<string, unknown> = new Proxy(
      {},
      {
        get: (_t, prop: string) => (prop === 'getRawMany' ? async () => rows : (...args: unknown[]) => { calls?.push([prop, args]); return proxy; }),
      },
    );
    return proxy;
  };

  /** What the locking read returns (and the unit link each reading has: unit 5 unless the test says otherwise). */
  const lockRows = (...readings: MeterReading[]) => {
    manager.find.mockResolvedValue(readings.map((r) => ({ ...r })));
    linkRows = readings.map((r) => ({ id: r.id, unitId: 5 }));
  };

  const BILL_ON_UNIT_5 = { billId: 9, billReference: 'BILL-0009', billStatus: 'issued', unitId: 5, periodStart: '2026-09-01', periodEnd: '2026-09-30' };

  beforeEach(async () => {
    usersRepo = { findOne: jest.fn().mockResolvedValue({ id: 7, firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com' }) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };
    reevaluation = { reevaluate: jest.fn().mockResolvedValue([]), reevaluateInside: jest.fn().mockResolvedValue([]) };
    linkRows = [];
    billRows = [];
    billQueryCalls = [];
    manager = {
      find: jest.fn(),
      save: jest.fn().mockImplementation((_entity, data) => Promise.resolve(data)),
      createQueryBuilder: jest.fn((entity: unknown) => (entity === Bill ? chain(billRows, billQueryCalls) : chain(linkRows))),
    };
    dataSource = { transaction: jest.fn().mockImplementation((cb: (m: unknown) => Promise<unknown>) => cb(manager)) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MeterService,
        { provide: getRepositoryToken(MasterMeter), useValue: {} },
        { provide: getRepositoryToken(SubMeter), useValue: {} },
        { provide: getRepositoryToken(Community), useValue: {} },
        { provide: getRepositoryToken(Property), useValue: {} },
        { provide: getRepositoryToken(Unit), useValue: {} },
        { provide: getRepositoryToken(User), useValue: usersRepo },
        { provide: getRepositoryToken(MeterReading), useValue: {} },
        { provide: AttributeService, useValue: {} },
        { provide: AuditService, useValue: auditService },
        { provide: CustomerService, useValue: {} },
        { provide: DataSource, useValue: dataSource },
        { provide: RolePermissionsService, useValue: {} },
        { provide: MeterAssignmentService, useValue: {} },
        { provide: MeterMasterDataService, useValue: { normalise: jest.fn(async () => ({})) } },
        { provide: MeterDuplicateService, useValue: {} },
        { provide: ReadingReevaluationService, useValue: reevaluation },
      ],
    }).compile();

    service = moduleRef.get(MeterService);
  });

  describe('approve and revoke', () => {
    it('approve: sets APPROVED, stamps the real approver and time, and records an audit entry', async () => {
      lockRows(PENDING_READING);

      const result = await service.setReadingApproval({ readingIds: [102] }, true, 7);

      expect(result).toEqual({ updated: 1, skipped: 0, blocked: [] });
      expect(manager.save).toHaveBeenCalledWith(
        MeterReading,
        expect.objectContaining({ id: 102, approvalStatus: ReadingApprovalStatus.APPROVED, approvedBy: 'Jane Doe', approvedAt: expect.any(Date) }),
      );
      expect(auditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          moduleName: 'MeterReading',
          entityId: 102,
          action: 'APPROVE',
          performedBy: 7,
          oldValue: expect.objectContaining({ approvalStatus: ReadingApprovalStatus.PENDING }),
          newValue: expect.objectContaining({ approvalStatus: ReadingApprovalStatus.APPROVED }),
        }),
        manager,
      );
    });

    it('revoke: reverts an approval to PENDING and clears approvedAt/approvedBy (the enum has no separate "revoked" value)', async () => {
      lockRows(APPROVED_READING);

      const result = await service.setReadingApproval({ readingIds: [101] }, false, 7);

      expect(result).toEqual({ updated: 1, skipped: 0, blocked: [] });
      expect(manager.save).toHaveBeenCalledWith(
        MeterReading,
        expect.objectContaining({ id: 101, approvalStatus: ReadingApprovalStatus.PENDING, approvedAt: null, approvedBy: null }),
      );
      expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'REVOKE', entityId: 101 }), manager);
    });

    it('bulk: approves every matching row in one call, one audit entry per row', async () => {
      lockRows({ ...PENDING_READING, id: 201 } as MeterReading, { ...PENDING_READING, id: 202 } as MeterReading, { ...PENDING_READING, id: 203 } as MeterReading);

      const result = await service.setReadingApproval({ readingIds: [201, 202, 203] }, true, 7);

      expect(result).toEqual({ updated: 3, skipped: 0, blocked: [] });
      expect(manager.save).toHaveBeenCalledTimes(3);
      expect(auditService.record).toHaveBeenCalledTimes(3);
    });

    it('an id that no longer exists is skipped, never failing the whole batch', async () => {
      lockRows({ ...PENDING_READING, id: 301 } as MeterReading, { ...PENDING_READING, id: 302 } as MeterReading);

      const result = await service.setReadingApproval({ readingIds: [301, 302, 999] }, true, 7);

      expect(result).toEqual({ updated: 2, skipped: 1, blocked: [] });
    });

    it('a duplicated id in the request is handled once', async () => {
      lockRows(PENDING_READING);

      const result = await service.setReadingApproval({ readingIds: [102, 102] }, true, 7);

      expect(result).toEqual({ updated: 1, skipped: 0, blocked: [] });
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(auditService.record).toHaveBeenCalledTimes(1);
    });

    it('an empty readingIds array is a no-op, never opens a transaction', async () => {
      const result = await service.setReadingApproval({ readingIds: [] }, true, 7);

      expect(result).toEqual({ updated: 0, skipped: 0, blocked: [] });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('no actor resolved (actorId undefined) falls back to a null approvedBy rather than guessing a name', async () => {
      lockRows(PENDING_READING);

      await service.setReadingApproval({ readingIds: [102] }, true, undefined);

      expect(usersRepo.findOne).not.toHaveBeenCalled();
      expect(manager.save).toHaveBeenCalledWith(MeterReading, expect.objectContaining({ approvedBy: null }));
    });

    it('the approver falls back to the email when the user has no first/last name on file', async () => {
      usersRepo.findOne.mockResolvedValue({ id: 7, firstName: null, lastName: null, email: 'noname@example.com' });
      lockRows(PENDING_READING);

      await service.setReadingApproval({ readingIds: [102] }, true, 7);

      expect(manager.save).toHaveBeenCalledWith(MeterReading, expect.objectContaining({ approvedBy: 'noname@example.com' }));
    });
  });

  describe('what may be approved', () => {
    it('a reading with no value is blocked (correct it first), the rest of the batch still goes through', async () => {
      lockRows({ ...PENDING_READING, id: 401, readingValue: null } as MeterReading, { ...PENDING_READING, id: 402 } as MeterReading);

      const result = await service.setReadingApproval({ readingIds: [401, 402] }, true, 7);

      expect(result).toEqual({ updated: 1, skipped: 0, blocked: [{ id: 401, code: 'NO_VALUE', reason: 'The reading has no value — correct it before approving' }] });
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledWith(MeterReading, expect.objectContaining({ id: 402, approvalStatus: ReadingApprovalStatus.APPROVED }));
    });

    it('a reading linked to no unit is blocked (map its meter first): nothing could be billed from it', async () => {
      lockRows({ ...PENDING_READING, id: 403 } as MeterReading);
      linkRows = [{ id: 403, unitId: null }];

      const result = await service.setReadingApproval({ readingIds: [403] }, true, 7);

      expect(result.blocked).toEqual([
        { id: 403, code: 'NO_UNIT', reason: 'The reading is not linked to a unit — map its meter to a unit before approving' },
      ]);
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });
  });

  describe('a rejected reading', () => {
    it('can NOT be approved directly: it is refused with the way forward, and nothing is written', async () => {
      lockRows(REJECTED_READING);

      const result = await service.setReadingApproval({ readingIds: [103] }, true, 7);

      expect(result.updated).toBe(0);
      expect(result.blocked).toEqual([expect.objectContaining({ id: 103, code: 'REJECTED_NEEDS_CORRECTION', reason: expect.stringContaining('cannot be approved directly') })]);
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('is reopened (back to PENDING) only with a reason, and the audit row says REOPEN — not an approval being revoked', async () => {
      lockRows(REJECTED_READING);

      const refused = await service.setReadingApproval({ readingIds: [103] }, false, 7);
      expect(refused.blocked).toEqual([expect.objectContaining({ id: 103, code: 'REASON_REQUIRED' })]);
      expect(manager.save).not.toHaveBeenCalled();

      lockRows(REJECTED_READING);
      const reopened = await service.setReadingApproval({ readingIds: [103], note: ' The test was cancelled ' }, false, 7);

      expect(reopened).toEqual({ updated: 1, skipped: 0, blocked: [] });
      expect(manager.save).toHaveBeenCalledWith(
        MeterReading,
        expect.objectContaining({ id: 103, approvalStatus: ReadingApprovalStatus.PENDING, reviewNote: 'The test was cancelled', reviewedByUser: { id: 7 } }),
      );
      expect(auditService.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'REOPEN',
          entityId: 103,
          oldValue: expect.objectContaining({ approvalStatus: ReadingApprovalStatus.REJECTED }),
          newValue: expect.objectContaining({ approvalStatus: ReadingApprovalStatus.PENDING }),
        }),
        manager,
      );
    });

    it('becomes eligible again through an explicit CORRECTION (new value + reason), which puts it back to pending', async () => {
      lockRows({ ...REJECTED_READING, readingValue: '999.0000' } as MeterReading);

      const result = await service.correctReading(103, { value: 1212.5, reason: 'Display read 1212.5' }, 7);

      expect(result).toEqual({ id: 103, readingValue: 1212.5, originalReadingValue: 999, approvalStatus: ReadingApprovalStatus.PENDING });
      expect(auditService.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'CORRECT', entityId: 103 }), manager);
    });
  });

  describe('a decision that changes nothing is never written', () => {
    it('approving an already-approved reading keeps the ORIGINAL approver and time and adds no audit row', async () => {
      lockRows(APPROVED_READING);

      const result = await service.setReadingApproval({ readingIds: [101] }, true, 7);

      expect(result).toEqual({ updated: 0, skipped: 1, blocked: [] });
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('revoking a reading that is already pending changes nothing', async () => {
      lockRows(PENDING_READING);

      const result = await service.setReadingApproval({ readingIds: [102] }, false, 7);

      expect(result).toEqual({ updated: 0, skipped: 1, blocked: [] });
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('rejecting an already-rejected reading keeps its FIRST reviewer, time and reason, and adds no audit row', async () => {
      lockRows(REJECTED_READING);

      const result = await service.rejectReadings({ readingIds: [103], reason: 'Second reviewer, same verdict' }, 8);

      expect(result).toEqual({ updated: 0, skipped: 1, blocked: [] });
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('correcting a pending reading to the value it already holds is returned as it is (no rewrite, no audit)', async () => {
      lockRows({ ...PENDING_READING, readingValue: '1212.5000' } as MeterReading);

      const result = await service.correctReading(102, { value: 1212.5, reason: 'Display read 1212.5' }, 7);

      expect(result).toEqual({ id: 102, readingValue: 1212.5, originalReadingValue: null, approvalStatus: ReadingApprovalStatus.PENDING });
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('in a mixed batch only the readings that really change are written (one no longer exists, one is already approved)', async () => {
      lockRows({ ...APPROVED_READING, id: 501 } as MeterReading, { ...PENDING_READING, id: 502 } as MeterReading);

      const result = await service.setReadingApproval({ readingIds: [501, 502, 999] }, true, 7);

      expect(result).toEqual({ updated: 1, skipped: 2, blocked: [] });
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledWith(MeterReading, expect.objectContaining({ id: 502, approvalStatus: ReadingApprovalStatus.APPROVED }));
    });
  });

  describe('a billed reading', () => {
    beforeEach(() => {
      billRows = [BILL_ON_UNIT_5];
    });

    it('can NOT be revoked: the business error names the bill and says a billing adjustment is required; nothing is written', async () => {
      lockRows(APPROVED_READING);

      const result = await service.setReadingApproval({ readingIds: [101] }, false, 7);

      expect(result.updated).toBe(0);
      expect(result.blocked).toEqual([
        {
          id: 101,
          code: 'BILLED',
          reason: expect.stringMatching(/part of bill BILL-0009 \(2026-09-01 to 2026-09-30\).*billing adjustment is required/),
        },
      ]);
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('can NOT be rejected (the stored reading, its approval and its audit history stay exactly as they are)', async () => {
      lockRows(APPROVED_READING);

      const result = await service.rejectReadings({ readingIds: [101], reason: 'Looks wrong' }, 7);

      expect(result).toEqual({ updated: 0, skipped: 0, blocked: [expect.objectContaining({ id: 101, code: 'BILLED' })] });
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('can NOT be corrected: a 409 business error, and the value as received and the approval are untouched', async () => {
      lockRows(APPROVED_READING);

      await expect(service.correctReading(101, { value: 1212.5, reason: 'Display read 1212.5' }, 7)).rejects.toThrow(ConflictException);
      await expect(service.correctReading(101, { value: 1212.5, reason: 'Display read 1212.5' }, 7)).rejects.toThrow(/billing adjustment is required/);
      expect(manager.save).not.toHaveBeenCalled();
      expect(auditService.record).not.toHaveBeenCalled();
    });

    it('can still be APPROVED when it is pending — that only completes the review and does not touch the invoice', async () => {
      lockRows(PENDING_READING);

      const result = await service.setReadingApproval({ readingIds: [102] }, true, 7);

      expect(result).toEqual({ updated: 1, skipped: 0, blocked: [] });
    });

    it('in a mixed batch, only the reading outside any bill is changed; the billed one is reported, not silently skipped', async () => {
      billRows = [BILL_ON_UNIT_5];
      lockRows({ ...APPROVED_READING, id: 601, readingDate: '2026-09-20' } as MeterReading, { ...APPROVED_READING, id: 602, readingDate: '2026-10-05' } as MeterReading);

      const result = await service.setReadingApproval({ readingIds: [601, 602] }, false, 7);

      expect(result.updated).toBe(1);
      expect(result.blocked).toEqual([expect.objectContaining({ id: 601, code: 'BILLED' })]);
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledWith(MeterReading, expect.objectContaining({ id: 602, approvalStatus: ReadingApprovalStatus.PENDING }));
    });

    it('a reading linked to no unit cannot be in a bill (nothing is asked of the bills table for it)', async () => {
      lockRows(APPROVED_READING);
      linkRows = [{ id: 101, unitId: null }];

      const result = await service.setReadingApproval({ readingIds: [101] }, false, 7);

      expect(result.updated).toBe(1);
      expect(manager.createQueryBuilder).not.toHaveBeenCalledWith(Bill, expect.anything());
    });

    it('asks only for bills that are not cancelled (a cancelled bill no longer holds its readings)', async () => {
      billRows = [];
      lockRows(APPROVED_READING);

      await service.setReadingApproval({ readingIds: [101] }, false, 7);

      expect(billQueryCalls.some(([method, args]) => method === 'andWhere' && String(args[0]) === 'b.status <> :cancelled' && JSON.stringify(args[1]) === '{"cancelled":"cancelled"}')).toBe(true);
    });
  });

  describe('concurrency', () => {
    it('reads the state INSIDE the transaction from rows locked FOR UPDATE, in id order', async () => {
      lockRows({ ...PENDING_READING, id: 702 } as MeterReading, { ...PENDING_READING, id: 701 } as MeterReading);

      await service.setReadingApproval({ readingIds: [702, 701] }, true, 7);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.find).toHaveBeenCalledWith(
        MeterReading,
        expect.objectContaining({ where: expect.anything(), order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' } }),
      );
    });

    it('two requests for the same reading: the second one, reading after the first has committed, changes nothing and keeps the first reviewer', async () => {
      // the store the "database" holds: the first request writes into it, the second request's locked read returns whatever is there
      const store = { ...PENDING_READING } as MeterReading;
      manager.find.mockImplementation(async () => [{ ...store }]);
      manager.save.mockImplementation(async (_entity: unknown, data: MeterReading) => {
        Object.assign(store, data);
        return data;
      });
      linkRows = [{ id: 102, unitId: 5 }];

      const first = await service.setReadingApproval({ readingIds: [102], note: 'first' }, true, 7);
      usersRepo.findOne.mockResolvedValue({ id: 8, firstName: 'Omar', lastName: 'Second', email: 'omar@example.com' });
      const second = await service.setReadingApproval({ readingIds: [102], note: 'second' }, true, 8);

      expect(first).toEqual({ updated: 1, skipped: 0, blocked: [] });
      expect(second).toEqual({ updated: 0, skipped: 1, blocked: [] });
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(auditService.record).toHaveBeenCalledTimes(1);
      expect(store.approvedBy).toBe('Jane Doe');
      expect(store.reviewNote).toBe('first');
    });

    it('a rejection racing a rejection: the second one finds it rejected and keeps the first reviewer and reason', async () => {
      const store = { ...PENDING_READING } as MeterReading;
      manager.find.mockImplementation(async () => [{ ...store }]);
      manager.save.mockImplementation(async (_entity: unknown, data: MeterReading) => {
        Object.assign(store, data);
        return data;
      });
      linkRows = [{ id: 102, unitId: 5 }];

      const first = await service.rejectReadings({ readingIds: [102], reason: 'Wrong value' }, 7);
      const second = await service.rejectReadings({ readingIds: [102], reason: 'Other reason' }, 8);

      expect(first.updated).toBe(1);
      expect(second).toEqual({ updated: 0, skipped: 1, blocked: [] });
      expect(auditService.record).toHaveBeenCalledTimes(1);
      expect(store.reviewNote).toBe('Wrong value');
    });
  });

  describe('the review trail', () => {
    it('approve stamps WHO (a user reference), WHEN and the note, and the audit row carries them', async () => {
      lockRows(PENDING_READING);

      await service.setReadingApproval({ readingIds: [102], note: '  Confirmed against the site visit  ' }, true, 7);

      expect(manager.save).toHaveBeenCalledWith(
        MeterReading,
        expect.objectContaining({ reviewedByUser: { id: 7 }, reviewedAt: expect.any(Date), reviewNote: 'Confirmed against the site visit' }),
      );
      expect(auditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ newValue: expect.objectContaining({ reviewNote: 'Confirmed against the site visit', reviewedAt: expect.any(Date) }) }),
        manager,
      );
    });

    it('a decision without a new note keeps the previous note (the audit trail holds every one)', async () => {
      lockRows({ ...PENDING_READING, reviewNote: 'Corrected: meter display read 1,212' } as MeterReading);

      await service.setReadingApproval({ readingIds: [102] }, true, 7);

      expect(manager.save).toHaveBeenCalledWith(MeterReading, expect.objectContaining({ reviewNote: 'Corrected: meter display read 1,212' }));
    });

    it('reject: status REJECTED with the reason, approval cleared, reviewer + time stamped, audited as REJECT — and the reading stays on file', async () => {
      lockRows(APPROVED_READING);

      const result = await service.rejectReadings({ readingIds: [101, 999], reason: ' Meter was under test ' }, 7);

      expect(result).toEqual({ updated: 1, skipped: 1, blocked: [] });
      expect(manager.save).toHaveBeenCalledWith(
        MeterReading,
        expect.objectContaining({
          id: 101,
          approvalStatus: ReadingApprovalStatus.REJECTED,
          approvedAt: null,
          approvedBy: null,
          reviewedByUser: { id: 7 },
          reviewNote: 'Meter was under test',
          readingValue: '100.0000', // never altered or deleted
        }),
      );
      expect(auditService.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'REJECT', entityId: 101, oldValue: expect.objectContaining({ approvalStatus: ReadingApprovalStatus.APPROVED }) }),
        manager,
      );
    });

    describe('correct', () => {
      it('keeps the value as received, sets the new one, returns the reading to pending and records who, when and why', async () => {
        lockRows({ ...APPROVED_READING, readingValue: '999.0000' } as MeterReading);

        const result = await service.correctReading(101, { value: 1212.5, reason: ' Display read 1212.5 ' }, 7);

        expect(result).toEqual({ id: 101, readingValue: 1212.5, originalReadingValue: 999, approvalStatus: ReadingApprovalStatus.PENDING });
        // the corrected value is judged again by the automatic checks inside the same transaction, and the reading stays pending (approving it is a separate, deliberate step)
        expect(reevaluation.reevaluateInside).toHaveBeenCalledWith(manager, [101], { reason: 'value corrected by a reviewer', actorId: 7, relink: false, keepPending: true });
        expect(manager.save).toHaveBeenCalledWith(
          MeterReading,
          expect.objectContaining({
            readingValue: '1212.5000',
            originalReadingValue: '999.0000',
            approvalStatus: ReadingApprovalStatus.PENDING,
            approvedAt: null,
            approvedBy: null,
            reviewedByUser: { id: 7 },
            reviewNote: 'Display read 1212.5',
          }),
        );
        expect(auditService.record).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'CORRECT',
            oldValue: expect.objectContaining({ readingValue: '999.0000' }),
            newValue: expect.objectContaining({ readingValue: '1212.5000', originalReadingValue: '999.0000' }),
          }),
          manager,
        );
      });

      it('a second correction never overwrites the ORIGINAL value (it stays the one as received)', async () => {
        lockRows({ ...PENDING_READING, readingValue: '1212.5000', originalReadingValue: '999.0000' } as MeterReading);

        const result = await service.correctReading(102, { value: 1300, reason: 'Re-read on site' }, 7);

        expect(result.originalReadingValue).toBe(999);
        expect(result.readingValue).toBe(1300);
      });

      it('a reading that arrived with no value has no original to keep (NULL stays NULL)', async () => {
        lockRows({ ...PENDING_READING, readingValue: null } as MeterReading);

        const result = await service.correctReading(102, { value: 55, reason: 'Entered from the meter display' }, 7);

        expect(result).toEqual({ id: 102, readingValue: 55, originalReadingValue: null, approvalStatus: ReadingApprovalStatus.PENDING });
      });

      it('404 for a reading that does not exist, and nothing is written', async () => {
        manager.find.mockResolvedValue([]);

        await expect(service.correctReading(999, { value: 1, reason: 'abc' }, 7)).rejects.toThrow('Meter reading not found');
        expect(manager.save).not.toHaveBeenCalled();
      });
    });
  });
});
