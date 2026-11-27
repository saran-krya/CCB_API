import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import { SourceOnlyMasterData } from '../../common/decorators/source-only-master-data.decorator';
import { MAX_IMPORT_FILE_SIZE_BYTES } from '../../common/constants/file.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import {
  CreatePropertyDto,
  PropertyQueryDto,
} from './dto/create-property.dto';
import { PropertyDetailDto, PropertyListDto, PropertyStatsDto } from './dto/property-response.dto';
import { PropertyService } from './property.service';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Properties')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'properties', version: '1' })
export class PropertyController {
  constructor(private readonly properties: PropertyService) {}

  @Post()
  @Permission(ACTION_CODES.CREATE_PROPERTY)
  @SourceOnlyMasterData('Properties')
  @ApiOperation({ summary: 'Create a property' })
  create(
    @Body() dto: CreatePropertyDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.properties.create(dto, user?.sub);
  }

  @Post('import')
  @Permission(ACTION_CODES.IMPORT_PROPERTY, ACTION_CODES.CREATE_PROPERTY)
  @SourceOnlyMasterData('Properties')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_FILE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Bulk import properties from an uploaded Excel (.xlsx) file' })
  importProperties(@UploadedFile() file: Express.Multer.File, @CurrentUser() user?: AuthenticatedUser) {
    if (!file) throw new BadRequestException(ERROR_MESSAGES.NO_FILE_UPLOADED);
    return this.properties.importProperties(file.buffer, file.originalname, file.mimetype, user?.sub);
  }

  // The Properties list's statistics cards. VIEW_PROPERTY alone: they describe the Properties module, so they are not opened to the cross-module reference-data codes the list below accepts.
  // Declared before `:id`, so "stats" is never read as an id.
  @Get('stats')
  @Permission(ACTION_CODES.VIEW_PROPERTY)
  @ApiOperation({ summary: 'Property statistics: the total and the count of each type' })
  @ApiOkResponse({ type: PropertyStatsDto })
  getStats() {
    return this.properties.getStats();
  }

  // Also CREATE_REGISTRATION_REQUEST/EDIT_REGISTRATION_REQUEST and TARIFF_CREATE/TARIFF_EDIT: same
  // reasoning as the GET :id route below — Registration creation's unit-selection step and Tariff
  // creation's applicability picker read this list as reference data, not to manage Property as a
  // module. Does NOT grant create/edit/delete.
  @Get()
  @Permission(ACTION_CODES.VIEW_PROPERTY, ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST, ACTION_CODES.TARIFF_CREATE, ACTION_CODES.TARIFF_EDIT)
  @ApiOperation({ summary: 'List all properties with pagination and filters' })
  @ApiOkResponse({ type: PropertyListDto, isArray: true, description: 'Paginated list of properties' })
  findAll(@Query() query: PropertyQueryDto) {
    return this.properties.findAll(query);
  }

  // Also VIEW_COMMUNITY: the Communities feature's own property drill-through page
  // (communities/[id]/properties/[propertyId]) needs this same read-only detail — the Community
  // module already summarizes each property inline on its own GET :id response
  // (CommunityDetailDto.properties), so a Community viewer clicking through to see the full detail
  // is reading data their own feature already anticipates, not managing Property as a module. This
  // does NOT grant create/import (still CREATE_PROPERTY/IMPORT_PROPERTY, closed routes for synced master data) —
  // mirrors the same OR-list pattern already used by registration-request/tariff endpoints for
  // exactly this "read-only cross-module support" case.
  // Also CREATE_REGISTRATION_REQUEST/EDIT_REGISTRATION_REQUEST: Registration creation's
  // usePropertiesByIdsQuery re-fetches each selected unit's property detail by id
  // (RegistrationWizard.tsx) as reference data, not to manage Property as a module. Tariff's
  // applicability picker only calls the LIST endpoint above, never this by-id route, so
  // TARIFF_CREATE/TARIFF_EDIT are deliberately not added here.
  @Get(':id')
  @Permission(ACTION_CODES.VIEW_PROPERTY, ACTION_CODES.VIEW_COMMUNITY, ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST)
  @ApiOperation({ summary: 'Get property detail with stats and units' })
  @ApiOkResponse({ type: PropertyDetailDto })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.properties.findOne(id);
  }
}
