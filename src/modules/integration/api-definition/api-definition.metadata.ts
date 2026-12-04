import { CONTEXT_FIELDS_BY_ENTITY, OWNABLE_FIELDS_BY_ENTITY, PARENT_ENTITY_TYPE, REQUIRED_FIELDS_BY_ENTITY, SYNC_ORDER } from '../integration.constants';
import { API_STYLE, API_STYLES, styleEntityDefinition, suppliedEntityTypes } from '../provider-profile/api-styles';
import { FIELD_RULE_LIMITS, TRANSFORM_CATALOG } from '../provider-profile/field-rules';
import { PROFILE_LIMITS } from '../provider-profile/provider-profile.constants';
import type { ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import {
  API_DEFINITION_FORMAT_VERSION,
  ApiDefinitionCcbField,
  ApiDefinitionEntityMetadata,
  ApiDefinitionMap,
  ApiDefinitionMetadata,
  ApiDefinitionTemplate,
} from './api-definition.types';

/**
 * The vocabulary the definition editor draws itself from — sent by the API, so no screen keeps a list of its own: the kinds of paging, the transformations of a field rule, the CCB fields each entity type can be
 * filled with (and which are required), the limits, and the patterns CCB ships as TEMPLATES to start from. Everything here is derived from the engine's own definitions and constants: nothing is written out twice.
 */

/** `unitNumber` → "Unit number", `master_meters` → "Master meters". */
export function humanize(key: string): string {
  const spaced = key.replace(/_/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function ccbFieldsOf(entityType: (typeof SYNC_ORDER)[number]): ApiDefinitionCcbField[] {
  const required = new Set<string>(REQUIRED_FIELDS_BY_ENTITY[entityType] ?? []);
  const owned: ApiDefinitionCcbField[] = (OWNABLE_FIELDS_BY_ENTITY[entityType] ?? []).map((key) => ({ key, label: humanize(key), required: required.has(key), reported: false }));
  const reported: ApiDefinitionCcbField[] = (CONTEXT_FIELDS_BY_ENTITY[entityType] ?? []).map((key) => ({ key, label: humanize(key), required: false, reported: true }));
  return [...owned, ...reported];
}

function entityTypesMetadata(): ApiDefinitionEntityMetadata[] {
  return SYNC_ORDER.map((entityType) => ({ entityType, label: humanize(entityType), parentEntityType: PARENT_ENTITY_TYPE[entityType] ?? null, ccbFields: ccbFieldsOf(entityType) }));
}

/** The patterns CCB ships, each as complete definitions for the entity types it supplies — a starting point only; a source that started from one keeps nothing of it but what it saved. */
function templatesFor(profile: ProviderProfile | undefined): ApiDefinitionTemplate[] {
  return API_STYLES.map((style) => {
    const definitions: ApiDefinitionMap = {};
    for (const entityType of suppliedEntityTypes(style, profile)) {
      const definition = styleEntityDefinition(style, entityType, profile);
      if (definition) definitions[entityType] = JSON.parse(JSON.stringify(definition)) as ProfileEntityDefinition;
    }
    return {
      key: style.key,
      label: style.label,
      description: style.description,
      auth: style.auth ? { apiKeyHeader: style.auth.apiKeyHeader, alsoBearer: style.auth.alsoBearer } : null,
      connectionTest: style.connectionTest
        ? { endpoint: style.connectionTest.endpoint, method: style.connectionTest.method, expectedStatusCodes: [...style.connectionTest.expectedStatusCodes] }
        : null,
      definitions,
    };
  });
}

export function buildApiDefinitionMetadata(profile?: ProviderProfile): ApiDefinitionMetadata {
  return {
    formatVersion: API_DEFINITION_FORMAT_VERSION,
    methods: ['GET', 'POST'],
    placements: ['query', 'body'],
    timeFormats: ['iso', 'epoch_seconds', 'epoch_ms'],
    paginationTypes: [
      { type: 'none', label: 'One answer', description: 'Everything arrives in a single answer.' },
      { type: 'cursor', label: 'Cursor', description: 'The answer names where the next page starts; CCB sends that back until the answer says there is no more.' },
      { type: 'page', label: 'Page number', description: 'CCB asks for page 1, 2, 3 … until the last page the answer states (its total-pages path), a page that comes back shorter than the page size, or an empty one.' },
      { type: 'offset', label: 'Offset', description: 'CCB asks from offset 0 and then after each page, until a page comes back shorter than the page size, or empty.' },
    ],
    keyStyles: [
      { key: 'as_is', label: 'As sent', description: 'Field names are used exactly as the system sends them.' },
      { key: 'snake_to_camel', label: 'Also as camelCase', description: 'A field such as unit_number is also offered as unitNumber (the original name stays), so a system whose names match CCB’s needs no mapping.' },
    ],
    idFormats: [
      { key: 'any', label: 'Any text or number', description: 'An id is whatever the system sends.' },
      { key: 'numeric', label: 'Whole number', description: 'Every id, and every reference to a parent, must be a whole number; a code such as RIV-T01 is refused as a problem of that record.' },
    ],
    recordErrorPolicies: [
      { key: 'abort', label: 'Stop the run', description: 'The first record that cannot be read fails the whole fetch.' },
      { key: 'collect', label: 'Report the record and go on', description: 'A record that cannot be read is reported as failed with the reason; every other record of the page is still processed.' },
    ],
    transforms: TRANSFORM_CATALOG,
    unmappedPolicies: [
      { key: 'keep', label: 'Keep the value as it is' },
      { key: 'default', label: 'Use the default' },
      { key: 'null', label: 'Set empty' },
      { key: 'fail', label: 'Fail the record' },
    ],
    entityTypes: entityTypesMetadata(),
    limits: {
      pathMaxLength: PROFILE_LIMITS.pathMaxLength,
      staticParamsMax: PROFILE_LIMITS.staticParamsMax,
      staticHeadersMax: PROFILE_LIMITS.staticHeadersMax,
      staticValueMaxLength: PROFILE_LIMITS.staticValueMaxLength,
      rulesPerEntityMax: FIELD_RULE_LIMITS.rulesPerEntityMax,
      transformsMax: FIELD_RULE_LIMITS.transformsMax,
      valueMapEntriesMax: FIELD_RULE_LIMITS.valueMapEntriesMax,
      pageSizeMax: PROFILE_LIMITS.pageSizeMax,
      pageSizeDefault: PROFILE_LIMITS.pageSizeDefault,
      maxPagesMax: PROFILE_LIMITS.maxPagesPerEntity,
      maxRecordsMax: PROFILE_LIMITS.maxRecordsPerEntity,
      displayNameMax: PROFILE_LIMITS.displayNameMaxLength,
    },
    // a new source starts from the provider's own default pattern (the first style: the contract every source registered before styles existed speaks)
    defaultTemplateKey: API_STYLE.CCB_CONTRACT,
    templates: templatesFor(profile),
  };
}
