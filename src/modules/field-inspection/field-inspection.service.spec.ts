import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { FieldInspectionService } from './field-inspection.service';
import { FieldInspectionRequest, FieldInspectionRequestStatus } from './entities/field-inspection-request.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { Property } from '../property/entities/property.entity';
import { User } from '../user/entities/user.entity';
import { LovService } from '../lov/lov.service';
import { UserRoleService } from '../user-role/user-role.service';
import { AuditService } from '../../audit/audit.service';
import { FIELD_INSPECTION_AUDIT_MODULE_NAME, FieldInspectionAuditAction } from './field-inspection.constants';
import { CreateFieldInspectionRequestDto } from './dto/field-inspection.dto';

// Isolated unit tests for FieldInspectionService's audit coverage — every repository/service
// dependency mocked, no real database connection. Follows the same conventions as
// user.service.spec.ts / tariff.service.spec.ts (Test.createTestingModule + getRepositoryToken,
// plain jest.fn() mocks).
//
// Scope: this module's only state-changing action today is `create` — FieldInspectionRequestStatus
// (field-inspection-request.entity.ts) has a single real value (REQUESTED) and its own doc comment
// explains there is intentionally no update/approve/reject/resolve workflow yet ("a future change,
// not something to invent here without a corresponding UI to act on them"), and no other service in
// the codebase ever writes to FieldInspectionRequest. So there is no "plain update" or "status
// transition" method to audit — only `create` exists, and that is what these tests cover.

describe('FieldInspectionService — audit coverage', () => {
  let service: FieldInspectionService;
  let requestsRepo: {
    createQueryBuilder: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let meterReadingsRepo: { find: jest.Mock; createQueryBuilder: jest.Mock };
  let propertiesRepo: { findOne: jest.Mock };
  let usersRepo: { findOne: jest.Mock };
  let lovService: { findByCategory: jest.Mock };
  let userRoleService: { hasRoleCapability: jest.Mock };
  let auditService: { record: jest.Mock };

  const PROPERTY = { id: 10 } as Property;
  const ASSIGNEE = { id: 20 } as User;
  const READING = { id: 30, property: { id: 10 } } as unknown as MeterReading;

  const VALID_DTO: CreateFieldInspectionRequestDto = {
    propertyId: 10,
    inspectionType: 'LEAK',
    priority: 'HIGH',
    description: 'A suspected leak flagged by three consecutive anomalous readings',
    inspectionDate: '2026-12-01',
    assignedToUserId: 20,
    notify: [],
    resolutionBy: '2026-12-05',
    notes: undefined,
    meterReadingIds: [30],
  };

  beforeEach(async () => {
    requestsRepo = {
      createQueryBuilder: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn((v) => ({ ...v })),
      save: jest.fn(async (v) => ({ id: 77, ...v })),
    };
    meterReadingsRepo = { find: jest.fn().mockResolvedValue([READING]), createQueryBuilder: jest.fn() };
    propertiesRepo = { findOne: jest.fn().mockResolvedValue(PROPERTY) };
    usersRepo = { findOne: jest.fn().mockResolvedValue(ASSIGNEE) };
    lovService = {
      findByCategory: jest.fn().mockResolvedValue([
        { code: 'LEAK' },
        { code: 'HIGH' },
      ]),
    };
    userRoleService = { hasRoleCapability: jest.fn().mockResolvedValue(true) };
    auditService = { record: jest.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        FieldInspectionService,
        { provide: getRepositoryToken(FieldInspectionRequest), useValue: requestsRepo },
        { provide: getRepositoryToken(MeterReading), useValue: meterReadingsRepo },
        { provide: getRepositoryToken(Property), useValue: propertiesRepo },
        { provide: getRepositoryToken(User), useValue: usersRepo },
        { provide: LovService, useValue: lovService },
        { provide: UserRoleService, useValue: userRoleService },
        { provide: AuditService, useValue: auditService },
      ],
    }).compile();

    service = moduleRef.get(FieldInspectionService);
  });

  it('records a CREATE audit entry for a successfully created inspection request', async () => {
    // save() is called twice in create() (insert, then stamp businessCode) — both resolve to the
    // same row id so the audit entry's entityId matches what findOne is then asked for.
    requestsRepo.save.mockImplementation(async (v) => ({ id: 77, status: FieldInspectionRequestStatus.REQUESTED, ...v }));
    requestsRepo.findOne.mockResolvedValue({
      id: 77,
      businessCode: 'FIR-000077',
      status: FieldInspectionRequestStatus.REQUESTED,
      readings: [READING],
    });

    await service.create(VALID_DTO, 99);

    expect(auditService.record).toHaveBeenCalledTimes(1);
    const [dto] = auditService.record.mock.calls[0];
    expect(dto.moduleName).toBe(FIELD_INSPECTION_AUDIT_MODULE_NAME);
    expect(dto.action).toBe(FieldInspectionAuditAction.CREATE);
    expect(dto.entityId).toBe(77);
    expect(dto.performedBy).toBe(99);
    expect(dto.oldValue).toBeNull();
    expect(dto.newValue).toMatchObject({
      propertyId: 10,
      inspectionType: 'LEAK',
      priority: 'HIGH',
      assignedToUserId: 20,
      status: FieldInspectionRequestStatus.REQUESTED,
      meterReadingIds: [30],
    });
  });

  it('omits performedBy when the request was not made by an authenticated actor', async () => {
    requestsRepo.save.mockImplementation(async (v) => ({ id: 77, status: FieldInspectionRequestStatus.REQUESTED, ...v }));
    requestsRepo.findOne.mockResolvedValue({ id: 77, status: FieldInspectionRequestStatus.REQUESTED, readings: [READING] });

    await service.create(VALID_DTO, undefined);

    expect(auditService.record).toHaveBeenCalledTimes(1);
    const [dto] = auditService.record.mock.calls[0];
    expect(dto.performedBy).toBeUndefined();
  });

  it('does not write an audit entry when creation is rejected before anything is persisted (property not found)', async () => {
    propertiesRepo.findOne.mockResolvedValue(null);

    await expect(service.create(VALID_DTO, 99)).rejects.toThrow(NotFoundException);

    expect(auditService.record).not.toHaveBeenCalled();
    expect(requestsRepo.save).not.toHaveBeenCalled();
  });

  it('does not write an audit entry when validation fails (invalid inspection type)', async () => {
    lovService.findByCategory.mockResolvedValue([{ code: 'HIGH' }]); // no matching inspectionType code

    await expect(service.create(VALID_DTO, 99)).rejects.toThrow(BadRequestException);

    expect(auditService.record).not.toHaveBeenCalled();
    expect(requestsRepo.save).not.toHaveBeenCalled();
  });
});
