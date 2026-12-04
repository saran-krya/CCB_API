import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { AuditService } from '../../audit/audit.service';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../audit/audit.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { Actor } from '../../common/security/actor';
import { generateBusinessCode } from '../../common/utils/business-code.util';
import { isDuplicateKeyError } from '../../common/utils/db-error.util';
import { MasterMeter } from './entities/master-meter.entity';
import { SubMeter } from './entities/sub-meter.entity';
import { MeterDuplicateService, DuplicateCandidate } from './meter-duplicate.service';
import { MeterMasterDataService } from './meter-master-data.service';
import { MASTER_METER_SYNC_FIELDS, METER_CODE_PREFIX, MeterKind, MeterOrigin, SUB_METER_SYNC_FIELDS } from './meter-origin.constants';
import { canonicalSerial, readTextField } from './meter-serial.util';

/** What a caller may hang on the creation of a meter. */
export interface MeterCreateOptions {
  /**
   * Runs INSIDE the transaction that creates the meter, after the meter and its audit entry are written. The sync engine writes the external-id mapping here, and the review resolution writes its
   * mapping and its decision here, so a meter and the record that says where it came from exist together or not at all — a failure of either rolls both back (no orphan meter, no duplicate on retry).
   */
  afterCreate?: (manager: EntityManager, created: { id: number }) => Promise<void>;
}

/**
 * What the integration sync engine needs from an inventory table, for one kind of meter. It is the same three calls the Community / Property / Unit services offer the engine
 * (create, update, findOneEntity) plus the duplicate probe the engine runs BEFORE it creates anything, the existence check that tells a live link from a dangling one, and the validation the
 * engine runs before it probes.
 *
 * What a handler does NOT do, by construction: it never sets a status, never changes a property / master meter / unit, never writes `meter_assignments`, a reading or a bill. A meter
 * it creates is in stock (a sub meter has no unit); it is installed only by an administrator through MeterAssignmentService. A record a source stops sending is never touched
 * (the engine only ever calls create and update).
 *
 * WHAT A SOURCE-OWNED UPDATE DOES (explicit, so it is predictable):
 *   - only the fields the source owns (MASTER/SUB_METER_SYNC_FIELDS, narrowed by the source's ownership rules) are ever written; everything else on the meter is CCB's;
 *   - a field the source did not send is left alone; an optional field it sent as null is cleared (text is written exactly as sent, whitespace included; a whitespace-only identifier is "no value"); the SERIAL NUMBER
 *     sent blank is refused (the meter keeps the one it has);
 *   - `technicalDetails` is replaced as a whole, not merged;
 *   - what was written is reported back (`changedFields`) and audited with the old and the new values.
 */
export interface MeterSyncHandler {
  readonly kind: MeterKind;
  /** The owned values as they would be stored; throws a field-specific 400 for a value that cannot be stored (wrong type, too long, not on its list, too large). Writes nothing. */
  validate(dto: Record<string, unknown>): Promise<Record<string, unknown>>;
  create(dto: Record<string, unknown>, actorId?: number, actor?: Actor, options?: MeterCreateOptions): Promise<{ id: number }>;
  /** `changed: false` = the meter already held everything the source sent, so nothing was written (and no audit entry made). `changedFields` names what WAS written. */
  update(id: number, dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number; changed: boolean; changedFields: string[] }>;
  findOneEntity(id: number): Promise<{ id: number }>;
  /** Whether the meter is still there (a soft-deleted or hard-deleted meter is not). */
  exists(id: number): Promise<boolean>;
  /** `parentEntityId`: the master meter a SUB meter belongs to, already resolved by the engine (a master meter has no parent: null). */
  findDuplicateCandidates(fields: Record<string, unknown>, parentEntityId: number | null): Promise<DuplicateCandidate[]>;
  /** What the source would write for these fields, without writing or throwing: the stored form, or the reason it would be refused. */
  preview(dto: Record<string, unknown>): Promise<{ values: Record<string, unknown>; errors: string[] }>;
  /** The meter's current values of the fields a source may own (null for a meter that is not there), for showing what a link would change. */
  currentValues(id: number): Promise<Record<string, unknown> | null>;
}

const UNIQUE_INDEX_MESSAGES: Record<string, string> = {
  UQ_master_meters_serial_number: 'Serial number is already used by another master meter',
  UQ_master_meters_serial_key: 'Serial number is already used by another master meter',
  UQ_master_meters_dtu_id: 'DTU id is already used by another master meter',
  UQ_master_meters_property_mbus: 'M-Bus address is already used by another master meter of the same property',
  UQ_master_meters_property_id: 'This property already has a master meter',
  UQ_master_meters_master_meter_code: 'Master meter code is already used by another master meter',
  UQ_sub_meters_sub_meter_code: 'Sub meter code is already used by another sub meter',
  UQ_sub_meters_serial_number: 'Serial number is already used by another sub meter',
  UQ_sub_meters_serial_key: 'Serial number is already used by another sub meter',
  UQ_sub_meters_master_meter_mbus: 'M-Bus address is already used by another sub meter of the same master meter',
};

/** A duplicate-key error is never swallowed as "already synced": it becomes a named 409, which the engine records as a failed record that retrying cannot fix. */
function toNamedConflict(error: unknown): unknown {
  if (!isDuplicateKeyError(error)) return error;
  const message = error instanceof Error ? error.message : String((error as { message?: string })?.message ?? '');
  const index = Object.keys(UNIQUE_INDEX_MESSAGES).find((name) => message.includes(name));
  return new ConflictException(index ? UNIQUE_INDEX_MESSAGES[index] : 'This meter duplicates an existing one');
}

const text = (value: unknown): string | null => {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
};

/**
 * What a source sent for a text column, kept EXACTLY as sent (no trimming, no collapsing, no re-casing): CCB keeps the provider's own spelling of a serial number, a DTU id, an M-Bus address, a make and a model.
 *   - IDENTIFYING columns (serial number, DTU id, M-Bus address — each behind a unique index): whitespace only is NOT an identifier, so it is stored as "no value" (null); anything else is stored as sent. Two serial
 *     numbers that differ only in case or whitespace are still the SAME meter to the duplicate checks (the database computes the comparison key, see meter-serial.util.ts) — what is stored is the display value.
 *   - descriptive columns (make, model): stored as sent, an empty string included.
 */
const exactText = (value: string | null, identifying: boolean): string | null => {
  if (value === null) return null;
  return identifying && value.trim() === '' ? null : value;
};

/** Plain text columns an external source may set directly (no list behind them), with the name an error message calls each. */
const TEXT_FIELDS = ['masterMeterCode', 'subMeterCode', 'serialNumber', 'dtuId', 'mBusAddress', 'meterMake', 'meterModel'] as const;
type TextField = (typeof TEXT_FIELDS)[number];
const IDENTIFYING_TEXT_FIELDS: readonly string[] = ['masterMeterCode', 'subMeterCode', 'serialNumber', 'dtuId', 'mBusAddress'];
const TEXT_LABEL: Record<TextField, string> = { masterMeterCode: 'Master meter code', subMeterCode: 'Sub meter code', serialNumber: 'Serial number', dtuId: 'DTU id', mBusAddress: 'M-Bus address', meterMake: 'Make', meterModel: 'Model' };
const TEXT_MAX_LENGTH = 100;
/**
 * The codes a source gives its meter: a code sent blank is a code NOT sent, so it never clears the one the meter holds (and a new meter then gets CCB's own). The code columns (master_meter_code, sub_meter_code)
 * hold 50 characters: a longer code is refused with the field named, never cut.
 */
const CODE_MAX_LENGTH: Partial<Record<TextField, number>> = { masterMeterCode: 50, subMeterCode: 50 };

abstract class MeterInventorySyncHandler {
  protected abstract readonly ownedFields: readonly string[];

  constructor(
    protected readonly dataSource: DataSource,
    protected readonly audit: AuditService,
    protected readonly masterData: MeterMasterDataService,
    protected readonly duplicates: MeterDuplicateService,
  ) {}

  /**
   * The values to store, from the OWNED fields only and in their stored shape (text exactly as the source sent it — see exactText —, length-checked and type-checked, list values as codes). Keys the source did not send are absent. Every problem is collected, each naming its field, and refused together as one 400: a value is never turned into something it is not.
   */
  protected async ownedValues(dto: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    const errors: string[] = [];
    for (const field of TEXT_FIELDS) {
      if (!this.ownedFields.includes(field) || dto[field] === undefined) continue;
      const read = readTextField(TEXT_LABEL[field], dto[field]);
      if ('error' in read) {
        errors.push(read.error);
        continue;
      }
      const value = exactText(read.value, IDENTIFYING_TEXT_FIELDS.includes(field));
      // A code sent blank is a code NOT sent: it never clears the one the meter holds, and a new meter then gets CCB's own.
      const codeMax = CODE_MAX_LENGTH[field];
      if (codeMax !== undefined && value === null) continue;
      const max = codeMax ?? TEXT_MAX_LENGTH;
      if (value !== null && value.length > max) {
        errors.push(`${TEXT_LABEL[field]} is longer than ${max} characters.`);
        continue;
      }
      out[field] = value;
    }
    const listAndDetails: Record<string, unknown> = {};
    for (const key of ['meterType', 'meterSize', 'communicationType', 'unitOfMeasure', 'technicalDetails']) {
      if (this.ownedFields.includes(key) && dto[key] !== undefined) listAndDetails[key] = dto[key];
    }
    let normalised: Record<string, unknown> = {};
    try {
      normalised = (await this.masterData.normalise(listAndDetails)) as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof BadRequestException)) throw error;
      errors.push(error.message);
    }
    if (errors.length > 0) throw new BadRequestException(errors.join(' '));
    return { ...out, ...normalised };
  }

  validate(dto: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.ownedValues(dto);
  }

  async preview(dto: Record<string, unknown>): Promise<{ values: Record<string, unknown>; errors: string[] }> {
    try {
      return { values: await this.ownedValues(dto), errors: [] };
    } catch (error) {
      if (error instanceof BadRequestException) return { values: {}, errors: [error.message] };
      throw error;
    }
  }

  /** A code a source sent (the meter's own code) must not be another meter's (of this table's own kind, deleted meters included — the unique index holds their codes too). */
  protected async assertCodeFree(manager: EntityManager, target: typeof MasterMeter | typeof SubMeter, field: 'masterMeterCode' | 'subMeterCode', code: string, exceptId: number | undefined, label: string): Promise<void> {
    const holder = (await manager.getRepository<{ id: number }>(target as never).findOne({ where: { [field]: code } as never, withDeleted: true, select: { id: true } as never })) as { id: number } | null;
    if (holder && holder.id !== exceptId) throw new ConflictException(`${TEXT_LABEL[field]} is already used by another ${label}`);
  }

  protected requireSerial(values: Record<string, unknown>): string {
    const serial = values.serialNumber;
    if (typeof serial !== 'string' || serial === '') throw new BadRequestException('Serial number is required to create a meter.');
    return serial;
  }

  /** An update that sends the serial number blank would erase the meter's identity. It is refused, and the serial number CCB holds stays. */
  protected rejectBlankSerial(values: Record<string, unknown>): void {
    if ('serialNumber' in values && values.serialNumber === null) {
      throw new BadRequestException('Serial number cannot be blank: the serial number CCB already holds for this meter was kept.');
    }
  }

  protected originSourceId(dto: Record<string, unknown>): number {
    const id = Number(dto.originSourceId);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('The integration source that creates the meter is required.');
    return id;
  }

  /** The changed OWNED fields only: what an update will write, and the old values it replaces (for the audit entry). */
  protected diff(current: Record<string, unknown>, incoming: Record<string, unknown>): { changes: Record<string, unknown>; before: Record<string, unknown> } {
    const changes: Record<string, unknown> = {};
    const before: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(incoming)) {
      const old = current[field] ?? null;
      const same = typeof value === 'object' && value !== null ? JSON.stringify(value) === JSON.stringify(old) : (old === null ? value === null : String(old) === String(value));
      if (same) continue;
      changes[field] = value;
      before[field] = old;
    }
    return { changes, before };
  }

  protected pickOwned(meter: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(this.ownedFields.map((field) => [field, meter[field] ?? null]));
  }
}

@Injectable()
export class MasterMeterSyncHandler extends MeterInventorySyncHandler implements MeterSyncHandler {
  readonly kind = MeterKind.MASTER;
  protected readonly ownedFields = MASTER_METER_SYNC_FIELDS;

  constructor(
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    dataSource: DataSource,
    audit: AuditService,
    masterData: MeterMasterDataService,
    duplicates: MeterDuplicateService,
  ) {
    super(dataSource, audit, masterData, duplicates);
  }

  async findOneEntity(id: number): Promise<MasterMeter> {
    const meter = await this.masterMeters.findOne({ where: { id } });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.MASTER_METER_NOT_FOUND);
    return meter;
  }

  async exists(id: number): Promise<boolean> {
    return (await this.masterMeters.findOne({ where: { id }, select: { id: true } })) !== null;
  }

  async currentValues(id: number): Promise<Record<string, unknown> | null> {
    const meter = await this.masterMeters.findOne({ where: { id } });
    return meter ? this.pickOwned(meter as unknown as Record<string, unknown>) : null;
  }

  findDuplicateCandidates(fields: Record<string, unknown>, parentEntityId: number | null): Promise<DuplicateCandidate[]> {
    return this.duplicates.findCandidates({ kind: MeterKind.MASTER, serialNumber: canonicalSerial(text(fields.serialNumber)), dtuId: text(fields.dtuId), mBusAddress: text(fields.mBusAddress), propertyId: parentEntityId });
  }

  /** Creates the master meter in the inventory with origin EXTERNAL and NO PROPERTY: a meter provider (Company B) knows nothing of CCB's estate, so a synced master meter is UNPLACED. Where it stands is CCB's own
   *  decision, made by Meter Asset Mapping (MeterPlacementService) — never by a sync. Nothing here puts a sub meter on a unit either. */
  async create(dto: Record<string, unknown>, actorId?: number, actor?: Actor, options: MeterCreateOptions = {}): Promise<{ id: number }> {
    const values = await this.ownedValues(dto);
    const serialNumber = this.requireSerial(values);
    const originSourceId = this.originSourceId(dto);

    const saved = await this.duplicates.withSerialLock([serialNumber], () =>
      this.dataSource.transaction(async (manager) => {
        await this.duplicates.assertSerialFree(MeterKind.MASTER, serialNumber, undefined, manager);
        if (typeof values.masterMeterCode === 'string') await this.assertCodeFree(manager, MasterMeter, 'masterMeterCode', values.masterMeterCode, undefined, 'master meter');
        const entity = manager.create(MasterMeter, { ...values, serialNumber, property: null, origin: MeterOrigin.EXTERNAL, originSourceId } as Partial<MasterMeter>);
        if (actorId) {
          entity.createdByUser = { id: actorId } as never;
          entity.lastModifiedByUser = { id: actorId } as never;
        }
        const row = await manager.save(MasterMeter, entity).catch((error: unknown) => { throw toNamedConflict(error); });
        // the code the source sent was stored by the insert and stays; CCB's own code (MMT-000123) only fills a master meter whose source sent none — in the meter's OWN code field, never a generic one
        if (typeof values.masterMeterCode !== 'string') {
          const fill = { masterMeterCode: generateBusinessCode(METER_CODE_PREFIX[MeterKind.MASTER], row.id) };
          Object.assign(row, fill);
          await manager.update(MasterMeter, row.id, fill).catch((error: unknown) => { throw toNamedConflict(error); });
        }
        await this.audit.record(
          { moduleName: AUDIT_MODULE.METER, entityId: row.id, action: AUDIT_ACTION.CREATE, oldValue: null, newValue: { ...values, masterMeterCode: row.masterMeterCode, propertyId: null, origin: MeterOrigin.EXTERNAL, originSourceId }, performedBy: actorId },
          manager,
          actor,
        );
        if (options.afterCreate) await options.afterCreate(manager, row);
        return row;
      }),
    );
    return { id: saved.id };
  }

  /** Writes the owned fields that changed. Never the status, property or origin (the code only when the source sends one). */
  async update(id: number, dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number; changed: boolean; changedFields: string[] }> {
    const meter = await this.findOneEntity(id);
    const incoming = await this.ownedValues(dto);
    this.rejectBlankSerial(incoming);
    const { changes, before } = this.diff(meter as unknown as Record<string, unknown>, incoming);
    const changedFields = Object.keys(changes);
    if (changedFields.length === 0) return { id, changed: false, changedFields };
    const newSerial = typeof changes.serialNumber === 'string' ? changes.serialNumber : null;
    await this.duplicates.withSerialLock([newSerial], () =>
      this.dataSource.transaction(async (manager) => {
        if (newSerial !== null) await this.duplicates.assertSerialFree(MeterKind.MASTER, newSerial, id, manager);
        if (typeof changes.masterMeterCode === 'string') await this.assertCodeFree(manager, MasterMeter, 'masterMeterCode', changes.masterMeterCode, id, 'master meter');
        Object.assign(meter, changes);
        if (actorId) meter.lastModifiedByUser = { id: actorId } as never;
        await manager.save(MasterMeter, meter).catch((error: unknown) => { throw toNamedConflict(error); });
        await this.audit.record({ moduleName: AUDIT_MODULE.METER, entityId: id, action: AUDIT_ACTION.UPDATE, oldValue: before, newValue: changes, performedBy: actorId }, manager, actor);
      }),
    );
    return { id, changed: true, changedFields };
  }
}

@Injectable()
export class SubMeterSyncHandler extends MeterInventorySyncHandler implements MeterSyncHandler {
  readonly kind = MeterKind.SUB;
  protected readonly ownedFields = SUB_METER_SYNC_FIELDS;

  constructor(
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    dataSource: DataSource,
    audit: AuditService,
    masterData: MeterMasterDataService,
    duplicates: MeterDuplicateService,
  ) {
    super(dataSource, audit, masterData, duplicates);
  }

  async findOneEntity(id: number): Promise<SubMeter> {
    const meter = await this.subMeters.findOne({ where: { id } });
    if (!meter) throw new NotFoundException(ERROR_MESSAGES.SUB_METER_NOT_FOUND);
    return meter;
  }

  async exists(id: number): Promise<boolean> {
    return (await this.subMeters.findOne({ where: { id }, select: { id: true } })) !== null;
  }

  async currentValues(id: number): Promise<Record<string, unknown> | null> {
    const meter = await this.subMeters.findOne({ where: { id } });
    return meter ? this.pickOwned(meter as unknown as Record<string, unknown>) : null;
  }

  findDuplicateCandidates(fields: Record<string, unknown>, parentEntityId: number | null): Promise<DuplicateCandidate[]> {
    return this.duplicates.findCandidates({ kind: MeterKind.SUB, serialNumber: canonicalSerial(text(fields.serialNumber)), mBusAddress: text(fields.mBusAddress), masterMeterId: parentEntityId });
  }

  /** Creates the sub meter IN STOCK with origin EXTERNAL: under its master meter (its parent, of the same source) and — only if that master meter has been placed — its property (NULL while it has not), with NO unit and NO assignment. Installing it is the
   *  Meter Assignment workflow's job, never the sync's. */
  async create(dto: Record<string, unknown>, actorId?: number, actor?: Actor, options: MeterCreateOptions = {}): Promise<{ id: number }> {
    const masterId = Number(dto.masterMeterId);
    const master = Number.isInteger(masterId) ? await this.masterMeters.findOne({ where: { id: masterId }, relations: ['property'] }) : null;
    if (!master) throw new BadRequestException(`Master meter ${dto.masterMeterId} not found`);
    const values = await this.ownedValues(dto);
    const serialNumber = this.requireSerial(values);
    const originSourceId = this.originSourceId(dto);

    const saved = await this.duplicates.withSerialLock([serialNumber], () =>
      this.dataSource.transaction(async (manager) => {
        await this.duplicates.assertSerialFree(MeterKind.SUB, serialNumber, undefined, manager);
        if (typeof values.subMeterCode === 'string') await this.assertCodeFree(manager, SubMeter, 'subMeterCode', values.subMeterCode, undefined, 'sub meter');
        const entity = manager.create(SubMeter, { ...values, serialNumber, masterMeter: master, property: master.property ?? null, unit: null, origin: MeterOrigin.EXTERNAL, originSourceId } as Partial<SubMeter>);
        if (actorId) {
          entity.createdByUser = { id: actorId } as never;
          entity.lastModifiedByUser = { id: actorId } as never;
        }
        const row = await manager.save(SubMeter, entity).catch((error: unknown) => { throw toNamedConflict(error); });
        // the code the source sent was stored by the insert and stays; CCB's own code (SMT-000123) only fills a sub meter whose source sent none — in the meter's OWN code field, never a generic one
        if (typeof values.subMeterCode !== 'string') {
          const fill = { subMeterCode: generateBusinessCode(METER_CODE_PREFIX[MeterKind.SUB], row.id) };
          Object.assign(row, fill);
          await manager.update(SubMeter, row.id, fill).catch((error: unknown) => { throw toNamedConflict(error); });
        }
        await this.audit.record(
          { moduleName: AUDIT_MODULE.METER, entityId: row.id, action: AUDIT_ACTION.CREATE, oldValue: null, newValue: { ...values, subMeterCode: row.subMeterCode, masterMeterId: master.id, origin: MeterOrigin.EXTERNAL, originSourceId, unitId: null }, performedBy: actorId },
          manager,
          actor,
        );
        if (options.afterCreate) await options.afterCreate(manager, row);
        return row;
      }),
    );
    return { id: saved.id };
  }

  /** Writes the owned fields that changed. Never the status, unit, master meter, property, origin or installation date (the code only when the source sends one). */
  async update(id: number, dto: Record<string, unknown>, actorId?: number, actor?: Actor): Promise<{ id: number; changed: boolean; changedFields: string[] }> {
    const meter = await this.findOneEntity(id);
    const incoming = await this.ownedValues(dto);
    this.rejectBlankSerial(incoming);
    const { changes, before } = this.diff(meter as unknown as Record<string, unknown>, incoming);
    const changedFields = Object.keys(changes);
    if (changedFields.length === 0) return { id, changed: false, changedFields };
    const newSerial = typeof changes.serialNumber === 'string' ? changes.serialNumber : null;
    await this.duplicates.withSerialLock([newSerial], () =>
      this.dataSource.transaction(async (manager) => {
        if (newSerial !== null) await this.duplicates.assertSerialFree(MeterKind.SUB, newSerial, id, manager);
        if (typeof changes.subMeterCode === 'string') await this.assertCodeFree(manager, SubMeter, 'subMeterCode', changes.subMeterCode, id, 'sub meter');
        Object.assign(meter, changes);
        if (actorId) meter.lastModifiedByUser = { id: actorId } as never;
        await manager.save(SubMeter, meter).catch((error: unknown) => { throw toNamedConflict(error); });
        await this.audit.record({ moduleName: AUDIT_MODULE.METER, entityId: id, action: AUDIT_ACTION.UPDATE, oldValue: before, newValue: changes, performedBy: actorId }, manager, actor);
      }),
    );
    return { id, changed: true, changedFields };
  }
}
