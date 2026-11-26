import { AdapterError } from './reading-source-adapter.interface';
import { resolveAllowedHost, validateAllowlist } from './network-guard';

describe('network guard (decision D9: explicit per-host allowlisting, nothing disabled globally)', () => {
  it('a private address is refused unless that exact host (and port, when given) is in the source\'s allowlist', async () => {
    await expect(resolveAllowedHost('127.0.0.1', 8080, [])).rejects.toMatchObject({ kind: 'config', message: expect.stringContaining('allowlist') });
    await expect(resolveAllowedHost('127.0.0.1', 8080, [{ host: '127.0.0.1', port: 9090 }])).rejects.toBeInstanceOf(AdapterError);
    await expect(resolveAllowedHost('127.0.0.1', 8080, [{ host: '10.0.0.5' }])).rejects.toBeInstanceOf(AdapterError);
    await expect(resolveAllowedHost('127.0.0.1', 8080, [{ host: '127.0.0.1', port: 8080 }])).resolves.toBe('127.0.0.1');
    await expect(resolveAllowedHost('127.0.0.1', 8080, [{ host: '127.0.0.1' }])).resolves.toBe('127.0.0.1');
  });

  it('link-local, metadata, multicast and unspecified addresses are NEVER reachable — allowlisted or not — and the message says approval will not help', async () => {
    for (const host of ['169.254.169.254', '169.254.1.1', '224.0.0.1', '0.0.0.0', '[fe80::1]', 'fe80::1']) {
      const err = await resolveAllowedHost(host, 80, [{ host: host.replace(/^\[|\]$/g, '') }, { host }]).then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(AdapterError);
      expect((err as AdapterError).message).toMatch(/can never be used/);
    }
  });

  it('an allowlist entry is one exact host: no pattern, range or path; at most 20 entries; a valid port', () => {
    expect(validateAllowlist(undefined)).toEqual([]);
    expect(validateAllowlist([{ host: 'meters.lan' }, { host: '10.0.0.5', port: 8443 }])).toEqual([]);
    expect(validateAllowlist([{ host: '*.lan' }])).toHaveLength(1);
    expect(validateAllowlist([{ host: '10.0.0.0/8' }])).toHaveLength(1);
    expect(validateAllowlist([{ host: 'a b' }])).toHaveLength(1);
    expect(validateAllowlist([{ host: '' }])).toHaveLength(1);
    expect(validateAllowlist([{ host: 'x.lan', port: 70000 }])).toHaveLength(1);
    expect(validateAllowlist(Array.from({ length: 21 }, (_, i) => ({ host: `h${i}.lan` })))).toHaveLength(1);
    expect(validateAllowlist('nope')).toEqual(['The network allowlist must be a list.']);
  });
});
