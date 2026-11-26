import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../modules/user/entities/user.entity';
import { AccessDeniedAuditService } from '../common/security/access-denied-audit';
import { RequestContextService } from '../common/context/request-context';
import { AuditLogController } from './audit-log.controller';
import { BusinessAuditLogController } from './business-audit-log.controller';
import { AuditLogQueryService } from './audit-log-query.service';
import { AuditService } from './audit.service';
import { SecurityEventService } from './security-event.service';
import { AuditLog } from './entities/audit-log.entity';

// `User` is registered only so the read side can show WHO performed an entry (a join on performed_by); nothing here writes to it.
// RequestContextService lives under src/common (shared, reusable ambient request context) but is registered and
// exported from here — the one @Global module that already needs it (AuditService) and already is where every
// other consumer looks it up from via DI, same as AccessDeniedAuditService above.
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([AuditLog, User])],
  controllers: [AuditLogController, BusinessAuditLogController],
  providers: [AuditService, AuditLogQueryService, SecurityEventService, AccessDeniedAuditService, RequestContextService],
  exports: [AuditService, AuditLogQueryService, SecurityEventService, AccessDeniedAuditService, RequestContextService],
})
export class AuditModule {}
