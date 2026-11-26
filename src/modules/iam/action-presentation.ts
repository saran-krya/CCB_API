// How the Policy editor presents an Action — its "access level" (Read / Write / Manage access) and the
// short label shown next to its checkbox. Owned by the API and sent with every resource's
// available actions (see IamService.findAllResourcesWithActions), so the web client carries no copy of the
// naming conventions or the label allowlist.
//
// Presentation only: derived from each action code's own naming convention, it introduces no new backend
// concept or schema field and never decides what is actually granted (the action codes themselves do).

export type AccessLevel = 'read' | 'write' | 'permissions';

// Order: Read, Write, Manage access. `order` is what clients sort the sections by.
const ACCESS_LEVELS: Record<AccessLevel, { label: string; order: number }> = {
  read: { label: 'Read', order: 1 },
  write: { label: 'Write', order: 2 },
  permissions: { label: 'Manage access', order: 3 },
};

//   - Read: view/list/detail actions (VIEW_* / *_VIEW).
//   - Write: every state-changing action — create, edit, delete, submit, approve, reject,
//     activate/deactivate, export, import, and any other resource-specific capability.
//   - Manage access (key `permissions`): actions that grant or configure who else has access. Deliberately
//     narrow — not "any action that sounds administrative". Widen only if a future action code genuinely
//     manages who has access; never to catch ordinary business actions like approve/reject/export.
const READ_PREFIX = /^VIEW_/;
const READ_SUFFIX = /_VIEW$/;
const PERMISSIONS_MANAGEMENT_PATTERN = /MANAGE_APPROVERS|ATTACH_POLICY|DETACH_POLICY|MANAGE_PERMISSIONS/;

export function getAccessLevel(code: string): AccessLevel {
  if (PERMISSIONS_MANAGEMENT_PATTERN.test(code)) return 'permissions';
  if (READ_PREFIX.test(code) || READ_SUFFIX.test(code)) return 'read';
  return 'write';
}

// Simplified labels for the editor's two-panel workspace. The real Action.name stays fully descriptive ("View
// Tariff Detail", ...) and unique (actions.name has a DB-level unique index). These codes are exactly the
// surviving codes from the permission-code consolidation (migration 1792800000000-ConsolidateDuplicateActionCodes
// CODE_MERGE_MAP) — each absorbed duplicate codes for the same capability, so a bare verb is accurate: the
// editor's resource header already makes the resource-specific suffix redundant. An allowlist, not a heuristic,
// so an action whose full name is still the right thing to show is never over-simplified.
const ACTION_DISPLAY_LABELS: Record<string, string> = {
  VIEW_USER: 'View',
  CREATE_USER: 'Create',
  EDIT_USER: 'Edit',
  DELETE_USER: 'Delete',
  TARIFF_VIEW: 'View',
  TARIFF_APPROVE: 'Approve',
  TARIFF_REJECT: 'Reject',
  VIEW_BILLING_CYCLE: 'View',
  BILLING_CYCLE_APPROVE: 'Approve',
  BILLING_CYCLE_REJECT: 'Reject',
  VIEW_REGISTRATION_REQUESTS: 'View',
  APPROVE_REGISTRATION_REQUEST: 'Approve',
  REJECT_REGISTRATION_REQUEST: 'Reject',
};

/** An action's name written as one AWS-style identifier: the words run together, each starting with a capital, and any
 *  punctuation dropped — "Deprecate Billing Cycle" -> "DeprecateBillingCycle", "Approve / Reject / Return Bill Run" ->
 *  "ApproveRejectReturnBillRun", "Register Meter (Inventory)" -> "RegisterMeterInventory". Only the first letter of a word is
 *  touched, so an acronym ("SFTP") keeps its capitals, and a name that is already one word comes back unchanged. */
export function toCamelCaseName(name: string): string {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (words.length === 0) return name;
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
}

export interface ActionPresentation {
  accessLevel: AccessLevel;
  accessLevelLabel: string;
  accessLevelOrder: number;
  displayLabel: string;
}

/** What one statement grants on one resource, as data the client words in its own language: nothing, everything the resource offers, or some of it
 *  (and in which access levels — "Read", "Write", … — in the catalogue's order). */
export interface AccessSummary {
  kind: 'none' | 'limited' | 'full';
  levels: string[];
}

/** Summarises `grantedCodes` against the actions the resource offers. Presentation only — never decides what is actually granted (the codes do). A
 *  granted code the catalogue no longer has contributes no level, and "full" needs every available action granted. */
export function summarizeAccess(
  grantedCodes: readonly string[],
  available: ReadonlyArray<{ code: string; accessLevelLabel: string; accessLevelOrder: number }>,
): AccessSummary {
  if (grantedCodes.length === 0) return { kind: 'none', levels: [] };
  const granted = new Set(grantedCodes);
  if (available.length > 0 && available.every((action) => granted.has(action.code))) return { kind: 'full', levels: [] };
  const levels = new Map<string, number>();
  for (const action of available) {
    if (granted.has(action.code)) levels.set(action.accessLevelLabel, action.accessLevelOrder);
  }
  return { kind: 'limited', levels: [...levels].sort((a, b) => a[1] - b[1]).map(([label]) => label) };
}

export function describeAction(code: string, name: string): ActionPresentation {
  const accessLevel = getAccessLevel(code);
  const { label, order } = ACCESS_LEVELS[accessLevel];
  return {
    accessLevel,
    accessLevelLabel: label,
    accessLevelOrder: order,
    // The allowlisted short label ("View") where there is one, otherwise the descriptive name as one camel-case identifier.
    displayLabel: ACTION_DISPLAY_LABELS[code] ?? toCamelCaseName(name),
  };
}
