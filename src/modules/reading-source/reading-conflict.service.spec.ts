import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ConflictStatus } from '../reading-ingestion/reading-source.constants';
import { ReadingConflictService } from './reading-conflict.service';

describe('ReadingConflictService (D8: a different value for the same meter and day waits for a reviewer — nothing is overwritten silently)', () => {
  let conflict: Record<string, unknown>;
  let updates: Array<{ where: Record<string, unknown>; patch: Record<string, unknown> }>;
  let affected: number;
  let audits: Array<Record<string, unknown>>;
  let correct: jest.Mock;
  let service: ReadingConflictService;

  beforeEach(() => {
    conflict = {
      id: 9, status: ConflictStatus.OPEN, meterCode: 'SMT-1', readingDate: '2026-11-10', existingValue: '500.5000', incomingValue: '777.5000', incomingUnit: 'kWh', incomingRowRef: 'record 1', sourceFileId: null,
      existingReading: { id: 31, approvalStatus: 'approved' }, source: null, rawPayload: null, subMeter: { id: 4 },
    };
    updates = [];
    affected = 1;
    audits = [];
    correct = jest.fn(async () => ({ id: 31 }));
    const conflicts = {
      findOne: jest.fn(async () => conflict),
      update: jest.fn(async (where: Record<string, unknown>, patch: Record<string, unknown>) => {
        updates.push({ where: typeof where === 'object' ? where : { id: where }, patch });
        return { affected: patch.status === ConflictStatus.OPEN ? 1 : affected };
      }),
      count: jest.fn(async () => 3),
    };
    service = new ReadingConflictService(conflicts as never, { correctReading: correct } as never, { record: jest.fn(async (e: Record<string, unknown>) => void audits.push(e)) } as never);
  });

  const resolve = (decision: 'keep_existing' | 'use_incoming', note = 'The meter data server confirmed the value.') => service.resolve(9, { decision, note }, 12);

  it('keep_existing closes the conflict and touches no reading', async () => {
    expect(await resolve('keep_existing')).toEqual({ id: 9, status: 'kept_existing' });
    expect(correct).not.toHaveBeenCalled();
    expect(updates[0].patch).toMatchObject({ status: ConflictStatus.KEPT_EXISTING, resolutionNote: 'The meter data server confirmed the value.' });
    expect(audits[0]).toMatchObject({ action: 'CONFLICT_RESOLVE', entityId: 9, performedBy: 12, newValue: { status: 'kept_existing', incomingValue: '777.5000', meterCode: 'SMT-1' } });
  });

  it('use_incoming corrects the STORED reading through the existing audited correction path (it returns to pending approval), with the conflict as the reason', async () => {
    expect(await resolve('use_incoming')).toEqual({ id: 9, status: 'used_incoming' });
    expect(correct).toHaveBeenCalledWith(31, { value: 777.5, reason: expect.stringMatching(/^Conflict #9: The meter data server/) }, 12);
  });

  it('claims the conflict BEFORE correcting: two reviewers deciding at once cannot both apply a decision', async () => {
    affected = 0; // somebody else got there first
    await expect(resolve('use_incoming')).rejects.toThrow(ConflictException);
    expect(correct).not.toHaveBeenCalled();
  });

  it('a correction that fails puts the conflict back to open (nothing half-resolved)', async () => {
    correct.mockRejectedValueOnce(new Error('reading is locked'));
    await expect(resolve('use_incoming')).rejects.toThrow('reading is locked');
    expect(updates[updates.length - 1].patch).toMatchObject({ status: ConflictStatus.OPEN, resolvedBy: null, resolvedAt: null, resolutionNote: null });
    expect(audits).toEqual([]);
  });

  it('refuses an unknown conflict, an already resolved one, and a correction when the stored reading is gone', async () => {
    const missing = new ReadingConflictService({ findOne: async () => null } as never, {} as never, {} as never);
    await expect(missing.resolve(1, { decision: 'keep_existing', note: 'a long enough note' })).rejects.toThrow(NotFoundException);
    conflict.status = ConflictStatus.KEPT_EXISTING;
    await expect(resolve('keep_existing')).rejects.toThrow(ConflictException);
    conflict.status = ConflictStatus.OPEN;
    conflict.existingReading = null;
    await expect(resolve('use_incoming')).rejects.toThrow(BadRequestException);
    expect(updates).toEqual([]);
  });

  it('lists conflicts newest first by the ENTITY property (a raw column name breaks TypeORM pagination with joins), open ones by default', async () => {
    const calls: Array<[string, unknown?]> = [];
    const qb: Record<string, unknown> = {};
    for (const m of ['leftJoinAndSelect', 'andWhere', 'skip', 'take']) qb[m] = (...args: unknown[]) => { calls.push([m, args[0]]); return qb; };
    qb.orderBy = (...args: unknown[]) => { calls.push(['orderBy', args[0]]); return qb; };
    qb.getManyAndCount = async () => [[{ ...conflict, createdAt: new Date(0), resolvedBy: null }], 1];
    const listing = new ReadingConflictService({ createQueryBuilder: () => qb } as never, {} as never, {} as never);
    const page = await listing.list({ page: 1, limit: 25 } as never);
    expect(calls.find((c) => c[0] === 'orderBy')?.[1]).toBe('c.createdAt');
    expect(calls.some((c) => c[0] === 'andWhere' && /status = :open/.test(String(c[1])))).toBe(true);
    expect(page).toMatchObject({ total: 1, page: 1, limit: 25 });
    expect((page.items[0] as { difference: string }).difference).toBe('277.0000');
  });

  it('counts the open ones', async () => {
    expect(await service.count()).toEqual({ open: 3 });
  });
});
