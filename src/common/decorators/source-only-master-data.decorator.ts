import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ApiForbiddenResponse } from '@nestjs/swagger';
import {
  masterDataSourceOnlyMessage,
  SOURCE_ONLY_MASTER_DATA_KEY,
  SourceOnlyMasterDataGuard,
} from '../guards/source-only-master-data.guard';

/**
 * Marks a route that would create Community, Property or Unit records (a create, or an
 * Excel/CSV import) as closed: SourceOnlyMasterDataGuard answers 403 MASTER_DATA_SOURCE_ONLY to every caller.
 * Master data arrives through the approved external source integration only. One decorator does all three
 * jobs (the metadata the message needs, the guard, the OpenAPI entry), so a route can never carry one
 * without the others. Pass the entity's plural name: @SourceOnlyMasterData('Communities').
 */
export const SourceOnlyMasterData = (entityPlural: string) =>
  applyDecorators(
    SetMetadata(SOURCE_ONLY_MASTER_DATA_KEY, entityPlural),
    UseGuards(SourceOnlyMasterDataGuard),
    ApiForbiddenResponse({ description: masterDataSourceOnlyMessage(entityPlural) }),
  );
