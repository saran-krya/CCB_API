import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsObject } from 'class-validator';

/**
 * PUT /integration-sources/:id/api-definitions — the whole set of API definitions a source saves for itself: `[{ entityType, definition, origin? }]`, one per entity type. `definition` is the engine's request and
 * response shape (api-definition/api-definition.types.ts). The service shapes and checks every definition (api-definition.parser.ts) and refuses the whole request with the problems in words; an empty list
 * removes the source's saved definitions, and it runs on its provider profile and API style again.
 */
export class SaveApiDefinitionsDto {
  @ApiProperty({ type: [Object], description: 'One { entityType, definition, origin? } per entity type. An empty list removes the saved definitions.' })
  // the elements stay plain objects: without this the application's implicit conversion (main.ts) turns each of them into an array and `each value must be an object` refuses the request
  @Type(() => Object)
  @IsArray()
  @ArrayMaxSize(5)
  @IsObject({ each: true })
  apiDefinitions!: Array<Record<string, unknown>>;
}
