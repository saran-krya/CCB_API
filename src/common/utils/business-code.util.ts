/**
 * Generated business codes of the records that HAVE one: billing cycles, bill runs, invoices, tariffs, field inspections and bill adjustments.
 *
 * The five master-data entities — Community, Property, Unit, Master Meter and Sub Meter — have NO generic business code: each has only its own entity-specific code (communityCode, propertyCode, unitCode,
 * masterMeterCode, subMeterCode; see integration/sync/source-entity-code.ts), so nothing here generates, reads or validates a code for them.
 */
export const BUSINESS_CODE_PREFIXES = {
  BILLING_CYCLE: 'ILCY',
  BILLING_RUN: 'BLR',
  INVOICE: 'INV',
  TARIFF: 'TAR',
  FIELD_INSPECTION: 'FIR',
  BILL_ADJUSTMENT: 'ADJ',
} as const;

export function generateBusinessCode(prefix: string, id: number): string {
  return `${prefix}-${String(id).padStart(6, '0')}`;
}
