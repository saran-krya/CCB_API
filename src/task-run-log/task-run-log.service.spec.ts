import { Logger } from '@nestjs/common';
import { TaskRunLogService } from './task-run-log.service';
import { TaskRunKind, TaskRunStatus } from './entities/task-run.enums';
import type { RequestContextService } from '../common/context/request-context';

const NOW = new Date('2026-11-14T10:00:00.000Z');

describe('TaskRunLogService', () => {
  let repo: { create: jest.Mock; save: jest.Mock; update: jest.Mock };
  let requestContext: { get: jest.Mock };
  let service: TaskRunLogService;

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
    repo = {
      create: jest.fn((data) => data),
      save: jest.fn(async (row) => ({ ...row, id: 1 })),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    requestContext = { get: jest.fn().mockReturnValue(undefined) };
    service = new TaskRunLogService(
      repo as unknown as import('typeorm').Repository<import('./entities/task-run-log.entity').TaskRunLog>,
      requestContext as unknown as RequestContextService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('writes a `running` row before calling the wrapped function', async () => {
    let sawRunningRowBeforeCall = false;
    const fn = jest.fn(async () => {
      sawRunningRowBeforeCall = repo.save.mock.calls.length === 1 && repo.save.mock.calls[0][0].status === TaskRunStatus.RUNNING;
      return 'ok';
    });

    await service.record('my-task', fn);

    expect(sawRunningRowBeforeCall).toBe(true);
    expect(repo.save).toHaveBeenCalledTimes(1);
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ taskName: 'my-task', kind: TaskRunKind.SCHEDULED_JOB, status: TaskRunStatus.RUNNING }),
    );
  });

  it('defaults `kind` to SCHEDULED_JOB when not specified', async () => {
    await service.record('my-task', async () => undefined);
    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ kind: TaskRunKind.SCHEDULED_JOB }));
  });

  it('updates the same row to `succeeded` with a duration and null summary on a plain success', async () => {
    const result = await service.record('my-task', async () => {
      jest.setSystemTime(new Date(NOW.getTime() + 250));
      return 42;
    });

    expect(result).toBe(42);
    expect(repo.update).toHaveBeenCalledTimes(1);
    const [id, patch] = repo.update.mock.calls[0];
    expect(id).toBe(1);
    expect(patch.status).toBe(TaskRunStatus.SUCCEEDED);
    expect(patch.durationMs).toBe(250);
    expect(patch.resultSummary).toBeNull();
  });

  it('derives the success summary from the optional `summarize` callback', async () => {
    await service.record('my-task', async () => ({ count: 3 }), { summarize: (r) => `${r.count} processed` });

    const patch = repo.update.mock.calls[0][1];
    expect(patch.status).toBe(TaskRunStatus.SUCCEEDED);
    expect(patch.resultSummary).toBe('3 processed');
  });

  it('truncates a summary longer than 500 characters', async () => {
    const longSummary = 'x'.repeat(600);
    await service.record('my-task', async () => 'ok', { summarize: () => longSummary });

    const patch = repo.update.mock.calls[0][1];
    expect(patch.resultSummary!.length).toBe(500);
    expect(patch.resultSummary!.endsWith('…')).toBe(true);
  });

  it('swallows an error thrown by `summarize` itself and still records success', async () => {
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    const result = await service.record('my-task', async () => 'ok', {
      summarize: () => {
        throw new Error('summarize boom');
      },
    });

    expect(result).toBe('ok');
    const patch = repo.update.mock.calls[0][1];
    expect(patch.status).toBe(TaskRunStatus.SUCCEEDED);
    expect(patch.resultSummary).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('summarize boom'));
  });

  it('records a run as `failed` (via `isFailure`) without the wrapped function throwing, and returns its result unchanged', async () => {
    const mailResult = { sent: false, error: 'SMTP rejected' };

    const result = await service.record('email:invitation', async () => mailResult, {
      kind: TaskRunKind.EMAIL,
      isFailure: (r) => !r.sent,
      summarize: (r) => r.error ?? null,
    });

    expect(result).toBe(mailResult); // never altered — record() only observes
    const patch = repo.update.mock.calls[0][1];
    expect(patch.status).toBe(TaskRunStatus.FAILED);
    expect(patch.resultSummary).toBe('SMTP rejected');
  });

  it('records a `failed` run and RE-THROWS when the wrapped function throws', async () => {
    const boom = new Error('scheduler boom');

    await expect(
      service.record('my-task', async () => {
        throw boom;
      }),
    ).rejects.toThrow(boom);

    expect(repo.update).toHaveBeenCalledTimes(1);
    const patch = repo.update.mock.calls[0][1];
    expect(patch.status).toBe(TaskRunStatus.FAILED);
    expect(patch.resultSummary).toBe('scheduler boom');
  });

  it('coerces a non-Error rejection to a string rather than losing it', async () => {
    await expect(
      service.record('my-task', async () => {
        throw 'a plain string rejection';
      }),
    ).rejects.toBe('a plain string rejection');

    const patch = repo.update.mock.calls[0][1];
    expect(patch.resultSummary).toBe('a plain string rejection');
  });

  it('stores `recipientDomain` on the starting row when given one', async () => {
    await service.record('email:invitation', async () => ({ sent: true }), {
      kind: TaskRunKind.EMAIL,
      recipientDomain: 'example.com',
    });

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ recipientDomain: 'example.com' }));
  });

  it('stores the ambient request id on the starting row when a request context is active (a request-triggered run)', async () => {
    requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', requestId: 'req-77' });

    await service.record('email:invitation', async () => ({ sent: true }), { kind: TaskRunKind.EMAIL });

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'req-77' }));
  });

  it('gracefully stores a null request id — never throws — when there is no active request context (every ordinary @Cron run)', async () => {
    requestContext.get.mockReturnValue(undefined);

    await service.record('session-retention:sweep', async () => undefined);

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ requestId: null }));
  });

  it('still calls the wrapped function and still rethrows even when the starting INSERT itself fails', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    repo.save.mockRejectedValueOnce(new Error('db unreachable'));
    const fn = jest.fn().mockResolvedValue('still ran');

    const result = await service.record('my-task', fn);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(result).toBe('still ran');
    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('db unreachable'));
    // No row id was ever obtained, so there is nothing to update — the finishing write is skipped, not retried against a bad id.
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('logs (and does not rethrow) a failure to write the finishing update, while the wrapped function result/error is unaffected', async () => {
    const errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    repo.update.mockRejectedValueOnce(new Error('update failed'));

    const result = await service.record('my-task', async () => 'ok');

    expect(result).toBe('ok');
    expect(errorLogSpy).toHaveBeenCalledWith(expect.stringContaining('update failed'));
  });
});
