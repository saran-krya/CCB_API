import { ConflictException } from '@nestjs/common';
import { BLOCKING_EVIDENCE, DuplicateCandidate, MeterDuplicateService, SERIAL_LOCK_WAIT_SECONDS, mergeCandidates, serialLockName } from './meter-duplicate.service';
import { MeterKind, MeterOrigin } from './meter-origin.constants';
import { serialKeySql } from './meter-serial.util';

const hit = (over: Partial<Parameters<typeof mergeCandidates>[0][number]>) => ({
  kind: MeterKind.MASTER, id: 1, code: 'MMT-000001', serialNumber: 'S1', status: 'active', origin: MeterOrigin.CCB, propertyName: 'Tower A', evidence: 'serial_number' as const, ...over,
});

describe('meter duplicate detection', () => {
  describe('mergeCandidates', () => {
    it('merges every piece of evidence about one meter into one candidate', () => {
      const merged = mergeCandidates([hit({ evidence: 'serial_number' }), hit({ evidence: 'dtu_id' }), hit({ evidence: 'serial_number' })]);
      expect(merged).toHaveLength(1);
      expect(merged[0].evidence).toEqual(['serial_number', 'dtu_id']);
    });

    it('keeps a master meter and a sub meter with the same id apart', () => {
      expect(mergeCandidates([hit({ kind: MeterKind.MASTER, id: 5 }), hit({ kind: MeterKind.SUB, id: 5 })])).toHaveLength(2);
    });

    it('marks every piece of evidence a unique index (or the cross-kind serial rule) guards as blocking — the serial number of the OTHER kind of meter included — and a deleted link as not blocking', () => {
      expect(BLOCKING_EVIDENCE).toContain('serial_number_other_category');
      for (const evidence of BLOCKING_EVIDENCE) expect(mergeCandidates([hit({ evidence })])[0].blocksCreate).toBe(true);
      expect(mergeCandidates([hit({ evidence: 'linked_meter_deleted' })])[0].blocksCreate).toBe(false);
    });

    it('lists blocking candidates first, then by kind and id', () => {
      const merged = mergeCandidates([
        hit({ id: 9, evidence: 'linked_meter_deleted' }),
        hit({ kind: MeterKind.SUB, id: 2, evidence: 'master_mbus' }),
        hit({ id: 3, evidence: 'serial_number' }),
      ]);
      expect(merged.map((c: DuplicateCandidate) => `${c.kind}:${c.id}`)).toEqual(['master:3', 'sub:2', 'master:9']);
    });
  });

  describe('MeterDuplicateService.findCandidates', () => {
    const master = (id: number, serial: string, over: Record<string, unknown> = {}) => ({ id, masterMeterCode: `MMT-00000${id}`, serialNumber: serial, status: 'active', origin: MeterOrigin.CCB, property: { name: 'Tower A' }, ...over });
    const sub = (id: number, serial: string, over: Record<string, unknown> = {}) => ({ id, subMeterCode: `SMT-00000${id}`, serialNumber: serial, status: 'active', origin: MeterOrigin.CCB, property: { name: 'Tower A' }, ...over });

    /** A repository whose query builder answers by the WHERE text the service uses (and remembers the parameters); every unlisted condition finds nothing. */
    const repo = (answers: Record<string, unknown[]>, asked: Array<{ sql: string; params?: Record<string, unknown> }> = []) => ({
      createQueryBuilder: () => {
        const qb: any = {
          leftJoinAndSelect: () => qb,
          where: (sql: string, params?: Record<string, unknown>) => { qb.sql = sql; asked.push({ sql, params }); return qb; },
          getMany: async () => answers[qb.sql] ?? [],
        };
        return qb;
      },
    });
    const service = (masters: Record<string, unknown[]>, subs: Record<string, unknown[]> = {}, asked: Array<{ sql: string; params?: Record<string, unknown> }> = []) =>
      new MeterDuplicateService(repo(masters, asked) as never, repo(subs, asked) as never, {} as never);
    const SERIAL = `${serialKeySql('m.serial_number')} = ${serialKeySql(':serial')}`;
    const SUB_SERIAL = `${serialKeySql('s.serial_number')} = ${serialKeySql(':serial')}`;

    it('finds the same serial number in the same table and in the OTHER table — both block, because a serial number is unique across both inventories', async () => {
      const found = await service({ [SERIAL]: [master(1, 'SN-1')] }, { [SUB_SERIAL]: [sub(7, 'sn-1')] }).findCandidates({ kind: MeterKind.MASTER, serialNumber: ' SN-1 ' });

      expect(found.map((c) => [c.kind, c.id, c.evidence, c.blocksCreate])).toEqual([
        [MeterKind.MASTER, 1, ['serial_number'], true],
        [MeterKind.SUB, 7, ['serial_number_other_category'], true],
      ]);
    });

    it('compares the serial number by its KEY, and the DATABASE computes that key on both sides: the probe sends the canonical serial number and the expression, never a key worked out in the code', async () => {
      const asked: Array<{ sql: string; params?: Record<string, unknown> }> = [];
      for (const variant of ['sn 001', ' SN  001 ', 'Sn\t001']) await service({}, {}, asked).findCandidates({ kind: MeterKind.SUB, serialNumber: variant });
      const serialQueries = asked.filter((a) => a.params && 'serial' in a.params);
      expect(serialQueries.length).toBeGreaterThan(0);
      for (const query of serialQueries) expect(query.sql).toContain(serialKeySql(':serial'));
      expect(serialQueries.map((a) => a.params!.serial)).toEqual(expect.arrayContaining(['sn 001', 'SN 001', 'Sn 001']));
    });

    it('reports origin and status so a human can see whose meter it is', async () => {
      const [found] = await service({ [SERIAL]: [master(1, 'SN-1', { origin: MeterOrigin.EXTERNAL, status: 'inactive' })] }).findCandidates({ kind: MeterKind.MASTER, serialNumber: 'SN-1' });
      expect(found).toMatchObject({ origin: MeterOrigin.EXTERNAL, status: 'inactive', propertyName: 'Tower A', code: 'MMT-000001' });
    });

    it('never matches the meter being edited against itself', async () => {
      const found = await service({ [SERIAL]: [master(4, 'SN-1')] }).findCandidates({ kind: MeterKind.MASTER, serialNumber: 'SN-1', excludeId: 4 });
      expect(found).toEqual([]);
    });

    it('a master meter also collides on DTU id, on the property already having a master meter, and on M-Bus address within the property', async () => {
      const found = await service({
        'm.dtu_id = :dtuId': [master(2, 'A')],
        'm.property_id = :propertyId': [master(3, 'B')],
        'm.property_id = :propertyId AND m.m_bus_address = :mBus': [master(3, 'B')],
      }).findCandidates({ kind: MeterKind.MASTER, dtuId: 'DTU-9', propertyId: 11, mBusAddress: '5' });

      expect(found.map((c) => [c.id, c.evidence])).toEqual([[2, ['dtu_id']], [3, ['property_master', 'property_mbus']]]);
      expect(found.every((c) => c.blocksCreate)).toBe(true);
    });

    it('a sub meter collides on M-Bus address under the same master meter', async () => {
      const found = await service({}, { 's.master_meter_id = :masterMeterId AND s.m_bus_address = :mBus': [sub(8, 'Z')] }).findCandidates({ kind: MeterKind.SUB, masterMeterId: 21, mBusAddress: '3' });
      expect(found.map((c) => [c.kind, c.id, c.evidence])).toEqual([[MeterKind.SUB, 8, ['master_mbus']]]);
    });

    it('finds nothing when there is nothing to compare (blank serial, no identifiers)', async () => {
      expect(await service({ [SERIAL]: [master(1, 'x')] }).findCandidates({ kind: MeterKind.MASTER, serialNumber: '   ' })).toEqual([]);
    });
  });

  describe('the serial number guard (across master AND sub meters, soft-deleted ones included)', () => {
    /** A data source whose `query` answers the holder lookup, and whose query runner records the lock traffic. */
    const harness = (holders: Array<{ kind: string; id: number; code: string | null; deleted: number }> = [], lockAnswers: Array<number | null> = []) => {
      const calls: Array<{ sql: string; params: unknown[] }> = [];
      const lockCalls: Array<{ sql: string; params: unknown[] }> = [];
      const queryRunner = {
        connect: jest.fn(async () => undefined),
        release: jest.fn(async () => undefined),
        query: jest.fn(async (sql: string, params: unknown[]) => {
          lockCalls.push({ sql, params });
          if (sql.startsWith('SELECT GET_LOCK')) return [{ ok: lockAnswers.length ? lockAnswers.shift() : 1 }];
          if (sql.includes('information_schema.COLUMNS')) return [{ name: 'utf8mb4_0900_ai_ci' }];
          // the database's verdict on "the same serial number": here, equal after trimming, collapsing whitespace and ignoring case
          if (sql.includes('WEIGHT_STRING')) return [{ k: `key-of-${String(params[0]).replace(/\s+/g, ' ').trim().toLowerCase()}` }];
          return [{ released: 1 }];
        }),
      };
      const dataSource = {
        query: jest.fn(async (sql: string, params: unknown[]) => { calls.push({ sql, params }); return holders; }),
        createQueryRunner: jest.fn(() => queryRunner),
      };
      const service = new MeterDuplicateService({} as never, {} as never, dataSource as never);
      return { service, dataSource, queryRunner, calls, lockCalls };
    };

    it('looks a serial number up by its key in BOTH tables, deleted rows included (the unique indexes count them)', async () => {
      const { service, calls } = harness();
      await service.findSerialHolders('  sn  001 ');
      expect(calls).toHaveLength(1);
      expect(calls[0].sql).toContain('FROM master_meters');
      expect(calls[0].sql).toContain('FROM sub_meters');
      expect(calls[0].sql).not.toMatch(/deleted_at IS NULL/);
      expect(calls[0].sql).toContain(`= ${serialKeySql('?')}`); // the database computes the key of the serial asked about too
      expect(calls[0].params).toEqual(['sn 001', 'sn 001']); // the canonical serial number, in its own case
    });

    it('has nothing to look up for a blank serial number', async () => {
      const { service, dataSource } = harness();
      expect(await service.findSerialHolders('  ')).toEqual([]);
      expect(dataSource.query).not.toHaveBeenCalled();
    });

    it('leaves the meter being written out of the answer', async () => {
      const { service } = harness([{ kind: 'master', id: 4, code: 'MMT-000004', deleted: 0 }, { kind: 'sub', id: 4, code: 'SMT-000004', deleted: 0 }]);
      expect(await service.findSerialHolders('X', { kind: MeterKind.MASTER, id: 4 })).toEqual([{ kind: 'sub', id: 4, code: 'SMT-000004', deleted: false }]);
    });

    it('refuses a serial number a meter of the OTHER kind holds, naming that meter', async () => {
      const { service } = harness([{ kind: 'master', id: 117, code: 'MMT-000117', deleted: 0 }]);
      await expect(service.assertSerialFree(MeterKind.SUB, ' sn 1 ')).rejects.toThrow(/Serial number "sn 1" is already used by a master meter \(MMT-000117\)\. A serial number is unique across master and sub meters\./);
    });

    it('refuses a serial number another meter of the same kind holds, and says when that meter is deleted', async () => {
      const { service } = harness([{ kind: 'sub', id: 9, code: 'SMT-000009', deleted: 1 }]);
      await expect(service.assertSerialFree(MeterKind.SUB, 'S')).rejects.toThrow(/already used by another sub meter \(SMT-000009, deleted\)/);
      await expect(service.assertSerialFree(MeterKind.SUB, 'S')).rejects.toBeInstanceOf(ConflictException);
    });

    it('accepts a serial number nobody holds, and the one the meter itself holds', async () => {
      const free = harness([]);
      await expect(free.service.assertSerialFree(MeterKind.MASTER, 'FREE')).resolves.toBeUndefined();
      const own = harness([{ kind: 'master', id: 5, code: 'MMT-000005', deleted: 0 }]);
      await expect(own.service.assertSerialFree(MeterKind.MASTER, 'OWN', 5)).resolves.toBeUndefined();
    });

    describe('withSerialLock — one writer at a time per serial number', () => {
      it('takes the locks in a fixed order, runs the work, and releases them AFTER it', async () => {
        const { service, queryRunner, lockCalls } = harness();
        const order: string[] = [];
        const result = await service.withSerialLock(['b-2', 'A-1', 'a-1'], async () => { order.push('work'); return 42; });

        expect(result).toBe(42);
        const gets = lockCalls.filter((c) => c.sql.startsWith('SELECT GET_LOCK'));
        expect(gets.map((c) => c.params[0])).toEqual([serialLockName('key-of-a-1'), serialLockName('key-of-b-2')]); // 'a-1' and 'A-1' are one key; sorted, so two writers can never wait on each other
        expect(gets.every((c) => c.params[1] === SERIAL_LOCK_WAIT_SECONDS)).toBe(true);
        const firstRelease = lockCalls.findIndex((c) => c.sql.startsWith('SELECT RELEASE_LOCK'));
        expect(firstRelease).toBeGreaterThan(lockCalls.findIndex((c) => c.sql.startsWith('SELECT GET_LOCK')));
        expect(lockCalls.filter((c) => c.sql.startsWith('SELECT RELEASE_LOCK'))).toHaveLength(2);
        expect(order).toEqual(['work']);
        expect(queryRunner.release).toHaveBeenCalledTimes(1);
      });

      it('asks the DATABASE which serial numbers are the same: the lock key is the hash of the collation sort key of the serial number\'s key, computed from the canonical serial number', async () => {
        const { service, lockCalls } = harness();
        await service.withSerialLock([' b  2 ', 'A-1'], async () => undefined);

        const keyQueries = lockCalls.filter((c) => c.sql.includes('WEIGHT_STRING'));
        expect(keyQueries.map((c) => c.params)).toEqual([['b 2'], ['A-1']]);
        for (const query of keyQueries) {
          expect(query.sql).toContain(serialKeySql('CONVERT(? USING utf8mb4)'));
          expect(query.sql).toMatch(/SHA2\(HEX\(WEIGHT_STRING\(.* COLLATE utf8mb4_0900_ai_ci\)\), 256\)/);
        }
        expect(lockCalls.filter((c) => c.sql.includes('information_schema.COLUMNS'))).toHaveLength(1);
      });

      it('two spellings the database treats as one share ONE lock; spellings it keeps apart do not', async () => {
        const { service, lockCalls } = harness();
        await service.withSerialLock(['SN 001', ' sn   001 ', 'SN-001'], async () => undefined);
        expect(lockCalls.filter((c) => c.sql.startsWith('SELECT GET_LOCK'))).toHaveLength(2);
      });

      it('reads the collation once, however many writes follow', async () => {
        const { service, lockCalls } = harness();
        await service.withSerialLock(['A'], async () => undefined);
        await service.withSerialLock(['B'], async () => undefined);
        expect(lockCalls.filter((c) => c.sql.includes('information_schema.COLUMNS'))).toHaveLength(1);
      });

      it('runs the work with no lock at all when there is no serial number to protect', async () => {
        const { service, dataSource } = harness();
        expect(await service.withSerialLock([null, undefined, '  '], async () => 'done')).toBe('done');
        expect(dataSource.createQueryRunner).not.toHaveBeenCalled();
      });

      it('gives a plain 409 when another writer holds the lock, runs nothing, and releases what it had taken', async () => {
        const { service, queryRunner, lockCalls } = harness([], [1, 0]);
        const work = jest.fn(async () => 'never');
        await expect(service.withSerialLock(['A', 'B'], work)).rejects.toThrow(/Another change to this serial number is in progress/);
        expect(work).not.toHaveBeenCalled();
        expect(lockCalls.filter((c) => c.sql.startsWith('SELECT RELEASE_LOCK'))).toHaveLength(1); // the first one it did get
        expect(queryRunner.release).toHaveBeenCalledTimes(1);
      });

      it('releases the locks when the work fails', async () => {
        const { service, queryRunner, lockCalls } = harness();
        await expect(service.withSerialLock(['A'], async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        expect(lockCalls.filter((c) => c.sql.startsWith('SELECT RELEASE_LOCK'))).toHaveLength(1);
        expect(queryRunner.release).toHaveBeenCalledTimes(1);
      });
    });
  });
});
