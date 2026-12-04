import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { ACCEPTED_API_STYLE_IDS } from '../provider-profile/api-styles';

/** POST /integration-sources/discover-entities — stateless, like the connection test: asks the API described in the request which data it offers (ONE GET to the Base URL) and reports what it answered. */
export class DiscoverEntitiesDto {
  @ApiProperty({ example: 'https://api.provider.com/v1/master-data', description: 'The address of the API (http or https), without a query string — the one every data type is requested from.' })
  @IsString()
  @MaxLength(500)
  baseUrl!: string;

  @ApiPropertyOptional({ enum: ['none', 'api_key', 'bearer', 'basic'], default: 'none' })
  @IsIn(['none', 'api_key', 'bearer', 'basic'])
  @IsOptional()
  authType?: 'none' | 'api_key' | 'bearer' | 'basic';

  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) apiKey?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(100) apiKeyHeader?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(2000) bearerToken?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(200) basicUsername?: string;
  @ApiPropertyOptional() @IsString() @IsOptional() @MaxLength(500) basicPassword?: string;

  @ApiPropertyOptional({ description: 'How the system answers: decides whether it lists its data at the Base URL and the header the key travels in. Omit: the CCB contract (Generic REST API).' })
  @IsIn([...ACCEPTED_API_STYLE_IDS])
  @IsOptional()
  apiStyle?: string;

  /** A saved source being edited: a secret this request leaves blank is the stored one (only while the authentication method is the stored method). */
  @ApiPropertyOptional({ description: 'A saved source whose stored secrets fill the ones this request leaves blank (same authentication method only).' })
  @IsInt()
  @Min(1)
  @IsOptional()
  sourceId?: number;
}
