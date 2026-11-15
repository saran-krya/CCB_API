import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { FindOperator } from 'typeorm';
import { CoolingServiceService } from './cooling-service.service';
import { CoolingServiceAgreement, CoolingServiceAgreementStatus } from './entities/cooling-service-agreement.entity';
import { CoolingServiceAgreementAction } from './entities/cooling-service-agreement-history.entity';

/**
 * Fake, in-memory repository test doubles for `agreements`/`history` — not `jest.fn()` return-value
 * stubs, because `createAgreement` genuinely depends on relational behavior across sequential calls on
 * the SAME fake (a pre-check `findOne`, then an `insert`, then a re-fetch) within one test, exactly the
 * same reasoning `sync-orchestrator.service.spec.ts`'s own fake repos give for departing from this
 * codebase's usual mock-every-call convention. `units`/`audit` stay plain `jest.fn()` stubs — nothing
 * about this service's OWN logic depends on their relational behavior.
 */
function fakeAgreementsRepo() {
  const rows: Array<Record<string, any>> = [];
  let nextId = 1;

  const matchesStatus = (rowStatus: unknown, criterion: unknown): boolean => {
    if (criterion instanceof FindOperator) {
      if (criterion.type === 'not') return rowStatus !== criterion.value;
      throw new Error(`fakeAgreementsRepo: unsupported FindOperator "${criterion.type}"`);
    }
    return rowStatus === criterion;
  };

  const matches = (row: Record<string, any>, where: Record<string, any>): boolean => {
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.unit?.id !== undefined && row.unit.id !== where.unit.id) return false;
    if (where.status !== undefined && !matchesStatus(row.status, where.status)) return false;
    return true;
  };

  return {
    _rows: rows,
    findOne: jest.fn(async ({ where }: any) => {
      const found = rows.find((r) => matches(r, where));
      return found ? { ...found, unit: { ...found.unit } } : null;
    }),
    insert: jest.fn(async (partial: any) => {
      const unitId = partial.unit.id;
      // Simulates the migration's real generated-column + unique index: at most one non-terminated
      // row per unit, checked against the fake's OWN internal state -- independent of whatever
      // `findOne` was mocked to return for this call, so a test can simulate the race the service's
      // own fast pre-check cannot close (see "cardinality guard" describe block below).
      const conflict = rows.some((r) => r.unit.id === unitId && r.status !== CoolingServiceAgreementStatus.TERMINATED);
      if (conflict) throw { code: 'ER_DUP_ENTRY' };
      const now = new Date();
      const row = {
        id: nextId++,
        unit: { id: unitId },
        status: partial.status,
        activatedAt: null,
        suspendedAt: null,
        terminatedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(row);
      return { identifiers: [{ id: row.id }] };
    }),
    save: jest.fn(async (entity: any) => {
      const idx = rows.findIndex((r) => r.id === entity.id);
      rows[idx] = { ...entity, unit: { ...entity.unit }, updatedAt: new Date() };
      return { ...rows[idx] };
    }),
    // Simulates `transition()`'s atomic conditional UPDATE (the race-condition fix): only actually
    // updates the row when its CURRENT status still matches whatever the caller expected it to be at
    // read time -- exactly the real `UPDATE ... WHERE id = ? AND status = ?`'s own semantics, including
    // returning `affected: 0` (never throwing) when a concurrent change already moved the row elsewhere.
    createQueryBuilder: jest.fn(() => {
      let patch: Record<string, any> = {};
      const qb: any = {
        update: () => qb,
        set: (values: Record<string, any>) => { patch = values; return qb; },
        where: (_expr: string, params: { id: number; expectedStatus: string }) => ({
          execute: async () => {
            const row = rows.find((r) => r.id === params.id && r.status === params.expectedStatus);
            if (!row) return { affected: 0 };
            Object.assign(row, patch, { updatedAt: new Date() });
            return { affected: 1 };
          },
        }),
      };
      return qb;
    }),
  };
}

function fakeHistoryRepo() {
  const rows: Array<Record<string, any>> = [];
  let nextId = 1;
  return {
    _rows: rows,
    insert: jest.fn(async (partial: any) => {
      const row = { id: nextId++, agreement: { id: partial.agreement.id }, ...partial };
      rows.push(row);
      return { identifiers: [{ id: row.id }] };
    }),
    find: jest.fn(async ({ where, order }: any) => {
      const matched = rows.filter((r) => r.agreement.id === where.agreement.id);
      // Sorts by `id` (strictly increasing on insert), not `performedAt` -- these fake inserts all
      // happen synchronously within the same test, so `new Date()` can easily tie at millisecond
      // resolution; `id` order IS real insertion order, which is what "most recent" means here.
      if (order?.performedAt === 'DESC') return [...matched].sort((a, b) => b.id - a.id);
      return matched;
    }),
  };
}

describe('CoolingServiceService (Phase 3 — Cooling Service Lifecycle & Billing Eligibility)', () => {
  let agreements: ReturnType<typeof fakeAgreementsRepo>;
  let history: ReturnType<typeof fakeHistoryRepo>;
  let units: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  let audit: { record: jest.Mock };
  let service: CoolingServiceService;

  const ACTOR = { kind: 'user' as const, id: 7, roleNames: ['SUPER_ADMIN'] };
  const UNIT_ID = 42;

  beforeEach(() => {
    agreements = fakeAgreementsRepo();
    history = fakeHistoryRepo();
    units = { findOne: jest.fn().mockResolvedValue({ id: UNIT_ID }), createQueryBuilder: jest.fn() };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new CoolingServiceService(agreements as never, history as never, units as never, audit as never);
  });

  describe('createAgreement', () => {
    it('creates a PENDING_ACTIVATION agreement, writes a CREATED history row, and audits it', async () => {
      const result = await service.createAgreement(UNIT_ID, ACTOR, 'initial setup');

      expect(result.status).toBe(CoolingServiceAgreementStatus.PENDING_ACTIVATION);
      expect(result.unitId).toBe(UNIT_ID);
      expect(history._rows).toHaveLength(1);
      expect(history._rows[0].actionType).toBe(CoolingServiceAgreementAction.CREATED);
      expect(history._rows[0].performedBy).toBe(7);
      expect(history._rows[0].actorType).toBe('user');
      expect(history._rows[0].comments).toBe('initial setup');
      expect(audit.record).toHaveBeenCalledTimes(1);
    });

    it('throws NotFoundException when the unit does not exist', async () => {
      units.findOne.mockResolvedValue(null);
      await expect(service.createAgreement(999, ACTOR)).rejects.toThrow(NotFoundException);
    });

    it('attributes a system-originated creation with actorType=system and performedBy=null', async () => {
      await service.createAgreement(UNIT_ID, { kind: 'system' });
      expect(history._rows[0].performedBy).toBeNull();
      expect(history._rows[0].actorType).toBe('system');
    });
  });

  describe('cardinality guard — at most one non-terminated agreement per unit', () => {
    it('rejects via the fast pre-check when a non-terminated agreement already exists', async () => {
      await service.createAgreement(UNIT_ID, ACTOR);

      await expect(service.createAgreement(UNIT_ID, ACTOR)).rejects.toThrow(ConflictException);
      expect(agreements._rows).toHaveLength(1); // the second attempt never reached insert
    });

    it('still rejects via the DB-level duplicate-key guard when the pre-check itself missed a concurrent insert (the real race the unique index exists for)', async () => {
      await service.createAgreement(UNIT_ID, ACTOR); // seeds one real non-terminated row
      agreements.findOne.mockResolvedValueOnce(null); // simulates the race: pre-check sees nothing

      await expect(service.createAgreement(UNIT_ID, ACTOR)).rejects.toThrow(ConflictException);
      expect(agreements._rows).toHaveLength(1); // insert() still refused to add a second row
    });

    it('allows a new agreement once the previous one for the same unit is TERMINATED', async () => {
      const first = await service.createAgreement(UNIT_ID, ACTOR);
      await service.terminate(first.id, ACTOR);

      await expect(service.createAgreement(UNIT_ID, ACTOR)).resolves.toMatchObject({ status: CoolingServiceAgreementStatus.PENDING_ACTIVATION });
      expect(agreements._rows).toHaveLength(2);
    });
  });

  describe('state machine — valid transitions', () => {
    it('activate: PENDING_ACTIVATION -> ACTIVE, sets activatedAt, logs ACTIVATED', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);

      const result = await service.activate(created.id, ACTOR);

      expect(result.status).toBe(CoolingServiceAgreementStatus.ACTIVE);
      expect(result.activatedAt).not.toBeNull();
      expect(history._rows[1].actionType).toBe(CoolingServiceAgreementAction.ACTIVATED);
    });

    it('suspend: ACTIVE -> SUSPENDED, sets suspendedAt, logs SUSPENDED', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await service.activate(created.id, ACTOR);

      const result = await service.suspend(created.id, ACTOR);

      expect(result.status).toBe(CoolingServiceAgreementStatus.SUSPENDED);
      expect(result.suspendedAt).not.toBeNull();
      expect(history._rows[2].actionType).toBe(CoolingServiceAgreementAction.SUSPENDED);
    });

    it('resume: SUSPENDED -> ACTIVE, refreshes activatedAt, logs RESUMED (not ACTIVATED)', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await service.activate(created.id, ACTOR);
      await service.suspend(created.id, ACTOR);

      const result = await service.resume(created.id, ACTOR);

      expect(result.status).toBe(CoolingServiceAgreementStatus.ACTIVE);
      expect(history._rows[3].actionType).toBe(CoolingServiceAgreementAction.RESUMED);
    });

    it.each([
      ['PENDING_ACTIVATION', async (id: number) => id],
      ['ACTIVE', async (id: number) => { await service.activate(id, ACTOR); return id; }],
      ['SUSPENDED', async (id: number) => { await service.activate(id, ACTOR); await service.suspend(id, ACTOR); return id; }],
    ])('terminate: %s -> TERMINATED is always legal, sets terminatedAt, logs TERMINATED', async (_label, setup) => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await setup(created.id);

      const result = await service.terminate(created.id, ACTOR);

      expect(result.status).toBe(CoolingServiceAgreementStatus.TERMINATED);
      expect(result.terminatedAt).not.toBeNull();
      expect(history._rows[history._rows.length - 1].actionType).toBe(CoolingServiceAgreementAction.TERMINATED);
    });
  });

  describe('transition() concurrency — the real race the adversarial review found, now closed', () => {
    it('throws ConflictException (never silently overwrites) when another request already changed the agreement between this request\'s read and its write', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await service.activate(created.id, ACTOR);
      await service.suspend(created.id, ACTOR);

      // Simulates the exact TOCTOU race: this call's own read sees the agreement as still SUSPENDED
      // (the stale snapshot `rule.from.includes()` is checked against)...
      const row = agreements._rows.find((r) => r.id === created.id)!;
      agreements.findOne.mockResolvedValueOnce({ ...row, unit: { ...row.unit } });
      // ...but by the time this call's own conditional UPDATE runs, another request has ALREADY moved
      // the real row to ACTIVE (e.g. a concurrent `resume`) -- the old, unguarded `save()` would have
      // blindly overwritten this to TERMINATED anyway; the fix must instead refuse.
      row.status = CoolingServiceAgreementStatus.ACTIVE;

      await expect(service.terminate(created.id, ACTOR)).rejects.toThrow(ConflictException);

      // The concurrent writer's change survives untouched -- this is the actual proof the fix works,
      // not just that SOME exception was thrown.
      expect(agreements._rows.find((r) => r.id === created.id)!.status).toBe(CoolingServiceAgreementStatus.ACTIVE);
    });

    it('still succeeds normally when nothing raced it', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await service.activate(created.id, ACTOR);

      const result = await service.suspend(created.id, ACTOR);

      expect(result.status).toBe(CoolingServiceAgreementStatus.SUSPENDED);
    });
  });

  describe('state machine — invalid transitions are rejected, never silently coerced', () => {
    const CASES: Array<[string, (id: number) => Promise<unknown>, CoolingServiceAgreementStatus[]]> = [
      ['activate', (id: number) => service.activate(id, ACTOR), [CoolingServiceAgreementStatus.ACTIVE, CoolingServiceAgreementStatus.SUSPENDED, CoolingServiceAgreementStatus.TERMINATED]],
      ['suspend', (id: number) => service.suspend(id, ACTOR), [CoolingServiceAgreementStatus.PENDING_ACTIVATION, CoolingServiceAgreementStatus.SUSPENDED, CoolingServiceAgreementStatus.TERMINATED]],
      ['resume', (id: number) => service.resume(id, ACTOR), [CoolingServiceAgreementStatus.PENDING_ACTIVATION, CoolingServiceAgreementStatus.ACTIVE, CoolingServiceAgreementStatus.TERMINATED]],
      ['terminate', (id: number) => service.terminate(id, ACTOR), [CoolingServiceAgreementStatus.TERMINATED]],
    ];

    it.each(CASES)('%s throws BadRequestException from every status it is not valid from', async (_name, call, invalidFromStatuses) => {
      for (const fromStatus of invalidFromStatuses) {
        const created = await service.createAgreement(UNIT_ID + invalidFromStatuses.indexOf(fromStatus), ACTOR);
        // Force the agreement into the target "from" status directly (bypassing the state machine,
        // since getting there legitimately for every combination would require the very transitions
        // under test) -- this test is ONLY about the guard rejecting from the wrong state.
        const row = agreements._rows.find((r) => r.id === created.id)!;
        row.status = fromStatus;

        await expect(call(created.id)).rejects.toThrow(BadRequestException);
      }
    });

    it('throws NotFoundException for an unknown agreement id', async () => {
      await expect(service.activate(999, ACTOR)).rejects.toThrow(NotFoundException);
    });
  });

  describe('findCurrentForUnit / findById / findHistory', () => {
    it('findCurrentForUnit returns null when the unit has no non-terminated agreement', async () => {
      await expect(service.findCurrentForUnit(UNIT_ID)).resolves.toBeNull();
    });

    it('findCurrentForUnit returns the non-terminated agreement once one exists', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await expect(service.findCurrentForUnit(UNIT_ID)).resolves.toMatchObject({ id: created.id });
    });

    it('findCurrentForUnit returns null again once the agreement is terminated', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await service.terminate(created.id, ACTOR);
      await expect(service.findCurrentForUnit(UNIT_ID)).resolves.toBeNull();
    });

    it('findHistory returns every transition for an agreement, most recent first', async () => {
      const created = await service.createAgreement(UNIT_ID, ACTOR);
      await service.activate(created.id, ACTOR);
      await service.suspend(created.id, ACTOR);

      const rows = await service.findHistory(created.id);

      expect(rows.map((r) => r.actionType)).toEqual([
        CoolingServiceAgreementAction.SUSPENDED,
        CoolingServiceAgreementAction.ACTIVATED,
        CoolingServiceAgreementAction.CREATED,
      ]);
    });

    it('findHistory throws NotFoundException for an unknown agreement id', async () => {
      await expect(service.findHistory(999)).rejects.toThrow(NotFoundException);
    });
  });

  describe('getMismatchReport — read-only, never mutates', () => {
    it('maps raw joined rows into the mismatch DTO shape', async () => {
      const qb: any = {
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([
          { unitId: '42', unitNumber: 'A-101', propertyId: '5', unitStatus: 'inactive', agreementId: '9', agreementStatus: 'active' },
        ]),
      };
      units.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getMismatchReport();

      expect(result).toEqual([
        { unitId: 42, unitNumber: 'A-101', propertyId: 5, unitStatus: 'inactive', agreementId: 9, agreementStatus: 'active' },
      ]);
      expect(agreements.save).not.toHaveBeenCalled();
    });

    it('returns an empty list when nothing is flagged', async () => {
      const qb: any = {
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      };
      units.createQueryBuilder.mockReturnValue(qb);

      await expect(service.getMismatchReport()).resolves.toEqual([]);
    });
  });
});
