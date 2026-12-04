import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { AttributeController } from './attribute.controller';
import { AttributeService } from './attribute.service';
import { Attribute, AttributeScope, AttributeValueType } from './entities/attribute.entity';
import { ATTRIBUTE_KEY } from './attribute.constants';
import { AuditService } from '../../audit/audit.service';
import { RedisService } from '../../redis/redis.service';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';

// Isolated tests for AttributeService.update's actor handling. The actor is identified by their LIVE
// role set — principal.roleNames/roleIds, resolved per request from user_roles by JwtStrategy, never a
// role claim from the JWT: editing a SYSTEM-scope ("General") attribute requires SUPER_ADMIN among the
// actor's role NAMES (so SUPER_ADMIN held as a secondary role counts), and every other permission check
// asks rolesHaveAction over ALL of the actor's role IDS (a code granted by any one role is enough).
// rolesHaveAction mocks below model that union; only the repositories/collaborators are mocked.
describe('AttributeService.update — actor roles', () => {
  let service: AttributeService;
  let attributesRepo: { findOne: jest.Mock; save: jest.Mock };
  let rolesHaveAction: jest.Mock;
  let redis: { del: jest.Mock };
  let audit: { record: jest.Mock };

  const FINANCE = 5;
  const SUPER_ADMIN = 1;
  const REGISTRAR = 9;

  const systemAttribute = (): Partial<Attribute> => ({
    id: 1,
    scope: AttributeScope.SYSTEM,
    key: 'SESSION_TIMEOUT_MINUTES',
    label: 'Session Timeout (minutes)',
    valueType: AttributeValueType.NUMBER,
    value: '30',
    customerValue: null,
    editable: true,
  });

  const moduleAttribute = (): Partial<Attribute> => ({
    id: 2,
    scope: AttributeScope.MODULE,
    key: 'REPORTING_MANAGER_MANDATORY',
    label: 'Reporting Manager Mandatory',
    valueType: AttributeValueType.BOOLEAN,
    value: 'false',
    customerValue: null,
    editable: true,
  });

  const ocrAttribute = (): Partial<Attribute> => ({
    id: 3,
    scope: AttributeScope.MODULE,
    key: 'OCR_DATA_ENTRY_ENABLED',
    label: 'OCR-Based Data Entry',
    valueType: AttributeValueType.BOOLEAN,
    value: 'true',
    customerValue: null,
    editable: true,
  });

  beforeEach(async () => {
    attributesRepo = {
      findOne: jest.fn(),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
    };
    rolesHaveAction = jest.fn().mockResolvedValue(false);
    redis = { del: jest.fn().mockResolvedValue(undefined) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AttributeService,
        { provide: getRepositoryToken(Attribute), useValue: attributesRepo },
        { provide: AuditService, useValue: audit },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: RolePermissionsService, useValue: { rolesHaveAction } },
        { provide: RedisService, useValue: redis },
      ],
    }).compile();

    service = moduleRef.get(AttributeService);
  });

  /** Models rolesHaveAction's real semantics: true iff ANY of the given roles grants the code. */
  function grantsByRole(grants: Record<number, string[]>) {
    rolesHaveAction.mockImplementation((roleIds: number[], code: string) =>
      Promise.resolve(roleIds.some((roleId) => (grants[roleId] ?? []).includes(code))),
    );
  }

  describe('SYSTEM-scope attributes require SUPER_ADMIN among the actor\'s live role names', () => {
    beforeEach(() => {
      attributesRepo.findOne.mockResolvedValue(systemAttribute());
    });

    it('SUPER_ADMIN as the actor\'s only role may edit (given EDIT_ATTRIBUTE)', async () => {
      grantsByRole({ [SUPER_ADMIN]: ['EDIT_ATTRIBUTE'] });

      await expect(service.update(1, { value: '60' }, 7, ['SUPER_ADMIN'], [SUPER_ADMIN])).resolves.toBeDefined();
      expect(attributesRepo.save).toHaveBeenCalled();
    });

    it('SUPER_ADMIN held as a SECONDARY role is enough — a multi-role actor [FINANCE, SUPER_ADMIN] may edit', async () => {
      grantsByRole({ [FINANCE]: [], [SUPER_ADMIN]: ['EDIT_ATTRIBUTE'] });

      await expect(
        service.update(1, { value: '60' }, 7, ['FINANCE', 'SUPER_ADMIN'], [FINANCE, SUPER_ADMIN]),
      ).resolves.toBeDefined();
      expect(rolesHaveAction).toHaveBeenCalledWith([FINANCE, SUPER_ADMIN], 'EDIT_ATTRIBUTE', 7);
      expect(attributesRepo.save).toHaveBeenCalled();
    });

    it('an actor with no SUPER_ADMIN among their roles is refused even when a role holds EDIT_ATTRIBUTE — and no permission lookup is even made', async () => {
      grantsByRole({ [FINANCE]: ['EDIT_ATTRIBUTE'], [REGISTRAR]: ['EDIT_ATTRIBUTE'] });

      await expect(
        service.update(1, { value: '60' }, 7, ['FINANCE', 'REGISTRAR'], [FINANCE, REGISTRAR]),
      ).rejects.toThrow(new ForbiddenException('Only an administrator can edit General Attributes'));
      expect(rolesHaveAction).not.toHaveBeenCalled();
      expect(attributesRepo.save).not.toHaveBeenCalled();
    });

    it.each([
      ['no role names at all (undefined)', undefined],
      ['an empty role-name list', []],
    ])('%s is refused', async (_label, roleNames) => {
      grantsByRole({ [SUPER_ADMIN]: ['EDIT_ATTRIBUTE'] });

      await expect(service.update(1, { value: '60' }, 7, roleNames as string[] | undefined, [SUPER_ADMIN])).rejects.toThrow(
        'Only an administrator can edit General Attributes',
      );
      expect(attributesRepo.save).not.toHaveBeenCalled();
    });

    it('being SUPER_ADMIN is necessary but not sufficient: without EDIT_ATTRIBUTE on any role the edit is still refused', async () => {
      grantsByRole({}); // SUPER_ADMIN name present, but no role grants EDIT_ATTRIBUTE

      await expect(
        service.update(1, { value: '60' }, 7, ['SUPER_ADMIN'], [SUPER_ADMIN]),
      ).rejects.toThrow('You do not have permission to edit "Session Timeout (minutes)"');
      expect(attributesRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('EDIT_ATTRIBUTE may be held through ANY of the actor\'s roles', () => {
    beforeEach(() => {
      attributesRepo.findOne.mockResolvedValue(moduleAttribute());
    });

    it('a code granted only by a SECONDARY role is honoured — the whole role set is checked in one call', async () => {
      grantsByRole({ [FINANCE]: [], [REGISTRAR]: ['EDIT_ATTRIBUTE'] });

      await expect(service.update(2, { value: 'true' }, 7, ['FINANCE', 'REGISTRAR'], [FINANCE, REGISTRAR])).resolves.toBeDefined();

      expect(rolesHaveAction).toHaveBeenCalledTimes(1);
      expect(rolesHaveAction).toHaveBeenCalledWith([FINANCE, REGISTRAR], 'EDIT_ATTRIBUTE', 7);
      expect(attributesRepo.save).toHaveBeenCalled();
    });

    it('a role that lacks the code never takes it away from another role of the actor', async () => {
      grantsByRole({ [FINANCE]: ['EDIT_ATTRIBUTE'] }); // REGISTRAR grants nothing

      await expect(service.update(2, { value: 'true' }, 7, ['REGISTRAR', 'FINANCE'], [REGISTRAR, FINANCE])).resolves.toBeDefined();
      await expect(service.update(2, { value: 'true' }, 7, ['FINANCE', 'REGISTRAR'], [FINANCE, REGISTRAR])).resolves.toBeDefined();
    });

    it('no role holding EDIT_ATTRIBUTE is refused with the per-attribute message and nothing is written', async () => {
      grantsByRole({ [FINANCE]: ['VIEW_ATTRIBUTE'], [REGISTRAR]: ['CREATE_REGISTRATION_REQUEST'] });

      await expect(
        service.update(2, { value: 'true' }, 7, ['FINANCE', 'REGISTRAR'], [FINANCE, REGISTRAR]),
      ).rejects.toThrow(new ForbiddenException('You do not have permission to edit "Reporting Manager Mandatory"'));
      expect(attributesRepo.save).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it.each([
      ['no role ids at all (undefined)', undefined],
      ['an empty live role set', []],
    ])('%s is refused without any permission lookup', async (_label, roleIds) => {
      grantsByRole({ [FINANCE]: ['EDIT_ATTRIBUTE'] });

      await expect(service.update(2, { value: 'true' }, 7, ['FINANCE'], roleIds as number[] | undefined)).rejects.toThrow(
        ForbiddenException,
      );
      expect(rolesHaveAction).not.toHaveBeenCalled();
      expect(attributesRepo.save).not.toHaveBeenCalled();
    });

    it('a successful edit is audited against the real actor id', async () => {
      grantsByRole({ [FINANCE]: ['EDIT_ATTRIBUTE'] });

      await service.update(2, { value: 'true' }, 7, ['FINANCE'], [FINANCE]);

      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: 'attributes', entityId: 2, action: 'UPDATE', performedBy: 7 }));
      expect(redis.del).toHaveBeenCalledWith('attribute:REPORTING_MANAGER_MANDATORY');
    });

    it("EDIT_ATTRIBUTE granted ONLY by the actor's own inline policy counts — the check is keyed by the actor id, and only that actor's", async () => {
      // rolesHaveAction(roleIds, code, userId): true iff a role OR that user's inline policy grants it.
      rolesHaveAction.mockImplementation((_roleIds: number[], code: string, userId?: number) =>
        Promise.resolve(userId === 7 && code === 'EDIT_ATTRIBUTE'),
      );

      await expect(service.update(2, { value: 'true' }, 7, ['FINANCE'], [FINANCE])).resolves.toBeDefined();
      await expect(service.update(2, { value: 'true' }, 8, ['FINANCE'], [FINANCE])).rejects.toThrow(ForbiddenException);
    });
  });

  describe('OCR_DATA_ENTRY_ENABLED — the registration-wizard alternate codes, also across roles', () => {
    beforeEach(() => {
      attributesRepo.findOne.mockResolvedValue(ocrAttribute());
    });

    it('CREATE_REGISTRATION_REQUEST held only by a SECONDARY role lets the actor flip it (no EDIT_ATTRIBUTE anywhere)', async () => {
      grantsByRole({ [FINANCE]: [], [REGISTRAR]: ['CREATE_REGISTRATION_REQUEST'] });

      await expect(service.update(3, { value: 'false' }, 7, ['FINANCE', 'REGISTRAR'], [FINANCE, REGISTRAR])).resolves.toBeDefined();

      expect(rolesHaveAction).toHaveBeenCalledWith([FINANCE, REGISTRAR], 'EDIT_ATTRIBUTE', 7);
      expect(rolesHaveAction).toHaveBeenCalledWith([FINANCE, REGISTRAR], 'CREATE_REGISTRATION_REQUEST', 7);
      expect(rolesHaveAction).toHaveBeenCalledWith([FINANCE, REGISTRAR], 'EDIT_REGISTRATION_REQUEST', 7);
      expect(attributesRepo.save).toHaveBeenCalled();
    });

    it('EDIT_REGISTRATION_REQUEST held through any role works as well', async () => {
      grantsByRole({ [REGISTRAR]: ['EDIT_REGISTRATION_REQUEST'] });

      await expect(service.update(3, { value: 'false' }, 7, ['REGISTRAR'], [REGISTRAR])).resolves.toBeDefined();
    });

    it('no role holding EDIT_ATTRIBUTE or either alternate code is refused', async () => {
      grantsByRole({ [FINANCE]: ['VIEW_REGISTRATION_REQUESTS'] });

      await expect(service.update(3, { value: 'false' }, 7, ['FINANCE'], [FINANCE])).rejects.toThrow(ForbiddenException);
      expect(attributesRepo.save).not.toHaveBeenCalled();
    });

    it('the alternate codes apply to THIS attribute only — an ordinary attribute still needs EDIT_ATTRIBUTE', async () => {
      attributesRepo.findOne.mockResolvedValue(moduleAttribute());
      grantsByRole({ [REGISTRAR]: ['CREATE_REGISTRATION_REQUEST', 'EDIT_REGISTRATION_REQUEST'] });

      await expect(service.update(2, { value: 'true' }, 7, ['REGISTRAR'], [REGISTRAR])).rejects.toThrow(ForbiddenException);
    });
  });
});

// A raw MySQL duplicate-key violation on `attributes.key` (see 1796200000000-AddAttributeKeyUniqueConstraint)
// must never leak out of update() as a bare QueryFailedError/500 — it is translated into a clear 409.
// `key` is immutable via UpdateAttributeDto today, so the repository mock below is the only way to exercise
// this translation; it stands in for the unique-constraint violation a real MySQL driver would raise.
describe('AttributeService.update — duplicate-key translation', () => {
  let service: AttributeService;
  let attributesRepo: { findOne: jest.Mock; save: jest.Mock };
  let rolesHaveAction: jest.Mock;
  let redis: { del: jest.Mock };
  let audit: { record: jest.Mock };

  const FINANCE = 5;

  const moduleAttribute = (): Partial<Attribute> => ({
    id: 2,
    scope: AttributeScope.MODULE,
    key: 'REPORTING_MANAGER_MANDATORY',
    label: 'Reporting Manager Mandatory',
    valueType: AttributeValueType.BOOLEAN,
    value: 'false',
    customerValue: null,
    editable: true,
  });

  beforeEach(async () => {
    attributesRepo = { findOne: jest.fn().mockResolvedValue(moduleAttribute()), save: jest.fn() };
    rolesHaveAction = jest.fn().mockResolvedValue(true);
    redis = { del: jest.fn().mockResolvedValue(undefined) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AttributeService,
        { provide: getRepositoryToken(Attribute), useValue: attributesRepo },
        { provide: AuditService, useValue: audit },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: RolePermissionsService, useValue: { rolesHaveAction } },
        { provide: RedisService, useValue: redis },
      ],
    }).compile();

    service = moduleRef.get(AttributeService);
  });

  it('a QueryFailedError with driverError.code ER_DUP_ENTRY becomes a ConflictException with the clear message, not a raw 500', async () => {
    const queryFailedError = Object.assign(new Error("Duplicate entry 'X' for key 'IDX_b478f4646843565d265c124fc3'"), {
      driverError: { code: 'ER_DUP_ENTRY' },
    });
    attributesRepo.save.mockRejectedValue(queryFailedError);

    await expect(service.update(2, { value: 'true' }, 7, ['FINANCE'], [FINANCE])).rejects.toThrow(
      new ConflictException(ERROR_MESSAGES.ATTRIBUTE_KEY_ALREADY_EXISTS),
    );
    expect(audit.record).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('any other save failure is rethrown unchanged — only ER_DUP_ENTRY is translated', async () => {
    const otherError = new Error('connection lost');
    attributesRepo.save.mockRejectedValue(otherError);

    await expect(service.update(2, { value: 'true' }, 7, ['FINANCE'], [FINANCE])).rejects.toThrow(otherError);
  });

  it('the happy path (no duplicate) is unaffected — value is saved, cache invalidated, and the change audited', async () => {
    attributesRepo.save.mockImplementation((entity) => Promise.resolve(entity));

    await expect(service.update(2, { value: 'true' }, 7, ['FINANCE'], [FINANCE])).resolves.toBeDefined();
    expect(redis.del).toHaveBeenCalledWith('attribute:REPORTING_MANAGER_MANDATORY');
    expect(audit.record).toHaveBeenCalled();
  });
});

// The controller is the seam where the principal becomes the service's actor arguments — it must hand
// over the LIVE role names and ids (principal.roleNames / roleIds), never the singular claims.
describe('AttributeController.update — passes the actor\'s live role set', () => {
  it('forwards principal.roleNames and principal.roleIds (every current role), not the singular roleName/roleId', async () => {
    const update = jest.fn().mockResolvedValue({ id: 1 });
    const controller = new AttributeController({ update } as unknown as AttributeService);

    await controller.update(
      1,
      { value: '60' },
      { sub: 7, email: 'root@ccb.local', roleId: 5, roleName: 'FINANCE', roleIds: [5, 1], roleNames: ['FINANCE', 'SUPER_ADMIN'], type: 'staff' },
    );

    expect(update).toHaveBeenCalledWith(1, { value: '60' }, 7, ['FINANCE', 'SUPER_ADMIN'], [5, 1]);
  });

  it('a principal with no resolved roles reaches the service with none — which then denies', async () => {
    const update = jest.fn().mockResolvedValue({ id: 1 });
    const controller = new AttributeController({ update } as unknown as AttributeService);

    await controller.update(1, { value: '60' }, undefined);

    expect(update).toHaveBeenCalledWith(1, { value: '60' }, undefined, undefined, undefined);
  });
});

// Phase 6: "import column labels overwritten on every API startup" — ensureCriticalDefaults used to force
// every MASTER_METER_IMPORT_COLUMNS / SUB_METER_IMPORT_COLUMNS column's displayLabel back to the hardcoded
// seed value on every boot, silently reverting any admin customization. The fix tracks each column's last
// known AUTO-seeded label (`seededDisplayLabel`, stored inside the same JSON blob) to tell "still at the
// stale seed default" apart from "an admin renamed this" — only the former is ever overwritten.
describe('AttributeService.ensureCriticalDefaults — import column label relabeling', () => {
  let service: AttributeService;
  let attributesRepo: {
    findOne: jest.Mock;
    delete: jest.Mock;
    update: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
  };

  // The real, current seed labels for these three MASTER_METER_IMPORT_COLUMNS fields (buildAttributeSeed,
  // this same file) — kept in sync by hand since the seed array isn't exported; a mismatch here would make
  // these tests fail loudly rather than silently assume the wrong "current seed" value.
  const SEEDED_MASTER_METER_ID_LABEL = 'Master Meter ID';
  const SEEDED_SERIAL_NUMBER_LABEL = 'Serial Number';
  const SEEDED_DTU_ID_LABEL = 'DTU ID';
  const SEEDED_COMMUNITY_LABEL = 'Community Code';

  const masterMeterImportColumnsRow = (columns: unknown[]) => ({
    key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS,
    value: JSON.stringify(columns),
  });

  beforeEach(async () => {
    attributesRepo = {
      findOne: jest.fn(),
      delete: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockImplementation((entity) => entity),
      save: jest.fn().mockImplementation((entity) => Promise.resolve(entity)),
      createQueryBuilder: jest.fn().mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      }),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AttributeService,
        { provide: getRepositoryToken(Attribute), useValue: attributesRepo },
        { provide: AuditService, useValue: { record: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(30) } },
        { provide: RolePermissionsService, useValue: { rolesHaveAction: jest.fn() } },
        { provide: RedisService, useValue: { del: jest.fn() } },
      ],
    }).compile();

    service = moduleRef.get(AttributeService);
  });

  /** Every key other than MASTER_METER_IMPORT_COLUMNS resolves to a truthy "already exists" row (so the
   *  create-missing-rows loop skips it) with no usable `value` (so the relabeling pass's JSON.parse throws
   *  and is caught/skipped for it) — keeps every test's assertions focused on the one column config under
   *  test, exactly like SUB_METER_IMPORT_COLUMNS being left out is a deliberate no-op here, not an oversight:
   *  it shares this exact method body, so one key's behavior already proves the logic for both. */
  function mockFindOne(masterRow: ReturnType<typeof masterMeterImportColumnsRow>) {
    attributesRepo.findOne.mockImplementation(({ where: { key } }: { where: { key: string } }) =>
      Promise.resolve(key === ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS ? masterRow : {}),
    );
  }

  it('a column with no seededDisplayLabel yet (every row from before this fix) starts tracking without changing its label', async () => {
    mockFindOne(masterMeterImportColumnsRow([{ internalField: 'masterMeterId', displayLabel: SEEDED_MASTER_METER_ID_LABEL, mandatory: true }]));

    await service.ensureCriticalDefaults();

    expect(attributesRepo.update).toHaveBeenCalledWith(
      { key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS },
      { value: JSON.stringify([{ internalField: 'masterMeterId', displayLabel: SEEDED_MASTER_METER_ID_LABEL, mandatory: true, seededDisplayLabel: SEEDED_MASTER_METER_ID_LABEL }]) },
    );
  });

  it('a column already tracked and still matching the seed is left completely untouched', async () => {
    mockFindOne(
      masterMeterImportColumnsRow([
        { internalField: 'serialNumber', displayLabel: SEEDED_SERIAL_NUMBER_LABEL, seededDisplayLabel: SEEDED_SERIAL_NUMBER_LABEL, mandatory: true },
      ]),
    );

    await service.ensureCriticalDefaults();

    // `update` is still called once more, unconditionally, for an unrelated group-description backfill this
    // same method also does (see the end of refreshRelabeledColumnConfigs) — only the column-relabeling call
    // (keyed on MASTER_METER_IMPORT_COLUMNS itself) is this test's concern, and it must not happen.
    expect(attributesRepo.update).not.toHaveBeenCalledWith({ key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS }, expect.anything());
  });

  it('an admin-customized label survives a restart — never reverted back to the seed default', async () => {
    const adminLabel = 'My Custom DTU Label';
    mockFindOne(
      masterMeterImportColumnsRow([{ internalField: 'dtuId', displayLabel: adminLabel, seededDisplayLabel: SEEDED_DTU_ID_LABEL, mandatory: true }]),
    );

    await service.ensureCriticalDefaults();

    // The seed for 'dtuId' has not changed (still SEEDED_DTU_ID_LABEL) since this column was last tracked,
    // so there is nothing new to record either — the admin's label is never touched, and no write happens
    // (the unrelated group-description backfill still fires regardless — see the previous test's note).
    expect(attributesRepo.update).not.toHaveBeenCalledWith({ key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS }, expect.anything());
  });

  it('when the code-level seed changes, an admin customization still wins — only the tracked seed value is refreshed', async () => {
    const adminLabel = 'My Custom Community Label';
    const staleTrackedSeed = 'Community'; // simulates "the seed used to say this, before a later code change"
    mockFindOne(
      masterMeterImportColumnsRow([{ internalField: 'community', displayLabel: adminLabel, seededDisplayLabel: staleTrackedSeed, mandatory: true }]),
    );

    await service.ensureCriticalDefaults();

    expect(attributesRepo.update).toHaveBeenCalledWith(
      { key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS },
      { value: JSON.stringify([{ internalField: 'community', displayLabel: adminLabel, seededDisplayLabel: SEEDED_COMMUNITY_LABEL, mandatory: true }]) },
    );
  });

  it('an un-customized column DOES pick up a genuine seed-label change', async () => {
    const staleTrackedSeed = 'Community'; // the OLD seed value this column was last auto-set to
    mockFindOne(
      masterMeterImportColumnsRow([{ internalField: 'community', displayLabel: staleTrackedSeed, seededDisplayLabel: staleTrackedSeed, mandatory: true }]),
    );

    await service.ensureCriticalDefaults();

    expect(attributesRepo.update).toHaveBeenCalledWith(
      { key: ATTRIBUTE_KEY.MASTER_METER_IMPORT_COLUMNS },
      { value: JSON.stringify([{ internalField: 'community', displayLabel: SEEDED_COMMUNITY_LABEL, seededDisplayLabel: SEEDED_COMMUNITY_LABEL, mandatory: true }]) },
    );
  });
});

describe('AttributeService.ensureCriticalDefaults — the retired automatic meter assignment switches', () => {
  let service: AttributeService;
  let stored: Map<string, { key: string }>;
  let attributesRepo: { findOne: jest.Mock; delete: jest.Mock; update: jest.Mock; create: jest.Mock; save: jest.Mock; createQueryBuilder: jest.Mock };

  beforeEach(async () => {
    stored = new Map();
    attributesRepo = {
      findOne: jest.fn(async ({ where: { key } }: { where: { key: string } }) => stored.get(key) ?? null),
      delete: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue(undefined),
      create: jest.fn().mockImplementation((entity) => entity),
      save: jest.fn(async (entity: { key: string }) => {
        stored.set(entity.key, entity);
        return entity;
      }),
      createQueryBuilder: jest.fn().mockReturnValue({
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue(undefined),
      }),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        AttributeService,
        { provide: getRepositoryToken(Attribute), useValue: attributesRepo },
        { provide: AuditService, useValue: { record: jest.fn() } },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(30) } },
        { provide: RolePermissionsService, useValue: { rolesHaveAction: jest.fn() } },
        { provide: RedisService, useValue: { del: jest.fn() } },
      ],
    }).compile();
    service = moduleRef.get(AttributeService);
  });

  it('deletes the three retired switches wherever they exist', async () => {
    await service.ensureCriticalDefaults();

    const where = attributesRepo.delete.mock.calls[0][0] as { key: { value: string[] } };
    expect(where.key.value).toEqual(expect.arrayContaining(['METER_AUTO_ASSIGN_ENABLED', 'METER_AUTO_COMMISSION_ENABLED', 'METER_AUTO_ASSIGN_NATURAL_KEYS']));
  });

  it('never seeds one back: a database without the rows does not get them, so a MISSING switch can never be read as ON', async () => {
    await service.ensureCriticalDefaults();

    expect(stored.size).toBeGreaterThan(20); // the seed really ran
    expect([...stored.keys()].filter((key) => key.startsWith('METER_AUTO_'))).toEqual([]);
  });

  it('the application defines no attribute key for automatic meter assignment or commissioning', () => {
    expect(Object.values(ATTRIBUTE_KEY).filter((key) => /AUTO_(ASSIGN|COMMISSION)/.test(String(key)))).toEqual([]);
  });
});
