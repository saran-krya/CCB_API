import { SORT_ORDER } from '../../common/constants/sort.constants';

/** The effect of a policy statement. `Allow` is the only effect that exists — nothing can write another value. */
export const POLICY_EFFECT = {
  ALLOW: 'Allow',
} as const;

/** The 403 when a Business administrator reaches for the system permission catalogue (`GET iam/resources`): the catalogue is System Administration's. */
export const CATALOGUE_SYSTEM_ONLY_MESSAGE = 'The permission catalogue belongs to System Administration.';

/** The "Type" an inline policy shows in a role's Permissions list, next to the shared policies' `POLICY_TYPE_LABEL` ("System-managed" / "Custom"). */
export const INLINE_POLICY_TYPE_LABEL = 'Inline';

/** Load an inline policy together with its statements (and each statement's resource). */
export const WITH_STATEMENTS = { statements: { resource: true } } as const;

/** Statements come back in the order they were saved, so an edit screen always lists them the same way. */
export const STATEMENTS_IN_SAVED_ORDER = { id: SORT_ORDER.ASC, statements: { id: SORT_ORDER.ASC } } as const;
