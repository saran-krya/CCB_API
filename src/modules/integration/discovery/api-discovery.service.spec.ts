import { ForbiddenException, HttpException } from '@nestjs/common';
import { safeFetch } from '../../../common/utils/connection-test.util';
import { CONNECTION_TEST_LIMITS } from '../connection-test/connection-test.constants';
import { FULL_ACCESS } from '../integration-source-access';
import { ApiDiscoveryService, WELL_KNOWN_DOCUMENT_PATHS } from './api-discovery.service';
import { DiscoverApiDto } from './discover-api.dto';

// The service's own logic — which addresses are asked, with which credentials, and how each answer becomes a result. The network is a double (the SSRF guard and the request primitives are proven in the
// connection test's own specs and, end to end over real sockets, in sync-contract/api-styles.e2e.spec.ts); the document analysis is the real one (openapi-discovery.spec.ts proves it on its own).
jest.mock('../../../common/utils/connection-test.util', () => ({ ...jest.requireActual('../../../common/utils/connection-test.util'), safeFetch: jest.fn() }));
const fetchMock = safeFetch as unknown as jest.Mock;

const DOCUMENT = { openapi: '3.0.0', info: { title: 'Estate', version: '1' }, paths: { '/communities': { get: { responses: { '200': { content: { 'application/json': { schema: { type: 'array', items: { type: 'object', properties: { id: { type: 'integer' } } } } } } } } } } } };
const reply = (status: number, body?: unknown, jsonFails = false) => ({ ok: status >= 200 && status < 300, status, headers: {}, json: jsonFails ? jest.fn().mockRejectedValue(new Error('bad json')) : jest.fn().mockResolvedValue(body) });
const input = (patch: Partial<DiscoverApiDto> = {}): DiscoverApiDto => ({ baseUrl: 'https://api.example.com/rest/v1', authType: 'api_key', apiKey: 'sk-SECRET-KEY', ...patch });
const urls = (): string[] => fetchMock.mock.calls.map((call) => String(call[0]));

describe('ApiDiscoveryService', () => {
  const service = new ApiDiscoveryService();

  beforeEach(() => fetchMock.mockReset());

  it('asks the Base URL itself first (an API that describes itself at its root), and reports the document it found', async () => {
    fetchMock.mockResolvedValue(reply(200, DOCUMENT));

    const result = await service.discover(input());

    expect(result).toMatchObject({ found: true, documentPath: '/' });
    if (result.found) expect(result.result.endpoints.map((endpoint) => endpoint.path)).toEqual(['/communities']);
    expect(urls()).toEqual(['https://api.example.com/rest/v1']);
  });

  it('tries the usual addresses in order until one answers with a document, and keeps what the others said', async () => {
    fetchMock.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200, { hello: 'world' })).mockResolvedValueOnce(reply(200, DOCUMENT));

    const result = await service.discover(input());

    expect(result).toMatchObject({ found: true, documentPath: '/swagger.json' });
    expect(urls()).toEqual(['https://api.example.com/rest/v1', 'https://api.example.com/rest/v1/openapi.json', 'https://api.example.com/rest/v1/swagger.json']);
  });

  it('says what was tried when there is no document — a normal answer, not an error', async () => {
    fetchMock.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200, null, true)).mockResolvedValueOnce(reply(200, { status: 'connected' })).mockResolvedValueOnce(reply(500));

    const result = await service.discover(input());

    expect(result.found).toBe(false);
    if (!result.found) {
      expect(result.tried).toEqual([
        { path: '/', outcome: 'HTTP 404' },
        { path: '/openapi.json', outcome: 'not JSON' },
        { path: '/swagger.json', outcome: 'The answer is JSON, but not an OpenAPI 3 or Swagger 2 document.' },
        { path: '/v3/api-docs', outcome: 'HTTP 500' },
      ]);
      expect(result.message).toMatch(/No OpenAPI or Swagger document was found at the usual addresses/);
    }
    expect(fetchMock).toHaveBeenCalledTimes(WELL_KNOWN_DOCUMENT_PATHS.length);
  });

  it('asks only the address the person named', async () => {
    fetchMock.mockResolvedValue(reply(200, DOCUMENT));

    const result = await service.discover(input({ documentPath: '/docs/api.json' }));

    expect(result).toMatchObject({ found: true, documentPath: '/docs/api.json' });
    expect(urls()).toEqual(['https://api.example.com/rest/v1/docs/api.json']);
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(reply(404));
    const missing = await service.discover(input({ documentPath: '/docs/api.json' }));
    expect(missing).toMatchObject({ found: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the key where the API style says (GET only), and never puts it in a result', async () => {
    fetchMock.mockResolvedValue(reply(404));

    const result = await service.discover(input({ apiStyle: 'table_based' }));

    const [, options] = fetchMock.mock.calls[0];
    expect(options.headers).toMatchObject({ apikey: 'sk-SECRET-KEY' });
    expect(options.method).toBeUndefined(); // a GET: nothing is sent to the provider's data
    expect(options.timeoutMs).toBeGreaterThan(0);
    expect(JSON.stringify(result)).not.toContain('sk-SECRET-KEY');
  });

  it('stops at the first network failure — it would be the same for the next address — and says it in the classifier’s words', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND api.example.com'), { code: 'ENOTFOUND' }));

    const result = await service.discover(input());

    expect(result.found).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    if (!result.found) expect(result.message).not.toContain('sk-SECRET-KEY');
  });

  it('says a document far too big is too big', async () => {
    fetchMock.mockRejectedValue(new Error('The response was too large.'));

    expect(await service.discover(input())).toMatchObject({ found: false, message: 'The document is larger than CCB reads (5 MB).' });
  });

  it('answers a Base URL that cannot be used with the reason — nothing is sent', async () => {
    const result = await service.discover(input({ baseUrl: 'ftp://api.example.com' }));

    expect(result.found).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is for the connection access only', async () => {
    await expect(service.discover(input(), { ...FULL_ACCESS, connection: false })).rejects.toBeInstanceOf(ForbiddenException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('tells a request that finds the cap full to wait, and frees the place when it is done', async () => {
    const held: Array<(value: unknown) => void> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => held.push(resolve)));
    const running = Array.from({ length: CONNECTION_TEST_LIMITS.maxConcurrentTests }, () => service.discover(input()));
    await Promise.resolve();

    await expect(service.discover(input())).rejects.toBeInstanceOf(HttpException);

    // each running discovery is answered, then asks its next address: those are answered at once
    fetchMock.mockResolvedValue(reply(404));
    held.forEach((release) => release(reply(404)));
    await Promise.all(running);
    fetchMock.mockResolvedValue(reply(200, DOCUMENT));
    expect(await service.discover(input())).toMatchObject({ found: true });
  });
});
