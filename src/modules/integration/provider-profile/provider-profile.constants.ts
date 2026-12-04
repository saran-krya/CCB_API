import { IntegrationSourceType } from '../entities/integration-source.entity';
import { PROFILE_STATUS, ProfileStatus } from './provider-profile.types';

/** The profile every source resolves to when it names no provider: a source registered through the plain manual form, and — through version 1 — every source that predates provider profiles. It carries the
 *  original CCB Generic REST contract unchanged, which is what every existing source was built against. */
export const DEFAULT_PROVIDER_KEY = 'generic_rest_api';

/** A source with no pinned profile version (every source registered before profiles existed) runs on version 1 of its provider. Version 1 of every REST profile IS the original CCB contract. */
export const LEGACY_PROFILE_VERSION = 1;

/** The provider key of the built-in Manual source: nothing to synchronize from. */
export const INTERNAL_MANUAL_PROVIDER_KEY = 'internal_manual';
/** The provider key of the test source: the deterministic mock adapter. Never offered in the catalog. */
export const INTERNAL_MOCK_PROVIDER_KEY = 'internal_test_mock';

/** `integration_sources.provider_key` is a VARCHAR(50): a key is lower-case words joined by underscores, validated here and — for a source — against the registry. */
export const PROVIDER_KEY_MAX_LENGTH = 50;
export const PROVIDER_KEY_PATTERN = /^[a-z][a-z0-9_]{1,49}$/;

export const PROFILE_STATUS_LABEL: Readonly<Record<ProfileStatus, string>> = {
  [PROFILE_STATUS.IMPLEMENTED]: 'Implemented',
  [PROFILE_STATUS.TEMPLATE]: 'Template',
  [PROFILE_STATUS.PLANNED]: 'Planned',
};

/** The System Category of a profile or of a source, in words: the long form and the short form where space is tight (a card's corner). The five external categories are the ones a person chooses between
 *  when configuring the Generic REST API connector (CATEGORY_ORDER below). */
export const CATEGORY_LABEL: Readonly<Record<IntegrationSourceType, { label: string; short: string }>> = {
  [IntegrationSourceType.PMS]: { label: 'Property Management System', short: 'PMS' },
  [IntegrationSourceType.EPMS]: { label: 'Enterprise Property Management System', short: 'EPMS' },
  [IntegrationSourceType.ERP]: { label: 'Enterprise Resource Planning', short: 'ERP' },
  [IntegrationSourceType.CRM]: { label: 'Customer Relationship Management', short: 'CRM' },
  [IntegrationSourceType.OTHER_EXTERNAL]: { label: 'Other', short: 'Other' },
  [IntegrationSourceType.CLIENT]: { label: 'Client-side system', short: 'Client' },
  [IntegrationSourceType.INTERNAL_MANUAL]: { label: 'Manual', short: 'Manual' },
  [IntegrationSourceType.TEST_MOCK]: { label: 'Test', short: 'Test' },
};

/** The order the system categories of a connector are offered in (a category outside it comes after these, in registry order). */
export const CATEGORY_ORDER: readonly IntegrationSourceType[] = [
  IntegrationSourceType.PMS,
  IntegrationSourceType.EPMS,
  IntegrationSourceType.ERP,
  IntegrationSourceType.CRM,
  IntegrationSourceType.OTHER_EXTERNAL,
];

/** Bounds a profile (and what is derived from it) stays within — checked when the registry is built, so a malformed profile fails at start-up rather than in the middle of a sync. */
export const PROFILE_LIMITS = {
  pathMaxLength: 500,
  paramNameMaxLength: 64,
  jsonPathMaxLength: 200,
  staticParamsMax: 20,
  /** The most constant headers one entity definition may send. */
  staticHeadersMax: 10,
  /** The longest value of a static query parameter or header (a constant of a request, never a credential). */
  staticValueMaxLength: 500,
  defaultMappingMax: 100,
  /** The most pages one entity type may take in one run — a provider whose paging never ends is stopped, not followed forever. */
  maxPagesPerEntity: 10_000,
  /** The most records one entity type may hand back in one run — a provider that sends more than this is stopped, not followed (a source may state a lower limit of its own, never a higher one). */
  maxRecordsPerEntity: 1_000_000,
  /** The most records one page may be asked for (a source's own page size, and the run setting, are never above it). */
  pageSizeMax: 500,
  /** The page size a run asks for when neither the entity type's definition nor the source's run settings state one. */
  pageSizeDefault: 100,
  /** The longest display name an entity definition may carry. */
  displayNameMaxLength: 80,
} as const;
