import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { API_STYLE_KEYS, ApiStyle } from '../provider-profile/api-styles';

/** POST /integration-sources/discover-api — stateless, like the connection test: asks the provider described in the request for its OpenAPI / Swagger document and reports what the document states. */
export class DiscoverApiDto {
  @ApiProperty({ example: 'https://api.provider.com', description: 'The address of the API (http or https), without a query string.' })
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

  @ApiPropertyOptional({ enum: [...API_STYLE_KEYS], description: 'How the system answers: decides the header the key travels in. Omit: the CCB contract.' })
  @IsIn([...API_STYLE_KEYS])
  @IsOptional()
  apiStyle?: ApiStyle;

  @ApiPropertyOptional({ example: '/openapi.json', description: 'Where the OpenAPI / Swagger document is, below the Base URL. Omit: the usual addresses are tried (the Base URL itself, /openapi.json, /swagger.json, /v3/api-docs).' })
  @IsString()
  @IsOptional()
  @MaxLength(300)
  documentPath?: string;
}
