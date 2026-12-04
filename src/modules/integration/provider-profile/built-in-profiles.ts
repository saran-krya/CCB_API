import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceType, ProviderKey } from '../entities/integration-source.entity';
import { SYNC_DIRECTION } from '../integration.constants';
import { INTERNAL_MANUAL_PROVIDER_KEY, INTERNAL_MOCK_PROVIDER_KEY } from './provider-profile.constants';
import { PROFILE_AUTH_METHODS, PROFILE_CONNECTOR, PROFILE_STATUS, ProfileEntityDefinition, ProviderProfile } from './provider-profile.types';

/**
 * The profiles the registry ships with. The five REST profiles are ONE connector, and every one of them — Generic REST API and its four system categories (PMS, EPMS, ERP, CRM) — runs on the ONE shared
 * REST engine and carries, as its version 1, the original CCB Generic REST contract exactly as `GenericRestAdapter` has always spoken it:
 *
 *   GET {Base URL}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]
 *   → 200 { "records": [{ "id", "updatedAt"?, "parentId"?, "fields": { … } }], "nextCursor": string | null, "hasMore": boolean }
 *
 * so every source registered before profiles existed keeps working with no change. A system category (`categoryOf` names Generic REST API) differs from it in what it CLASSIFIES (the kind of system that is
 * connected: PMS, EPMS, ERP or CRM; Generic REST API itself is the category Other), in what the wizard pre-selects, and in its words — not in its engine and not in its name: all five are "Generic REST API".
 * A category is still a profile of its own, bound to a source by key and version, which is why `custom_pms`, `custom_epms`, `other_erp` and `other_crm` keep the keys the sources registered under them hold.
 * Salesforce, SAP and Oracle are planned: no connector for their own APIs exists (and none is invented here), so they cannot be configured, enabled or synchronized.
 */

const ALL_ENTITIES: readonly MappedEntityType[] = [
  MappedEntityType.COMMUNITY,
  MappedEntityType.PROPERTY,
  MappedEntityType.UNIT,
  MappedEntityType.MASTER_METER,
  MappedEntityType.SUB_METER,
];
const HIERARCHY_ENTITIES: readonly MappedEntityType[] = [MappedEntityType.COMMUNITY, MappedEntityType.PROPERTY, MappedEntityType.UNIT];

/** The CCB Generic REST contract for one entity type. A fresh object each call: profiles never share mutable state. */
export function ccbContractEntity(): ProfileEntityDefinition {
  return {
    method: 'GET',
    path: '',
    params: {
      entityType: { name: 'entityType', in: 'query' },
      pageSize: { name: 'pageSize', in: 'query' },
      updatedSince: { name: 'updatedSince', in: 'query', format: 'iso' },
    },
    pagination: { type: 'cursor', cursorParam: { name: 'cursor', in: 'query' }, nextCursorPath: 'nextCursor', hasMorePath: 'hasMore' },
    response: { recordsPath: 'records', idPath: 'id', updatedAtPath: 'updatedAt', updatedAtFormat: 'iso', parentIdPath: 'parentId', fieldsPath: 'fields' },
  };
}

const ccbContractEntities = (types: readonly MappedEntityType[] = ALL_ENTITIES): Partial<Record<MappedEntityType, ProfileEntityDefinition>> =>
  Object.fromEntries(types.map((type) => [type, ccbContractEntity()]));

const CATEGORY_NOTE = "The shared CCB Generic REST connector, speaking the CCB Generic REST contract. The system category classifies the system you connect; it is not a connector for any particular vendor's own API.";
const contractSentence = 'It uses the CCB Generic REST API contract: the system, or a thin adapter in front of it, answers the request and response format shown below.';

/** A system category of the Generic REST API connector: the same engine, contract and name, classified as a kind of system (`sourceType`). Still a profile of its own, so a source stays bound to it by key and version. */
function restCategory(input: { key: ProviderKey; sourceType: IntegrationSourceType; kind: string; logo: string }): ProviderProfile {
  return {
    key: input.key,
    version: 1,
    name: 'Generic REST API',
    description: `Generic REST API for ${input.kind}. ${contractSentence}`,
    sourceType: input.sourceType,
    categoryOf: ProviderKey.GENERIC_REST_API,
    connector: PROFILE_CONNECTOR.GENERIC_REST,
    status: PROFILE_STATUS.IMPLEMENTED,
    statusNote: CATEGORY_NOTE,
    listed: true,
    logo: input.logo,
    auth: { methods: [...PROFILE_AUTH_METHODS], default: 'none' },
    connectionTest: {},
    syncDirections: [SYNC_DIRECTION.INBOUND],
    webhook: true,
    entities: ccbContractEntities(),
    // Meters are never pre-selected: a meter synced from outside creates inventory and goes to review, so choosing it is a decision.
    defaults: { entities: [...HIERARCHY_ENTITIES] },
  };
}

function plannedVendor(input: { key: ProviderKey; name: string; sourceType: IntegrationSourceType; kind: string; logo: string }): ProviderProfile {
  return {
    key: input.key,
    version: 1,
    name: input.name,
    description: `Planned. ${input.kind}. No connector exists yet.`,
    sourceType: input.sourceType,
    connector: PROFILE_CONNECTOR.VENDOR_API,
    status: PROFILE_STATUS.PLANNED,
    statusNote: `No connector for ${input.name}'s own API exists yet, so a source of this provider cannot be configured, enabled or synchronized. Use Generic REST API for a system that can answer the CCB Generic REST contract.`,
    listed: true,
    logo: input.logo,
    auth: { methods: [], default: 'none' },
    connectionTest: {},
    syncDirections: [],
    webhook: false,
    entities: {},
    defaults: {},
  };
}

export const BUILT_IN_PROVIDER_PROFILES: readonly ProviderProfile[] = [
  {
    key: ProviderKey.GENERIC_REST_API,
    version: 1,
    name: 'Generic REST API',
    description: 'Connect external systems that expose REST APIs compatible with the CCB Generic REST API contract. Supports integration with different business system categories through a shared connector.',
    sourceType: IntegrationSourceType.OTHER_EXTERNAL,
    connector: PROFILE_CONNECTOR.GENERIC_REST,
    status: PROFILE_STATUS.IMPLEMENTED,
    statusNote: 'The one REST connector CCB runs. A system that answers the CCB Generic REST contract can be synchronized through it.',
    listed: true,
    logo: 'rest-api',
    auth: { methods: [...PROFILE_AUTH_METHODS], default: 'none' },
    connectionTest: {},
    syncDirections: [SYNC_DIRECTION.INBOUND],
    webhook: true,
    entities: ccbContractEntities(),
    defaults: {},
  },
  restCategory({ key: ProviderKey.CUSTOM_PMS, sourceType: IntegrationSourceType.PMS, kind: 'a property management system', logo: 'pms' }),
  restCategory({ key: ProviderKey.CUSTOM_EPMS, sourceType: IntegrationSourceType.EPMS, kind: 'an enterprise property management system', logo: 'epms' }),
  restCategory({ key: ProviderKey.OTHER_ERP, sourceType: IntegrationSourceType.ERP, kind: 'an ERP system', logo: 'erp' }),
  restCategory({ key: ProviderKey.OTHER_CRM, sourceType: IntegrationSourceType.CRM, kind: 'a CRM system', logo: 'crm' }),
  plannedVendor({ key: ProviderKey.SALESFORCE_CRM, name: 'Salesforce', sourceType: IntegrationSourceType.CRM, kind: 'A customer relationship management platform', logo: 'salesforce' }),
  plannedVendor({ key: ProviderKey.SAP_ERP, name: 'SAP', sourceType: IntegrationSourceType.ERP, kind: 'An enterprise resource planning suite', logo: 'sap' }),
  plannedVendor({ key: ProviderKey.ORACLE_ERP, name: 'Oracle', sourceType: IntegrationSourceType.ERP, kind: 'Oracle Cloud ERP', logo: 'oracle' }),

  // Internal: bound to a source by its type, never chosen from the catalog.
  {
    key: INTERNAL_MANUAL_PROVIDER_KEY,
    version: 1,
    name: 'Manual (CCB Admin)',
    description: 'The built-in source of every record CCB holds today. There is nothing to synchronize from.',
    sourceType: IntegrationSourceType.INTERNAL_MANUAL,
    connector: PROFILE_CONNECTOR.NONE,
    status: PROFILE_STATUS.IMPLEMENTED,
    listed: false,
    logo: 'manual',
    auth: { methods: ['none'], default: 'none' },
    connectionTest: {},
    syncDirections: [],
    webhook: false,
    entities: {},
    defaults: {},
  },
  {
    key: INTERNAL_MOCK_PROVIDER_KEY,
    version: 1,
    name: 'Test source (mock)',
    description: 'Deterministic in-memory data for exercising the synchronization engine. Never offered in the catalog.',
    sourceType: IntegrationSourceType.TEST_MOCK,
    connector: PROFILE_CONNECTOR.MOCK,
    status: PROFILE_STATUS.IMPLEMENTED,
    listed: false,
    logo: 'rest-api',
    auth: { methods: ['none'], default: 'none' },
    connectionTest: {},
    syncDirections: [SYNC_DIRECTION.INBOUND],
    webhook: true,
    entities: ccbContractEntities(),
    defaults: {},
  },
];
