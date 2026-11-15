import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../common/entities/base.entity';
import { ACTOR_KIND } from '../../common/constants/auth.constants';

@Entity('audit_logs')
@Index(['moduleName', 'entityId', 'createdAt'])
// The unfiltered/"recent activity" read path (AuditLogQueryService.recent(), and list() with no moduleName
// filter) sorts purely by createdAt DESC with no leading-column match for the index above — see
// 1796100000000-AddAuditLogContextAndIndexes for the full rationale (and why this does not need `id` added
// explicitly: InnoDB appends the primary key to every secondary index automatically).
@Index('IDX_audit_logs_created_at', ['createdAt'])
// list()'s performedBy / action filters (audit-log-query.service.ts, applyFilters) are independent of
// moduleName, so neither can use the composite index's leading column either.
@Index('IDX_audit_logs_performed_by_created_at', ['performedBy', 'createdAt'])
@Index('IDX_audit_logs_action_created_at', ['action', 'createdAt'])
// Phase 6 ("structured logging and request IDs") — lets an investigation jump straight from one request id
// to every audit row it produced, same leading-column reasoning as the three indexes above.
@Index('IDX_audit_logs_request_id', ['requestId'])
export class AuditLog extends BaseEntity {
  @Column({
    name: 'module_name',
    type: 'varchar',
    length: 120,
  })
  moduleName!: string;

  @Column({
    name: 'entity_id',
    type: 'int',
    nullable: true,
  })
  entityId?: number | null;

  @Column({
    type: 'varchar',
    length: 80,
  })
  action!: string;

  @Column({
    name: 'old_value',
    type: 'text',
    nullable: true,
  })
  oldValue?: string | null;

  @Column({
    name: 'new_value',
    type: 'text',
    nullable: true,
  })
  newValue?: string | null;

  @Column({
    name: 'performed_by',
    type: 'int',
    nullable: true,
  })
  performedBy?: number | null;

  /** 'user' or 'system', when a caller explicitly says which (via AuditService.record()'s `actor` parameter
   *  — Phase 1 of the source/status architecture, see docs/SOURCE_REGISTRY_FOUNDATION.md). `null` on every
   *  existing row and on any new row whose caller only passes the raw `performedBy` id (every call site as of
   *  this column's addition) — keeps its current honest meaning, "no actor-kind info captured", exactly as
   *  `performedBy: null` already does for "no acting user". Never set independently of `performedBy`. */
  @Column({
    name: 'actor_type',
    type: 'enum',
    enum: Object.values(ACTOR_KIND),
    nullable: true,
  })
  actorType?: (typeof ACTOR_KIND)[keyof typeof ACTOR_KIND] | null;

  /** The client address the request arrived from, captured ambiently by AuditService.record() from
   *  RequestContextService (src/common/context/request-context.ts) when a request is in flight — the same
   *  reverse-proxy-aware value Express resolves onto `req.ip` (configure-http-security.ts honouring
   *  TRUST_PROXY; see access-denied-audit.ts for the existing precedent of reading it off `req.ip`).
   *  `null` for anything recorded outside a request (a cron job, a seed script, a unit test). Long enough
   *  for an IPv6 literal, same width as `user_login_history.ip_address`/`user_devices.ip_address`. */
  @Column({
    name: 'ip_address',
    type: 'varchar',
    length: 45,
    nullable: true,
  })
  ipAddress?: string | null;

  /** The request's `User-Agent` header, captured the same way and under the same null-outside-a-request
   *  rule as ipAddress above. `text`, not a bounded varchar: a User-Agent string has no fixed sane maximum
   *  (same type `user_devices.user_agent` already uses). */
  @Column({
    name: 'user_agent',
    type: 'text',
    nullable: true,
  })
  userAgent?: string | null;

  /** The request id (`X-Request-Id`; see `RequestContextService`/`REQUEST_ID_HEADER`,
   *  src/common/context/request-context.ts) of the request that caused this entry, captured the same way and
   *  under the same null-outside-a-request rule as ipAddress/userAgent above. Lets a security investigation
   *  jump from this row straight to every structured-log line that same request produced (both carry the
   *  identical id). 36 chars: exactly `crypto.randomUUID()`'s length. */
  @Column({
    name: 'request_id',
    type: 'varchar',
    length: 36,
    nullable: true,
  })
  requestId?: string | null;
}