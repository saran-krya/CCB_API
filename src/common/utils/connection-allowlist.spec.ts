import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { classifyAddress, resolveSafeTarget, safeFetchBytes } from './connection-test.util';

/** Decision D9: a private / LAN host is reachable only through an exact, per-source allowlist entry — never globally, and never the metadata / link-local range. */
describe('private-host allowlist (D9)', () => {
  it('classifies addresses: public, private (allowlist-able) and never', () => {
    expect(classifyAddress('93.184.216.34')).toBe('public');
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.5.5', '192.168.217.110', '100.64.0.1', '::1', 'fd12::1']) expect(classifyAddress(ip)).toBe('private');
    for (const ip of ['169.254.169.254', '0.0.0.0', '224.0.0.1', '255.255.255.255', 'fe80::1', 'ff02::1', '::', '::ffff:169.254.169.254', 'not-an-ip']) expect(classifyAddress(ip)).toBe('never');
    expect(classifyAddress('::ffff:192.168.1.5')).toBe('private');
  });

  it('without an allowlist behaves exactly as before: every private or reserved address is refused', async () => {
    for (const url of ['http://127.0.0.1:9/', 'http://192.168.217.110/x', 'http://[::1]/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data']) {
      await expect(resolveSafeTarget(url)).rejects.toThrow('not reachable');
    }
  });

  it('allows a private host only when its EXACT host (and port, when the entry names one) is allowlisted', async () => {
    const target = await resolveSafeTarget('http://192.168.217.110:2222/in', { allowlist: [{ host: '192.168.217.110', port: 2222 }] });
    expect(target.validatedIp).toBe('192.168.217.110');
    await expect(resolveSafeTarget('http://192.168.217.110:2223/in', { allowlist: [{ host: '192.168.217.110', port: 2222 }] })).rejects.toThrow('not reachable');
    await expect(resolveSafeTarget('http://192.168.217.111/in', { allowlist: [{ host: '192.168.217.110' }] })).rejects.toThrow('not reachable'); // a neighbour is not approved
    await expect(resolveSafeTarget('http://192.168.217.110/in', { allowlist: [{ host: '192.168.217.*' }] })).rejects.toThrow('not reachable'); // no patterns
    await expect(resolveSafeTarget('http://192.168.217.110/in', { allowlist: [] })).rejects.toThrow('not reachable');
  });

  it('can never be used to reach the cloud metadata / link-local / multicast range', async () => {
    for (const host of ['169.254.169.254', '224.0.0.1', '0.0.0.0']) {
      await expect(resolveSafeTarget(`http://${host}/`, { allowlist: [{ host }] })).rejects.toThrow('not reachable');
    }
  });

  describe('safeFetchBytes against a real local server', () => {
    let server: Server;
    let port: number;
    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url === '/big') return void res.end(Buffer.alloc(2048, 1));
        res.setHeader('content-type', 'text/csv');
        res.end('meter_id,reading_date,reading_value,unit\nSMT-1,2026-11-19,10,kWh\n');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));

    it('is refused without the allowlist, and returns the exact bytes and headers with it', async () => {
      await expect(safeFetchBytes(`http://127.0.0.1:${port}/`)).rejects.toThrow('not reachable');
      const res = await safeFetchBytes(`http://127.0.0.1:${port}/`, { allowlist: [{ host: '127.0.0.1', port }] });
      expect(res).toMatchObject({ ok: true, status: 200, headers: { 'content-type': 'text/csv' } });
      expect(res.body.toString('utf8')).toBe('meter_id,reading_date,reading_value,unit\nSMT-1,2026-11-19,10,kWh\n');
    });

    it('enforces the size cap', async () => {
      await expect(safeFetchBytes(`http://127.0.0.1:${port}/big`, { allowlist: [{ host: '127.0.0.1' }], maxBytes: 1024 })).rejects.toThrow('too large');
    });
  });
});
