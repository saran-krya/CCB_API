import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { BasePaginationDto } from '../../../common/dto/base-pagination.dto';
import { SearchTerm } from '../../../common/dto/search-term.decorator';
import { SortableBy } from '../../../common/dto/sortable-by.decorator';
import { aliasColumns } from '../../../common/utils/sort.util';
import { CommunityStatus } from '../entities/community.entity';

/** The fields the Communities list can be sorted by (`sortBy`) → the column each sorts on. The list's query contract: anything else is a 400. Only columns the list query SELECTs (TypeORM cannot page a query ordered by a column it does not select). */
export const COMMUNITY_SORT_COLUMNS = aliasColumns('c', ['name', 'code', 'businessCode', 'status', 'city', 'location', 'createdAt']);
/** What the Communities `search` looks in — every word must match one of these. */
export const COMMUNITY_SEARCH_COLUMNS = ['c.name', 'c.code', 'c.businessCode', 'c.city', 'c.location'] as const;

export class CreateCommunityDto {
  @ApiProperty({ example: 'Azizi Rivera' })
  @IsString()
  @MaxLength(160)
  name!: string;

  @ApiProperty({ example: 'AZR' })
  @IsString()
  @MaxLength(50)
  code!: string;

  @ApiPropertyOptional({ enum: CommunityStatus, default: CommunityStatus.ACTIVE })
  @IsEnum(CommunityStatus)
  @IsOptional()
  status?: CommunityStatus;

  @ApiPropertyOptional({ example: 'A premier residential community in Dubai.' })
  @IsString()
  @IsOptional()
  description?: string;

  @ApiPropertyOptional({ example: 'Al Jadaf, Dubai' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  location?: string;

  @ApiPropertyOptional({ example: 'Al Jadaf Road, Dubai' })
  @IsString()
  @MaxLength(255)
  @IsOptional()
  address?: string;

  @ApiPropertyOptional({ example: 'Dubai' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  city?: string;

  @ApiPropertyOptional({ example: 'Dubai' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  state?: string;

  @ApiPropertyOptional({ example: '00000' })
  @IsString()
  @MaxLength(20)
  @IsOptional()
  zipCode?: string;

  @ApiPropertyOptional({ example: 'UAE', default: 'UAE' })
  @IsString()
  @MaxLength(100)
  @IsOptional()
  country?: string;

  @ApiPropertyOptional({ example: 'Ahmed Al Mansoori' })
  @IsString()
  @MaxLength(160)
  @IsOptional()
  contactPerson?: string;

  @ApiPropertyOptional({ example: 'ahmed@example.com' })
  @IsString()
  @MaxLength(160)
  @IsOptional()
  contactEmail?: string;

  @ApiPropertyOptional({ example: '+971501234567' })
  @IsString()
  @MaxLength(30)
  @IsOptional()
  contactPhone?: string;
}

// Deliberately excludes `status` — a status change goes exclusively through PATCH /:id/status
// (UpdateCommunityStatusDto below), gated by the dedicated COMMUNITY_STATUS permission, never through this
// general edit endpoint's EDIT_COMMUNITY permission (Phase 1 of the source/status architecture closes a
// verified gap: CreateCommunityDto.status was previously inherited here unchanged, so EDIT_COMMUNITY alone
// could silently change status too).
export class UpdateCommunityDto extends PartialType(OmitType(CreateCommunityDto, ['status'] as const)) {}

export class CommunityQueryDto extends BasePaginationDto {
  @SortableBy(COMMUNITY_SORT_COLUMNS)
  override sortBy?: string;

  @ApiPropertyOptional({ enum: CommunityStatus })
  @IsEnum(CommunityStatus)
  @IsOptional()
  status?: CommunityStatus;

  @SearchTerm('City filter — every word must appear in the city.')
  city?: string;

  @ApiPropertyOptional({ example: '1' })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  communityId?: number;
}
