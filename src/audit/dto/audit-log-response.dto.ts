import { PaginatedResult } from '../../common/interfaces/paginated-result.interface';

export interface AuditLogActor {
  id: number;
  /** "First Last", or the email when the account has no name; `null` when the account no longer exists. */
  name: string | null;
  email: string | null;
}

export interface AuditLogListItem {
  id: number;
  createdAt: string;
  moduleName: string;
  moduleLabel: string;
  action: string;
  actionLabel: string;
  /** The affected record's id within `moduleName`, when the entry concerns one specific record. */
  entityId: number | null;
  /** `null` for an entry with no acting user (a system job, or a sign-in attempt before any user was known). */
  performedBy: AuditLogActor | null;
  /** 'system' for an automated process, 'user' when the entry was explicitly recorded as a human action;
   *  `null` for an entry that never captured this distinction (every entry written before this field existed,
   *  and most since — only a caller that explicitly passes an `Actor` to AuditService.record() sets it). Do
   *  not read `null` as "system" — it means "unknown", same as `performedBy: null` already does. */
  actorType: 'user' | 'system' | null;
  /** Whether the entry stored an old and/or new value worth opening. */
  hasDetails: boolean;
}

export interface AuditLogDetail extends AuditLogListItem {
  /** Parsed from the stored JSON (raw text if it was not JSON); secret-looking string values are masked. */
  oldValue: unknown;
  newValue: unknown;
}

/** One row of GET /audit-logs/export (CSV). Deliberately NOT part of AuditLogListItem/AuditLogDetail — the ordinary
 *  list/detail views stay exactly as they were (ip/user-agent would be sensitive, free-text, rarely-wanted bulk on
 *  every row) and only the export, whose entire purpose is to hand the investigator this context, carries it. */
export interface AuditLogExportRow extends AuditLogListItem {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuditLogFilterOption {
  value: string;
  label: string;
}

export interface AuditLogListResponse extends PaginatedResult<AuditLogListItem> {
  meta: {
    modules: AuditLogFilterOption[];
    actions: AuditLogFilterOption[];
  };
}
