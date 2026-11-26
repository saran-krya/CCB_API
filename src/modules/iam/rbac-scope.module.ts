import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Role } from '../role/entities/role.entity';
import { Policy } from './entities/policy.entity';
import { RbacScopeEntry } from './entities/rbac-scope-entry.entity';
import { RbacScopeService } from './rbac-scope.service';

/**
 * The RBAC scope registry (docs/PLATFORM_RBAC.md) — GLOBAL, like the audit module, because everything that has to tell a platform role from a business one needs it (the sign-in strategy, the
 * permission resolver, the role / policy / user services) and it depends on nothing but three repositories, so there is no module cycle to avoid by importing it piecemeal.
 */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([RbacScopeEntry, Role, Policy])],
  providers: [RbacScopeService],
  exports: [RbacScopeService],
})
export class RbacScopeModule {}
