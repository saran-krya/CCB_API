import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../../common/constants/action-codes.constants';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Permission } from '../../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, RouteScope } from '../../../common/decorators/route-scope.decorator';
import { Actor, SYSTEM_ACTOR } from '../../../common/security/actor';
import { CreateValueMappingDto, ListValueIssuesQueryDto, ListValueMappingsQueryDto, UpdateValueMappingDto } from '../dto/external-value-mapping.dto';
import { ExternalValueMappingService } from './external-value-mapping.service';

const actorOf = (user?: AuthenticatedUser): Actor => (user ? { kind: 'user', id: user.sub, roleNames: user.roleNames ?? [user.roleName] } : SYSTEM_ACTOR);

/**
 * The value mappings of an integration source: what the source's words for a meter's type, size, communication type and unit of measure mean in CCB's lists. They are part of the source's
 * FIELD MAPPING — a business setting (docs/INTEGRATION_RESPONSIBILITIES.md) — so reading them takes INTEGRATION_SOURCE_VIEW and changing them INTEGRATION_SOURCE_MANAGE, and the platform
 * administrator (who holds neither) reaches none of them. Retrying the records that failed for want of a mapping is the existing "Retry failed records" (INTEGRATION_SOURCE_SYNC).
 */
@ApiBearerAuth()
@ApiTags('Integration Value Mappings')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'integration-sources', version: '1' })
export class ExternalValueMappingController {
  constructor(private readonly valueMappings: ExternalValueMappingService) {}

  @Get(':id/value-mappings')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'The value mappings of one source: for each meter list field (type, size, communication type, unit of measure) the external words it sends and the CCB list value each one means.' })
  listValueMappings(@Param('id', ParseIntPipe) id: number, @Query() query: ListValueMappingsQueryDto) {
    return this.valueMappings.list(id, query);
  }

  @Post(':id/value-mappings')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE)
  @ApiOperation({ summary: 'State what an external word means in CCB. The CCB code must be an existing, active value of the field\'s list — a mapping never creates a list value. Saving it clears the word from the unmapped values.' })
  createValueMapping(@Param('id', ParseIntPipe) id: number, @Body() dto: CreateValueMappingDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.valueMappings.create(id, dto, actorOf(user));
  }

  @Patch(':id/value-mappings/:mappingId')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Change the CCB value a mapping points at, or switch it on or off. The word, the field and the entity type are the mapping\'s identity: delete it and add another to change them.' })
  updateValueMapping(@Param('id', ParseIntPipe) id: number, @Param('mappingId', ParseIntPipe) mappingId: number, @Body() dto: UpdateValueMappingDto, @CurrentUser() user?: AuthenticatedUser) {
    return this.valueMappings.update(id, mappingId, dto, actorOf(user));
  }

  @Delete(':id/value-mappings/:mappingId')
  @HttpCode(HttpStatus.OK)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Delete a mapping. Meters already synchronized keep the CCB values they have; the word is unresolved again at its next synchronization.' })
  async deleteValueMapping(@Param('id', ParseIntPipe) id: number, @Param('mappingId', ParseIntPipe) mappingId: number, @CurrentUser() user?: AuthenticatedUser) {
    await this.valueMappings.remove(id, mappingId, actorOf(user));
    return { deleted: true };
  }

  @Get(':id/unmapped-values')
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_VIEW)
  @ApiOperation({ summary: 'The words of this source CCB could not turn into a list value (no mapping, a mapping that is switched off, or one pointing at a value that is no longer active) — what an administrator has to map. Only what is still unresolved is listed.' })
  listUnmappedValues(@Param('id', ParseIntPipe) id: number, @Query() query: ListValueIssuesQueryDto) {
    return this.valueMappings.listIssues(id, query);
  }

  @Delete(':id/unmapped-values/:issueId')
  @HttpCode(HttpStatus.OK)
  @Permission(ACTION_CODES.INTEGRATION_SOURCE_MANAGE)
  @ApiOperation({ summary: 'Take a word off the unmapped values because it will not be mapped. The records that carried it stay in the retry queue.' })
  async dismissUnmappedValue(@Param('id', ParseIntPipe) id: number, @Param('issueId', ParseIntPipe) issueId: number, @CurrentUser() user?: AuthenticatedUser) {
    await this.valueMappings.dismissIssue(id, issueId, actorOf(user));
    return { dismissed: true };
  }
}
