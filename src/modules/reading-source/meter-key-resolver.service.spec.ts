import { MeterKeyResolverService } from './meter-key-resolver.service';

type Alias = { externalId: string; validFrom: string | null; validTo: string | null; subMeter: { subMeterCode: string } };
const alias = (externalId: string, code: string, validFrom: string | null, validTo: string | null): Alias => ({ externalId, validFrom, validTo, subMeter: { subMeterCode: code } });

describe('MeterKeyResolverService — identifiers a source uses for its meters (alias strategy)', () => {
  let rows: Alias[];
  let findOptions: Array<Record<string, unknown>>;
  let resolver: MeterKeyResolverService;

  beforeEach(() => {
    rows = [];
    findOptions = [];
    resolver = new MeterKeyResolverService({} as never, { find: jest.fn(async (options: Record<string, unknown>) => (findOptions.push(options), rows)) } as never);
  });

  it('asks for VERIFIED mappings only: a revoked one never resolves a reading', async () => {
    await resolver.resolve('alias', 3, ['E1']);
    expect(findOptions[0].where).toMatchObject({ status: 'verified' });
  });

  it('an open mapping is the current meter of the identifier', async () => {
    rows = [alias('E1', 'SMT-2', '2025-06-01', null), alias('E1', 'SMT-1', '2024-01-01', '2025-06-01')];
    const { map } = await resolver.resolve('alias', 3, ['E1']);
    expect(map.get('E1')).toBe('SMT-2');
  });

  it('a reading belongs to the meter the identifier meant ON ITS DATE: after a replacement the old identifier still resolves old readings to the old meter', async () => {
    // the provider reuses one identifier for the replacement meter: the old mapping was closed on the replacement day, the new one starts that day
    rows = [alias('E1', 'SMT-1', '2024-01-01', '2025-06-01'), alias('E1', 'SMT-2', '2025-06-01', null)];
    const { codeAt } = await resolver.resolve('alias', 3, ['E1']);
    expect(codeAt?.('E1', '2025-03-15')).toBe('SMT-1');
    expect(codeAt?.('E1', '2025-06-01')).toBe('SMT-2'); // the shared boundary day: the newer mapping wins (the old meter's final reading is its own record)
    expect(codeAt?.('E1', '2025-09-01')).toBe('SMT-2');
    expect(codeAt?.('E1', '2023-01-01')).toBeUndefined(); // before any mapping: the caller falls back to the current one
  });

  it('a closed mapping with no successor names its meter for readings in its time, and — after it — still the meter it LAST meant (the old device is still reporting), never an open mapping', async () => {
    rows = [alias('OLD', 'SMT-1', null, '2025-06-01')];
    const { map, codeAt } = await resolver.resolve('alias', 3, ['OLD']);
    expect(map.has('OLD')).toBe(false); // nothing is mapped NOW: no reading is attributed through an open mapping
    expect(codeAt?.('OLD', '2025-05-31')).toBe('SMT-1');
    expect(codeAt?.('OLD', '2025-06-01')).toBe('SMT-1');
    // after the closing day the reading is linked to the meter the identifier last meant, so it is flagged (VAL-012 / VAL-007) against that meter instead of vanishing as an unknown id
    expect(codeAt?.('OLD', '2025-06-02')).toBe('SMT-1');
  });

  it('an identifier that also has an OPEN mapping never falls back to a closed one: a date no window covers resolves through the open mapping (map)', async () => {
    rows = [alias('E1', 'SMT-1', null, '2025-06-01'), alias('E1', 'SMT-2', '2025-06-02', null)];
    const { map, codeAt } = await resolver.resolve('alias', 3, ['E1']);
    expect(map.get('E1')).toBe('SMT-2');
    expect(codeAt?.('E1', '2025-06-01')).toBe('SMT-1');
    expect(codeAt?.('E1', '2025-06-02')).toBe('SMT-2');
    expect(codeAt?.('E1', '2025-05-31')).toBe('SMT-1');
    expect(codeAt?.('E1', '2025-12-01')).toBe('SMT-2');
  });

  it('a mapping with no start has applied since the beginning', async () => {
    rows = [alias('E1', 'SMT-1', null, null)];
    const { codeAt } = await resolver.resolve('alias', 3, ['E1']);
    expect(codeAt?.('E1', '1999-01-01')).toBe('SMT-1');
  });
});
