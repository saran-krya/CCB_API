import { ForbiddenException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { safeFetch, SafeResponse } from '../../../common/utils/connection-test.util';
import { prepareConnectionTest } from '../connection-test/connection-test.config';
import { CONNECTION_TEST_BUSY_MESSAGE, CONNECTION_TEST_LIMITS } from '../connection-test/connection-test.constants';
import { classifyNetworkError } from '../connection-test/connection-test.runner';
import { FULL_ACCESS, IntegrationAccess } from '../integration-source-access';
import { INTEGRATION_ACCESS_MESSAGE } from '../integration.constants';
import { apiStyleSpec } from '../provider-profile/api-styles';
import { withStyleAuthDefaults } from '../provider-profile/connector-settings';
import { DiscoverApiDto } from './discover-api.dto';
import { discoverFromDocument, DiscoveryResult } from './openapi-discovery';

/** Where an API usually publishes its OpenAPI / Swagger document, tried in this order when the person names no address. The Base URL itself comes first: some APIs describe themselves at their root. */
export const WELL_KNOWN_DOCUMENT_PATHS: readonly string[] = ['', '/openapi.json', '/swagger.json', '/v3/api-docs'];

/** One document is small; a slow provider must not hold the request. */
const DISCOVERY_TIMEOUT_MS = 10_000;

export type ApiDiscoveryResponse =
  | { found: true; /** The address of the document, relative to the Base URL (`/` for the Base URL itself). */ documentPath: string; result: DiscoveryResult }
  | { found: false; message: string; tried: Array<{ path: string; outcome: string }> };

/**
 * API DISCOVERY of a provider that publishes an OpenAPI 3 / Swagger 2 document: fetches the document through the SAME guarded request primitives the connection test and a sync use (`prepareConnectionTest`
 * for the address and the credentials, `safeFetch` for the SSRF guard and the size cap) and hands it to `discoverFromDocument`, which reports what the DOCUMENT states and guesses nothing.
 *
 * Read-only: GET requests only, nothing is stored, nothing is written, nothing is applied to a source. A provider that publishes no document is a normal answer (`found: false`, with what was tried) — the
 * integration metadata is then defined by the provider's contract and confirmed through the sync contract validation, which reads a real page. For the connection access only, like the connection test.
 * Never throws for anything the provider or the configuration did: every outcome is a result.
 */
@Injectable()
export class ApiDiscoveryService {
  /** Discoveries running at once, capped like connection tests: a request that finds the cap full is told to wait. */
  private running = 0;

  async discover(input: DiscoverApiDto, access: IntegrationAccess = FULL_ACCESS): Promise<ApiDiscoveryResponse> {
    if (!access.connection) throw new ForbiddenException(INTEGRATION_ACCESS_MESSAGE.CONNECTION_REFUSAL);
    if (this.running >= CONNECTION_TEST_LIMITS.maxConcurrentTests) throw new HttpException(CONNECTION_TEST_BUSY_MESSAGE, HttpStatus.TOO_MANY_REQUESTS);
    this.running += 1;
    try {
      return await this.find(input);
    } finally {
      this.running -= 1;
    }
  }

  private async find(input: DiscoverApiDto): Promise<ApiDiscoveryResponse> {
    // the key goes where a sync will send it: the API style's header, unless the person named one
    const credentials = withStyleAuthDefaults(
      { authType: input.authType ?? 'none', apiKey: input.apiKey, apiKeyHeader: input.apiKeyHeader, bearerToken: input.bearerToken, basicUsername: input.basicUsername, basicPassword: input.basicPassword },
      { apiStyle: apiStyleSpec(input.apiStyle).key },
    );
    const named = input.documentPath?.trim();
    const candidates = named ? [named] : WELL_KNOWN_DOCUMENT_PATHS;
    const tried: Array<{ path: string; outcome: string }> = [];

    for (const path of candidates) {
      const prepared = prepareConnectionTest({ ...credentials, baseUrl: input.baseUrl, testEndpoint: path, method: 'GET' });
      if (!prepared.ok) return { found: false, message: prepared.message, tried };

      let response: SafeResponse;
      try {
        response = await safeFetch(prepared.test.url.toString(), { headers: prepared.test.headers, timeoutMs: DISCOVERY_TIMEOUT_MS });
      } catch (error) {
        // a refusal of the SSRF guard, a name that does not resolve, a refused connection, a certificate problem, a timeout, a document far too big: none of them is different for the next address
        const tooBig = error instanceof Error && error.message === 'The response was too large.';
        return { found: false, message: tooBig ? 'The document is larger than CCB reads (5 MB).' : classifyNetworkError(error).message, tried };
      }
      const shown = path === '' ? '/' : path;
      if (!response.ok) {
        tried.push({ path: shown, outcome: `HTTP ${response.status}` });
        continue;
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        tried.push({ path: shown, outcome: 'not JSON' });
        continue;
      }
      const discovered = discoverFromDocument(body);
      if ('error' in discovered) {
        tried.push({ path: shown, outcome: discovered.error });
        continue;
      }
      return { found: true, documentPath: shown, result: discovered };
    }

    return {
      found: false,
      message: named
        ? `No OpenAPI or Swagger document was found at ${named}. If the provider publishes none, its endpoints are defined by its contract and checked by the sync contract validation, which reads a real page.`
        : 'No OpenAPI or Swagger document was found at the usual addresses. If the provider publishes one elsewhere, enter its address; if it publishes none, its endpoints are defined by its contract and checked by the sync contract validation, which reads a real page.',
      tried,
    };
  }
}
