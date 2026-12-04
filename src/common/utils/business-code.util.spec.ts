import * as util from './business-code.util';
import { BUSINESS_CODE_PREFIXES, generateBusinessCode } from './business-code.util';

describe('business-code.util', () => {
  it('generates a zero-padded code for the records that have a business code', () => {
    expect(generateBusinessCode(BUSINESS_CODE_PREFIXES.INVOICE, 42)).toBe('INV-000042');
    expect(generateBusinessCode(BUSINESS_CODE_PREFIXES.BILLING_CYCLE, 1234567)).toBe('ILCY-1234567');
  });

  it('has no prefix, reader or ownership helper for the five master-data entities: they have only their own entity-specific code', () => {
    expect(Object.keys(BUSINESS_CODE_PREFIXES).sort()).toEqual(['BILLING_CYCLE', 'BILLING_RUN', 'BILL_ADJUSTMENT', 'FIELD_INSPECTION', 'INVOICE', 'TARIFF']);
    expect(Object.keys(util).sort()).toEqual(['BUSINESS_CODE_PREFIXES', 'generateBusinessCode']);
  });
});
