import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { DataSource, EntityManager, QueryRunner, Repository } from 'typeorm';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { MeterKind, MeterOrigin } from './meter-origin.constants';
import { canonicalSerial, serialKeySql, serialTokenSql } from './meter-serial.util';

/**
 * Why a meter that already exists is a possible duplicate of one about to be created.
 *   serial_number                 same serial number in the same table (the unique index refuses the new record)
 *   serial_number_other_category  the serial number belongs to a meter of the OTHER kind (a master meter's serial on a sub meter or the reverse). A serial number is unique ACROSS both inventories,
 *                                 so this blocks the new record too (it was only a warning before 2026-11-30)
 *   dtu_id                        a master meter with the same DTU id (unique)
 *   property_mbus                 a master meter of the same property with the same M-Bus address (unique)
 *   property_master               the property already has a master meter (unique: one master meter per property)
 *   master_mbus                   a sub meter of the same master meter with the same M-Bus address (unique)
 *   linked_meter_deleted          the CCB meter this external record was linked to no longer exists (not a duplicate: the reason the record is held)
 */
export type DuplicateEvidence = 'serial_number' | 'serial_number_other_category' | 'dtu_id' | 'property_mbus' | 'property_master' | 'master_mbus' | 'linked_meter_deleted';

/** The evidence that stops a new record being created next to the meter: a unique index guards it (or, for a serial number of the other kind, the rule that a serial number is unique across both inventories). */
export const BLOCKING_EVIDENCE: readonly DuplicateEvidence[] = ['serial_number', 'serial_number_other_category', 'dtu_id', 'property_mbus', 'property_master', 'master_mbus'];

export interface DuplicateProbe {
  kind: MeterKind;
  serialNumber?: string | null;
  dtuId?: string | null;
  mBusAddress?: string | null;
  /** Master meters: the property the new meter would belong to. */
  propertyId?: number | null;
  /** Sub meters: the master meter the new meter would belong to. */
  masterMeterId?: number | null;
  /** The meter being edited, so it never matches itself. */
  excludeId?: number;
}

export interface DuplicateCandidate {
  kind: MeterKind;
  id: number;
  /** The meter's own code (master_meters.master_meter_code / sub_meters.sub_meter_code). */
  code: string | null;
  serialNumber: string | null;
  status: string;
  origin: MeterOrigin;
  propertyName: string | null;
  evidence: DuplicateEvidence[];
  /** True when any of the evidence stops the new record being created next to this one. */
  blocksCreate: boolean;
}

/** A meter, of either kind, that holds a serial number (soft-deleted ones included: the unique indexes count them). */
export interface SerialHolder {
  kind: MeterKind;
  id: number;
  /** The meter's own code (master_meters.master_meter_code / sub_meters.sub_meter_code). */
  code: string | null;
  deleted: boolean;
}

type Hit = Omit<DuplicateCandidate, 'evidence' | 'blocksCreate'> & { evidence: DuplicateEvidence };

/** How long a writer waits for another writer of the same serial number (seconds) before it gives up with a plain "try again". */
export const SERIAL_LOCK_WAIT_SECONDS = 10;

/** The advisory lock name of one serial key (MySQL allows 64 characters): a hash, so a long or odd serial number never matters. */
export const serialLockName = (key: string): string => `ccb:meter-serial:${createHash('sha1').update(key).digest('hex')}`;

/** Pure: one candidate per meter, with every piece of evidence that points at it (in a stable order). */
export function mergeCandidates(hits: readonly Hit[]): DuplicateCandidate[] {
  const byMeter = new Map<string, DuplicateCandidate>();
  for (const { evidence, ...meter } of hits) {
    const key = `${meter.kind}:${meter.id}`;
    const existing = byMeter.get(key);
    if (existing) {
      if (!existing.evidence.includes(evidence)) existing.evidence.push(evidence);
    } else {
      byMeter.set(key, { ...meter, evidence: [evidence], blocksCreate: false });
    }
  }
  const result = [...byMeter.values()];
  for (const candidate of result) candidate.blocksCreate = candidate.evidence.some((e) => BLOCKING_EVIDENCE.includes(e));
  return result.sort((a, b) => Number(b.blocksCreate) - Number(a.blocksCreate) || a.kind.localeCompare(b.kind) || a.id - b.id);
}

const clean = (value: string | null | undefined): string | null => {
  const text = (value ?? '').trim();
  return text === '' ? null : text;
};

const KIND_LABEL: Record<MeterKind, string> = { [MeterKind.MASTER]: 'master meter', [MeterKind.SUB]: 'sub meter' };

/**
 * Finds the meters a new (or edited) meter may duplicate, and guards the serial number. Read-only except for the advisory lock: it only ever answers "which meters look like this one, and why" — what
 * to do about it is decided by the caller (the register form warns; the external sync holds the record for an administrator's review and never claims or overwrites the match).
 *
 * Serial numbers are compared by their KEY (meter-serial.util.ts: trimmed, whitespace collapsed, upper case — computed by the database on both sides of every comparison) across BOTH tables, and a
 * serial number is unique across both inventories. The
 * database's own unique indexes enforce it per table (UQ_*_serial_number on the raw value, UQ_*_serial_key on the key); across the two tables nothing in MySQL can, so every writer takes the
 * serial's advisory lock (`withSerialLock`), checks the other table inside its transaction (`assertSerialFree`) and only then writes — two concurrent imports of the same serial on a master and a
 * sub meter are serialised, and the second one sees the first.
 */
@Injectable()
export class MeterDuplicateService {
  constructor(
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    private readonly dataSource: DataSource,
  ) {}

  async findCandidates(probe: DuplicateProbe): Promise<DuplicateCandidate[]> {
    const hits: Hit[] = [];
    const serial = canonicalSerial(probe.serialNumber);
    const dtuId = clean(probe.dtuId);
    const mBus = clean(probe.mBusAddress);

    const master = () => this.masterMeters.createQueryBuilder('m').leftJoinAndSelect('m.property', 'p');
    const sub = () => this.subMeters.createQueryBuilder('s').leftJoinAndSelect('s.property', 'p');
    const fromMaster = (m: MasterMeter, evidence: DuplicateEvidence): Hit => ({
      kind: MeterKind.MASTER, id: m.id, code: m.masterMeterCode ?? null, serialNumber: m.serialNumber ?? null, status: m.status, origin: m.origin, propertyName: m.property?.name ?? null, evidence,
    });
    const fromSub = (s: SubMeter, evidence: DuplicateEvidence): Hit => ({
      kind: MeterKind.SUB, id: s.id, code: s.subMeterCode ?? null, serialNumber: s.serialNumber ?? null, status: s.status, origin: s.origin, propertyName: s.property?.name ?? null, evidence,
    });
    const self = (kind: MeterKind, id: number) => probe.excludeId !== undefined && probe.kind === kind && probe.excludeId === id;

    if (serial) {
      const [masters, subs] = await Promise.all([
        master().where(`${serialKeySql('m.serial_number')} = ${serialKeySql(':serial')}`, { serial }).getMany(),
        sub().where(`${serialKeySql('s.serial_number')} = ${serialKeySql(':serial')}`, { serial }).getMany(),
      ]);
      for (const m of masters) if (!self(MeterKind.MASTER, m.id)) hits.push(fromMaster(m, probe.kind === MeterKind.MASTER ? 'serial_number' : 'serial_number_other_category'));
      for (const s of subs) if (!self(MeterKind.SUB, s.id)) hits.push(fromSub(s, probe.kind === MeterKind.SUB ? 'serial_number' : 'serial_number_other_category'));
    }

    if (probe.kind === MeterKind.MASTER) {
      if (dtuId) for (const m of await master().where('m.dtu_id = :dtuId', { dtuId }).getMany()) if (!self(MeterKind.MASTER, m.id)) hits.push(fromMaster(m, 'dtu_id'));
      if (probe.propertyId) {
        for (const m of await master().where('m.property_id = :propertyId', { propertyId: probe.propertyId }).getMany()) if (!self(MeterKind.MASTER, m.id)) hits.push(fromMaster(m, 'property_master'));
        if (mBus) {
          for (const m of await master().where('m.property_id = :propertyId AND m.m_bus_address = :mBus', { propertyId: probe.propertyId, mBus }).getMany()) {
            if (!self(MeterKind.MASTER, m.id)) hits.push(fromMaster(m, 'property_mbus'));
          }
        }
      }
    } else if (probe.masterMeterId && mBus) {
      for (const s of await sub().where('s.master_meter_id = :masterMeterId AND s.m_bus_address = :mBus', { masterMeterId: probe.masterMeterId, mBus }).getMany()) {
        if (!self(MeterKind.SUB, s.id)) hits.push(fromSub(s, 'master_mbus'));
      }
    }
    return mergeCandidates(hits);
  }

  /**
   * Every meter, of either kind, that holds this serial number (by key, compared in SQL). Raw SQL on purpose: a soft-deleted meter still holds its serial number (the unique indexes count it), so it is listed too.
   * `exclude` is the meter being written. `manager`: the caller's own transaction.
   */
  async findSerialHolders(serial: string | null | undefined, exclude?: { kind: MeterKind; id: number }, manager?: EntityManager): Promise<SerialHolder[]> {
    const canonical = canonicalSerial(serial);
    if (canonical === null) return [];
    const runner = manager ?? this.dataSource;
    const stored = serialKeySql('serial_number');
    const wanted = serialKeySql('?'); // the key of the serial number asked about, computed by the database exactly as it computes the stored ones
    const rows: Array<{ kind: MeterKind; id: number | string; code: string | null; deleted: number | string }> = await runner.query(
      `SELECT 'master' AS kind, id, master_meter_code AS code, (deleted_at IS NOT NULL) AS deleted FROM master_meters WHERE ${stored} = ${wanted}
       UNION ALL
       SELECT 'sub' AS kind, id, sub_meter_code AS code, (deleted_at IS NOT NULL) AS deleted FROM sub_meters WHERE ${stored} = ${wanted}`,
      [canonical, canonical],
    );
    return rows
      .map((row) => ({ kind: row.kind, id: Number(row.id), code: row.code ?? null, deleted: Number(row.deleted) === 1 }))
      .filter((holder) => !(exclude && holder.kind === exclude.kind && holder.id === exclude.id));
  }

  /** Refuses a serial number another meter (of either kind) already holds, naming that meter. Nothing is written. */
  async assertSerialFree(kind: MeterKind, serial: string | null | undefined, excludeId?: number, manager?: EntityManager): Promise<void> {
    const holders = await this.findSerialHolders(serial, excludeId === undefined ? undefined : { kind, id: excludeId }, manager);
    if (holders.length === 0) return;
    const holder = holders[0];
    const where = holder.kind === kind ? `another ${KIND_LABEL[holder.kind]}` : `a ${KIND_LABEL[holder.kind]}`;
    throw new ConflictException(
      `Serial number "${canonicalSerial(serial)}" is already used by ${where} (${holder.code ?? `#${holder.id}`}${holder.deleted ? ', deleted' : ''}). A serial number is unique across master and sub meters.`,
    );
  }

  /** The collation the serial numbers are compared under — the one `serial_number` carries — read once. Validated before it is put into SQL. */
  private serialCollation: Promise<string> | undefined;

  private collationOfSerials(runner: QueryRunner): Promise<string> {
    if (!this.serialCollation) {
      this.serialCollation = runner
        .query("SELECT COLLATION_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'master_meters' AND COLUMN_NAME = 'serial_number'")
        .then((rows: Array<{ name?: string | null }>) => {
          const name = String(rows[0]?.name ?? '');
          if (!/^[a-z0-9_]+$/i.test(name)) throw new Error(`The collation of master_meters.serial_number could not be read (got "${name}").`);
          return name;
        })
        .catch((error: unknown) => {
          this.serialCollation = undefined;
          throw error;
        });
    }
    return this.serialCollation;
  }

  /**
   * The lock keys of these serial numbers, computed BY THE DATABASE: the hash of the collation's sort key of each serial number's key. Two serial numbers the database treats as one (case, accents, full-width
   * forms, another script's digits, ß and SS …) get the same lock key, whatever the spelling and however exotic — which no normalisation written in the code can promise. Unique, sorted.
   */
  private async lockKeys(runner: QueryRunner, serials: readonly string[]): Promise<string[]> {
    const collation = await this.collationOfSerials(runner);
    const sql = `SELECT ${serialTokenSql('CONVERT(? USING utf8mb4)', collation)} AS k`;
    const keys = new Set<string>();
    for (const serial of serials) {
      const rows: Array<{ k: string | null }> = await runner.query(sql, [serial]);
      if (rows[0]?.k) keys.add(rows[0].k);
    }
    return [...keys].sort();
  }

  /**
   * Runs `work` while holding the advisory lock of each serial number given (in a fixed order, so two writers can never wait on each other), and releases the locks afterwards — AFTER the work has
   * committed, so the next writer reads what this one wrote. The locks live on a connection of their own, apart from the transaction `work` opens. A writer that cannot get a lock in time gets a plain 409.
   * Which serial numbers count as "the same" is the database's call (see lockKeys).
   */
  async withSerialLock<T>(serials: ReadonlyArray<string | null | undefined>, work: () => Promise<T>): Promise<T> {
    const wanted = [...new Set(serials.map((serial) => canonicalSerial(serial)).filter((serial): serial is string => serial !== null))];
    if (wanted.length === 0) return work();
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    const taken: string[] = [];
    try {
      const keys = await this.lockKeys(runner, wanted);
      for (const key of keys) {
        const name = serialLockName(key);
        const rows: Array<{ ok: number | string | null }> = await runner.query('SELECT GET_LOCK(?, ?) AS ok', [name, SERIAL_LOCK_WAIT_SECONDS]);
        if (Number(rows[0]?.ok) !== 1) throw new ConflictException('Another change to this serial number is in progress. Try again in a moment.');
        taken.push(name);
      }
      return await work();
    } finally {
      for (const name of taken.reverse()) await runner.query('SELECT RELEASE_LOCK(?)', [name]).catch(() => undefined);
      await runner.release();
    }
  }
}
