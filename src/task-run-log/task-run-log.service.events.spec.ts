import { Logger } from '@nestjs/common';
import type { RequestContextService } from '../common/context/request-context';
import { TaskRunLog } from './entities/task-run-log.entity';
import { TaskRunKind, TaskRunStatus } from './entities/task-run.enums';
import { EVENT_COLUMNS_RETRY_MS, TaskRunLogService } from './task-run-log.service';

describe('TaskRunLogService — event code, template key and outcome of an e-mail attempt', () => {
  let repo: { create: jest.Mock; save: jest.Mock; update: jest.Mock };
  let service: TaskRunLogService;

  beforeEach(() => {
    repo = { create: jest.fn((data) => data), save: jest.fn(async (row) => ({ ...row, id: 5 })), update: jest.fn().mockResolvedValue({ affected: 1 }) };
    service = new TaskRunLogService(repo as never, { get: jest.fn().mockReturnValue(undefined) } as unknown as RequestContextService);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('writes the event code and the template key with the running row, and null for a job that has neither', async () => {
    await service.record('email:account invitation', async () => ({ sent: true }), { kind: TaskRunKind.EMAIL, eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION' });
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION' }));
    await service.record('billing-cycle:run', async () => 1);
    expect(repo.create).toHaveBeenLastCalledWith(expect.objectContaining({ eventCode: null, templateKey: null }));
  });

  it('stores the outcome the caller derives from the result, on the finishing update', async () => {
    await service.record('email:x', async () => ({ sent: false }), { kind: TaskRunKind.EMAIL, outcome: (r) => (r.sent ? 'sent' : 'failed'), isFailure: (r) => !r.sent });
    expect(repo.update).toHaveBeenCalledWith(5, expect.objectContaining({ status: TaskRunStatus.FAILED, outcome: 'failed' }));
  });

  it('a deliberate skip is a succeeded run with the outcome "skipped" and the reason as its summary', async () => {
    await service.record('email:x', async () => 'skipped', { kind: TaskRunKind.EMAIL, outcome: () => 'skipped', summarize: () => 'Skipped: the event is switched off' });
    expect(repo.update).toHaveBeenCalledWith(5, expect.objectContaining({ status: TaskRunStatus.SUCCEEDED, outcome: 'skipped', resultSummary: 'Skipped: the event is switched off' }));
  });

  it('records a throwing e-mail attempt as failed and still rethrows', async () => {
    await expect(service.record('email:x', async () => { throw new Error('boom'); }, { kind: TaskRunKind.EMAIL, outcome: () => 'sent' })).rejects.toThrow('boom');
    expect(repo.update).toHaveBeenCalledWith(5, expect.objectContaining({ status: TaskRunStatus.FAILED, outcome: 'failed' }));
  });

  it('writes no outcome at all for a job that did not ask for one (scheduled jobs are recorded exactly as before)', async () => {
    await service.record('billing-cycle:run', async () => 1);
    expect(repo.update.mock.calls[0][1]).not.toHaveProperty('outcome');
  });

  it('a broken outcome callback is swallowed — it never turns a success into a failure', async () => {
    const result = await service.record('email:x', async () => 7, { kind: TaskRunKind.EMAIL, outcome: () => { throw new Error('bad callback'); } });
    expect(result).toBe(7);
    expect(repo.update).toHaveBeenCalledWith(5, expect.objectContaining({ status: TaskRunStatus.SUCCEEDED }));
    expect(repo.update.mock.calls[0][1]).not.toHaveProperty('outcome');
  });
});

// The staged migration 1799100000000-AddEmailEventBindings adds the three e-mail event columns. The API does not depend on it: against a database that does not have them
// yet, every run is still recorded (docs/EMAIL_EVENT_ASSIGNMENTS.md §5).
describe('TaskRunLogService — a database the e-mail event migration has not reached yet', () => {
  const unknownColumn = Object.assign(new Error("Unknown column 'event_code' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 });
  const NOW = new Date('2026-11-24T10:00:00.000Z');
  let repo: { create: jest.Mock; save: jest.Mock; update: jest.Mock; createQueryBuilder: jest.Mock };
  let chain: { insert: jest.Mock; into: jest.Mock; values: jest.Mock; execute: jest.Mock };
  let service: TaskRunLogService;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    chain = { insert: jest.fn(), into: jest.fn(), values: jest.fn(), execute: jest.fn().mockResolvedValue({ identifiers: [{ id: 9 }] }) };
    chain.insert.mockReturnValue(chain);
    chain.into.mockReturnValue(chain);
    chain.values.mockReturnValue(chain);
    repo = {
      create: jest.fn((data) => data),
      save: jest.fn().mockRejectedValue(unknownColumn),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => chain),
    };
    service = new TaskRunLogService(repo as never, { get: jest.fn().mockReturnValue(undefined) } as unknown as RequestContextService);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('records the run through an explicit column list — without the e-mail event columns — and finishes that very row', async () => {
    await service.record('email:account invitation', async () => ({ sent: true }), { kind: TaskRunKind.EMAIL, eventCode: 'STAFF_INVITED', templateKey: 'STAFF_INVITATION', outcome: () => 'sent' });

    expect(chain.into).toHaveBeenCalledWith(TaskRunLog, ['kind', 'taskName', 'status', 'startedAt', 'recipientDomain', 'requestId']);
    const written = chain.values.mock.calls[0][0] as Record<string, unknown>;
    expect(written).toMatchObject({ taskName: 'email:account invitation', kind: TaskRunKind.EMAIL, status: TaskRunStatus.RUNNING });
    expect(written).not.toHaveProperty('eventCode');
    expect(written).not.toHaveProperty('templateKey');
    // the finishing update is for the row just written, and (the columns being missing) leaves the outcome out
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update.mock.calls[0][0]).toBe(9);
    expect(repo.update.mock.calls[0][1]).toMatchObject({ status: TaskRunStatus.SUCCEEDED });
    expect(repo.update.mock.calls[0][1]).not.toHaveProperty('outcome');
  });

  it('says so once, and does not try the missing columns again until the retry window has passed — then notices a migration applied meanwhile', async () => {
    await service.record('billing-cycle:run', async () => 1);
    await service.record('billing-cycle:run', async () => 2);
    expect(repo.save).toHaveBeenCalledTimes(1); // the second run went straight to the explicit column list
    expect(chain.execute).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('1799100000000-AddEmailEventBindings');

    jest.setSystemTime(new Date(NOW.getTime() + EVENT_COLUMNS_RETRY_MS));
    repo.save.mockResolvedValueOnce({ id: 11 }); // the migration has been applied by now
    await service.record('billing-cycle:run', async () => 3);
    expect(repo.save).toHaveBeenCalledTimes(2);
    expect(chain.execute).toHaveBeenCalledTimes(2);
    expect(repo.update.mock.calls[2][0]).toBe(11);
  });

  it('a failure that is not about the columns is still logged and never turns into the fallback write', async () => {
    repo.save.mockRejectedValue(new Error('db unreachable'));

    await service.record('billing-cycle:run', async () => 1);

    expect(chain.execute).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
    expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining('db unreachable'));
  });

  it('finishes an e-mail run without the outcome when only that column turns out to be missing', async () => {
    repo.save.mockResolvedValue({ id: 5 });
    repo.update.mockRejectedValueOnce(unknownColumn);

    await service.record('email:x', async () => ({ sent: true }), { kind: TaskRunKind.EMAIL, outcome: () => 'sent' });

    expect(repo.update).toHaveBeenCalledTimes(2);
    expect(repo.update.mock.calls[0][1]).toMatchObject({ outcome: 'sent' });
    expect(repo.update.mock.calls[1][1]).toMatchObject({ status: TaskRunStatus.SUCCEEDED });
    expect(repo.update.mock.calls[1][1]).not.toHaveProperty('outcome');
  });
});
