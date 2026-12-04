import { BadRequestException, Injectable } from '@nestjs/common';
import { LovService } from '../lov/lov.service';
import { METER_LOV_FIELDS, MeterLovField, TECHNICAL_DETAILS_MAX_BYTES } from './meter-origin.constants';

export type MeterLovLists = Record<MeterLovField, ReadonlyArray<{ code: string; label: string }>>;

export interface NormalisedMasterData {
  meterType?: string | null;
  meterSize?: string | null;
  communicationType?: string | null;
  unitOfMeasure?: string | null;
  technicalDetails?: Record<string, unknown> | null;
}

/**
 * The list entry a value names: by CODE first, then by label, either in any case. One rule for the manual forms, the external sync and the value-mapping resolver, so they can never disagree about what
 * "is on the list" means. A code always wins over a label, so a value that is one entry's code is never taken for another entry's label.
 */
export function findListEntry<T extends { code: string; label: string }>(entries: readonly T[], value: string): T | undefined {
  const wanted = value.trim().toLowerCase();
  return entries.find((entry) => entry.code.toLowerCase() === wanted) ?? entries.find((entry) => entry.label.toLowerCase() === wanted);
}

const isBlank = (value: unknown): boolean => value === null || (typeof value === 'string' && value.trim() === '');
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Pure: turns the LOV-backed master-data fields of a create / update payload into what is stored. Only keys PRESENT in `input` come back (an absent key means "leave it"),
 * a blank value clears the field, a list value is matched by code or by label (any case) and stored as its CODE, and anything else is an error naming the field.
 * `lists` holds the ACTIVE values of each list — an inactive value is not offered, so it is not accepted either.
 */
export function normaliseMasterData(input: Record<string, unknown>, lists: MeterLovLists): { data: NormalisedMasterData; errors: string[] } {
  const data: NormalisedMasterData = {};
  const errors: string[] = [];

  for (const { field, label } of METER_LOV_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (isBlank(value)) {
      data[field] = null;
      continue;
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
      errors.push(`${label} must be text.`);
      continue;
    }
    const hit = findListEntry(lists[field], String(value));
    if (!hit) errors.push(`${label} "${String(value).trim()}" is not an active value of the ${label.toLowerCase()} list. Add it to the list, or correct the value.`);
    else data[field] = hit.code;
  }

  const details = input.technicalDetails;
  if (details !== undefined) {
    if (details === null || (typeof details === 'string' && details.trim() === '')) {
      data.technicalDetails = null;
    } else if (!isPlainObject(details)) {
      errors.push('Technical details must be an object of named values.');
    } else if (Buffer.byteLength(JSON.stringify(details), 'utf8') > TECHNICAL_DETAILS_MAX_BYTES) {
      errors.push(`Technical details are larger than ${TECHNICAL_DETAILS_MAX_BYTES / 1024} KB.`);
    } else {
      data.technicalDetails = details;
    }
  }
  return { data, errors };
}

/**
 * The meter master data that comes from managed lists (meter type, size, communication type, unit of measure): one place that checks a value against the active list
 * before it is stored, for the manual register / edit forms and for the external sync alike. Nothing here knows which origin a record has.
 */
@Injectable()
export class MeterMasterDataService {
  constructor(private readonly lov: LovService) {}

  async normalise(input: Record<string, unknown>): Promise<NormalisedMasterData> {
    const needed = METER_LOV_FIELDS.filter(({ field }) => input[field] !== undefined && !isBlank(input[field]));
    const lists = { meterType: [], meterSize: [], communicationType: [], unitOfMeasure: [] } as unknown as Record<MeterLovField, Array<{ code: string; label: string }>>;
    for (const { field, category } of needed) {
      lists[field] = (await this.lov.findByCategory(category, false)).map((row) => ({ code: row.code, label: row.label }));
    }
    const { data, errors } = normaliseMasterData(input, lists);
    if (errors.length > 0) throw new BadRequestException(errors.join(' '));
    return data;
  }
}
