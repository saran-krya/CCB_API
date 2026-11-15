# CCB Platform — Provider Adapter Status (Phase 4)

Record of exactly what integration-provider connectivity exists today, written as part of Phase 4
("Client Data Management & Actual Third-Party Integrations") per its own explicit instruction: *"Do not
claim a live integration without an implemented adapter and verified connection using actual credentials.
Where credentials or specifications are unavailable, finish the generic framework and document the exact
remaining provider-specific work."* Read this before claiming any provider "works," and before starting
real provider-specific adapter work in a future phase.

## What actually works today

**Exactly one real, tested, non-manual data path exists: `GenericRestAdapter`** (Phase 2,
`src/modules/integration/adapters/generic-rest.adapter.ts`) — a real HTTP client speaking ONE documented,
CCB-defined contract: `GET {baseUrl}?entityType=&pageSize=&cursor=&updatedSince=` returning
`{records:[{id,updatedAt?,parentId?,fields}],nextCursor,hasMore}`. Any external system that is willing to
expose (or front with a small translation layer) exactly this shape can be registered as an
`IntegrationSource` with `sourceType` set appropriately and synced for real through Phase 2's
`SyncOrchestratorService` — connection-tested via the real, SSRF-hardened `safeFetch`
(`src/common/utils/connection-test.util.ts`), with real field-ownership enforcement, conflict detection,
retry, and webhook support. This has been verified against real HTTP behavior (connection-test's own spec
suite, 20 tests) and the orchestrator's own test suite (27 tests) — it is real, working software, not a
stub.

**`MockAdapter`** (`src/modules/integration/adapters/mock.adapter.ts`) exists purely for development/testing
(`IntegrationSourceType.TEST_MOCK`, deliberately never exposed in the Add-Integration catalog/dropdown) — it
generates deterministic in-memory records with no network call at all. It is not, and was never claimed to
be, a real provider connection.

## What does NOT exist, and must not be claimed to

**No Salesforce, SAP, Oracle, PMS, ERP, or CRM-specific adapter exists.** The provider catalog's "Connector
Available" / "Configuration Required" / "Not Yet Supported" labels (Phase 1's UI honesty model) are
accurate as of this writing: nothing beyond the generic REST contract above and the manual-entry path is
"Connector Available." Any named vendor shown anywhere in CCB's UI as a catalog option is a configuration
target for the generic framework, not a pre-built, tested connector to that vendor's actual API.

This is the expected, correct state per this roadmap's own instruction, not an oversight: **no real
provider credentials, sandbox accounts, or API specifications for any of Salesforce, SAP, Oracle, or any
specific PMS/ERP/CRM product were available in this project at any point**, and none were fabricated.
Building a connector against a vendor API without ever having seen that API's real documentation or tested
it against a real (even sandbox) account would itself be the fabrication this roadmap explicitly forbids.

## Exactly what a real provider-specific adapter needs, when this work is picked up

For each additional provider (Salesforce, SAP, Oracle, or any other named system), building a REAL adapter
— not a relabeled `GenericRestAdapter` — requires, before any code is written:

1. **The provider's own API documentation** — its actual endpoint shapes, pagination model, and field
   names for whichever of Community/Development/Phase/Property/Unit it will supply data for. These differ
   materially across vendors (e.g. Salesforce's REST/Bulk API query+composite patterns, SAP's OData/BAPI
   surface, a PMS's typically bespoke, non-standard export format) — none of this can be guessed correctly.
2. **Real credentials for at least a sandbox/trial account** — OAuth client id/secret and the provider's
   actual authorization flow (authorization-code, client-credentials, JWT-bearer — these differ per
   vendor and per API), or an API key, whichever the provider actually uses. `GenericRestAdapter`'s own
   `buildAuthHeaders` (`connection-test.util.ts`) already supports API-key/bearer/basic auth generically;
   a provider using OAuth2 authorization-code flow would need a real, new token-refresh implementation,
   which cannot be written or tested without a real client registration.
3. **A verified live connection** — at minimum, one real, successful authenticated request against that
   sandbox account, with its actual response captured and used to confirm the field-mapping/adapter code
   against real data, not assumed data shapes.
4. **The specific field mapping** for whichever of the 5 hierarchy entities that provider will supply —
   this is normally configured per-source already (`IntegrationSource.fieldMapping`, Phase 1) once the
   provider's real field names are known from step 1.

Until all four of these exist for a given provider, that provider's `IntegrationSourceType` value (e.g.
`CRM`, `ERP`, `PMS`, `EPMS`) remains usable only through the generic REST contract or Manual entry — exactly
its current, honest state.
