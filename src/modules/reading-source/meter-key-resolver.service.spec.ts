import { MeterKeyResolverService } from './meter-key-resolver.service';

type Alias = { externalId: string; validFrom: string | null; validTo: string | null; subMeter: { businessCode: string } };
const alias = (externalId: string, code: string, validFrom: string | null, validTo: string | null): Alias => ({ externalId, validFrom, validTo, subMeter: { businessCode: code } });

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

  it('a closed mapping with no successor still names its meter for readings in its time, and resolves nothing after it', async () => {
    rows = [alias('OLD', 'SMT-1', null, '2025-06-01')];
    const { map, codeAt } = await resolver.resolve('alias', 3, ['OLD']);
    expect(map.has('OLD')).toBe(false);
    expect(codeAt?.('OLD', '2025-05-31')).toBe('SMT-1');
    expect(codeAt?.('OLD', '2025-06-01')).toBe('SMT-1');
    expect(codeAt?.('OLD', '2025-06-02')).toBeUndefined();
  });

  it('a mapping with no start has applied since the beginning', async () => {
    rows = [alias('E1', 'SMT-1', null, null)];
    const { codeAt } = await resolver.resolve('alias', 3, ['E1']);
    expect(codeAt?.('E1', '1999-01-01')).toBe('SMT-1');
  });
});
