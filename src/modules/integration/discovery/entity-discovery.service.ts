import { Injectable } from '@nestjs/common';
import { safeFetch, SafeResponse } from '../../../common/utils/connection-test.util';
import { prepareConnectionTest } from '../connection-test/connection-test.config';
import { classifyNetworkError } from '../connection-test/connection-test.runner';
import { apiStyleSpec } from '../provider-profile/api-styles';
import { withStyleAuthDefaults } from '../provider-profile/connector-settings';
import { DiscoverEntitiesDto } from './discover-entities.dto';
import { ENTITY_DISCOVERY_MESSAGE, EntityDiscoveryResult, readSupportedEntities } from './entity-discovery';

/** The answer is a few lines of JSON; a slow API must not hold the request. */
const ENTITY_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * ENTITY DISCOVERY of an API that lists the data it offers at its Base URL: ONE GET to the Base URL — nothing appended, no entity type asked for — through the SAME guarded request primitives the connection test
 * and a sync use (`prepareConnectionTest` for the address and the credentials, `safeFetch` for the SSRF guard and the size cap), whose answer `readSupportedEntities` reads. Whether a style lists its data, and under
 * what name, is the API style's own metadata (`ApiStyleSpec.discovery`): a style that has none (a table-based API has no single address to ask) is answered without a request being made.
 *
 * Read-only: a GET, nothing is stored, nothing is written, nothing is applied to a source — the person still chooses what to import. The connection access only, like the connection test. Never throws for anything
 * the API or the configuration did: every outcome is a result, said in words that name what to fix.
 */
@Injectable()
export class EntityDiscoveryService {
  async discover(input: Omit<DiscoverEntitiesDto, 'sourceId'>): Promise<EntityDiscoveryResult> {
    const style = apiStyleSpec(input.apiStyle);
    if (!style.discovery) return { found: false, reason: 'unsupported', message: ENTITY_DISCOVERY_MESSAGE.unsupported };

    // the key goes where a sync will send it: the API style's header, unless the person named one
    const credentials = withStyleAuthDefaults(
      { authType: input.authType ?? 'none', apiKey: input.apiKey, apiKeyHeader: input.apiKeyHeader, bearerToken: input.bearerToken, basicUsername: input.basicUsername, basicPassword: input.basicPassword },
      { apiStyle: style.key },
    );
    const prepared = prepareConnectionTest({ ...credentials, baseUrl: input.baseUrl, testEndpoint: '', method: 'GET' });
    if (!prepared.ok) return { found: false, reason: 'configuration', message: prepared.message };

    let response: SafeResponse;
    try {
      response = await safeFetch(prepared.test.url.toString(), { headers: prepared.test.headers, timeoutMs: ENTITY_DISCOVERY_TIMEOUT_MS });
    } catch (error) {
      // a refusal of the SSRF guard, a name that does not resolve, a refused connection, a certificate problem, a timeout, an answer far too big: said as what it is
      return { found: false, reason: 'unreachable', message: classifyNetworkError(error).message };
    }

    if (response.status === 401 || response.status === 403) {
      return { found: false, reason: 'authentication', message: 'Your API did not accept the credentials. Check the authentication in Connection Setup.' };
    }
    if (response.status === 404) {
      return { found: false, reason: 'not_found', message: 'Your API did not answer at the Base URL. Check the API Base URL in Connection Setup.' };
    }
    if (!response.ok) {
      return { found: false, reason: 'unexpected_status', message: `Your API answered with an unexpected result (HTTP ${response.status}).` };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { found: false, reason: 'not_json', message: ENTITY_DISCOVERY_MESSAGE.notJson };
    }
    return readSupportedEntities(body, style.discovery.entitiesField);
  }
}
