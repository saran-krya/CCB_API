import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, In, Repository } from 'typeorm';
import { CreateAuditLogDto } from './dto/create-audit-log.dto';
import { AuditLog } from './entities/audit-log.entity';
import { SORT_ORDER } from '../common/constants/sort.constants';
import { RequestContextService } from '../common/context/request-context';
import { Actor, actorUserId } from '../common/security/actor';

@Injectable()
export class AuditService {
  constructor(
    @InjectRepository(AuditLog)
    private readonly auditRepository: Repository<AuditLog>,
    private readonly requestContext: RequestContextService,
  ) {}

  /**
   * `manager` is optional — pass the CALLER's own transaction manager so this audit insert commits
   * atomically with whatever it's recording, instead of on its own independent connection. Without
   * this, an audit row for an action can commit even when the surrounding transaction that
   * performed the action later fails and rolls back — leaving an audit trail for something that
   * never actually happened. Backward compatible: omitting `manager` uses this service's own
   * injected repository exactly as before.
   *
   * `actor` is optional too (Phase 1 of the source/status architecture, see
   * docs/SOURCE_REGISTRY_FOUNDATION.md) — pass the caller's own `Actor` (src/common/security/actor.ts,
   * already used elsewhere for boot-time seeding and role assignment) to have both `performedBy` AND the new
   * `actorType` derived from it in one go, instead of resolving `performedBy` by hand. Every EXISTING call
   * site omits it and keeps passing a raw `dto.performedBy` id — behavior there is completely unchanged:
   * `actorType` stays `null`, exactly its current meaning ("no actor-kind info captured"). When both `actor`
   * and `dto.performedBy` are given, `actor` wins.
   */
  async record(dto: CreateAuditLogDto, manager?: EntityManager, actor?: Actor): Promise<void> {
    const repo = manager ? manager.getRepository(AuditLog) : this.auditRepository;
    // Ambient, not threaded through every caller's signature — see RequestContextService's own doc
    // comment. `get()` is undefined outside of a request (a cron job, a seed script, a unit test, this
    // service's own tests): all three fields are simply omitted then, exactly like `performedBy` already is
    // for a system-originated entry. SecurityEventService.record() gets this for free too, since it only
    // ever persists by calling this method — matching its own doc comment ("... the request context the
    // audit service adds"). `requestId` (Phase 6) follows the exact same pattern ip/userAgent already do.
    const context = this.requestContext.get();
    const audit = repo.create({
      moduleName: dto.moduleName,
      entityId: dto.entityId,
      action: dto.action,
      oldValue: dto.oldValue === undefined ? null : JSON.stringify(dto.oldValue),
      newValue: dto.newValue === undefined ? null : JSON.stringify(dto.newValue),
      performedBy: actor ? (actorUserId(actor) ?? null) : (dto.performedBy ?? null),
      actorType: actor ? actor.kind : null,
      ipAddress: context?.ipAddress ?? null,
      userAgent: context?.userAgent ?? null,
      requestId: context?.requestId ?? null,
    });

    await repo.save(audit);
  }

  async findByModule(moduleName: string, action?: string | string[], limit = 50) {
    return this.auditRepository.find({
      where: action ? { moduleName, action: Array.isArray(action) ? In(action) : action } : { moduleName },
      order: { createdAt: SORT_ORDER.DESC },
      take: limit,
    });
  }

  // Scoped to ONE specific row (moduleName + entityId), not every row in a module — the real
  // "event timeline for this one record" query, backed by this table's own
  // [moduleName, entityId, createdAt] composite index (audit-log.entity.ts), so this is an
  // already-supported, intended access pattern, not a new strain on the schema.
  async findByModuleAndEntity(moduleName: string, entityId: number, action?: string | string[], limit = 50) {
    return this.auditRepository.find({
      where: action
        ? { moduleName, entityId, action: Array.isArray(action) ? In(action) : action }
        : { moduleName, entityId },
      order: { createdAt: SORT_ORDER.DESC },
      take: limit,
    });
  }
}
