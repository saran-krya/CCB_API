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
  CreateUnitDto,
  UnitQueryDto,
} from './dto/create-unit.dto';
import { UnitDetailDto, UnitListDto, UnitStatsDto } from './dto/unit-response.dto';
import { UnitService } from './unit.service';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Units')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'units', version: '1' })
export class UnitController {
  constructor(private readonly units: UnitService) {}

  @Post()
  @Permission(ACTION_CODES.CREATE_UNIT)
  @SourceOnlyMasterData('Units')
  @ApiOperation({ summary: 'Create a unit' })
  create(
    @Body() dto: CreateUnitDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.units.create(dto, user?.sub);
  }

  @Post('import')
  @Permission(ACTION_CODES.IMPORT_UNIT, ACTION_CODES.CREATE_UNIT)
  @SourceOnlyMasterData('Units')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_FILE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Bulk import units from an uploaded Excel (.xlsx) file' })
  importUnits(@UploadedFile() file: Express.Multer.File, @CurrentUser() user?: AuthenticatedUser) {
    if (!file) throw new BadRequestException(ERROR_MESSAGES.NO_FILE_UPLOADED);
    return this.units.importUnits(file.buffer, file.originalname, file.mimetype, user?.sub);
  }

  // The Units list's statistics cards. VIEW_UNIT alone: they describe the Units module, so they are not opened to the cross-module reference-data codes the list below accepts.
  // Declared before `:id`, so "stats" is never read as an id.
  @Get('stats')
  @Permission(ACTION_CODES.VIEW_UNIT)
  @ApiOperation({ summary: 'Unit statistics: the total, and how many are occupied and vacant' })
  @ApiOkResponse({ type: UnitStatsDto })
  getStats() {
    return this.units.getStats();
  }

  // Also CREATE_REGISTRATION_REQUEST/EDIT_REGISTRATION_REQUEST and TARIFF_CREATE/TARIFF_EDIT: same
  // reasoning as the GET :id route below — Registration creation's unit-selection step and Tariff
  // creation's applicability picker read this list as reference data, not to manage Unit as a
  // module. Does NOT grant create/edit/delete.
  @Get()
  @Permission(ACTION_CODES.VIEW_UNIT, ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST, ACTION_CODES.TARIFF_CREATE, ACTION_CODES.TARIFF_EDIT)
  @ApiOperation({ summary: 'List all units with pagination and filters' })
  @ApiOkResponse({ type: UnitListDto, isArray: true, description: 'Paginated list of units' })
  findAll(@Query() query: UnitQueryDto) {
    return this.units.findAll(query);
  }

  // Also VIEW_COMMUNITY: same reasoning as PropertyController's GET :id — the Communities
  // feature's own unit drill-through page (communities/[id]/properties/[propertyId]/units/[unitId])
  // needs this same read-only detail, and PropertyDetailDto already summarizes each unit inline for
  // a Community viewer. Does NOT grant create/import (still CREATE_UNIT/IMPORT_UNIT, closed routes
  // for synced master data).
  // Also CREATE_REGISTRATION_REQUEST/EDIT_REGISTRATION_REQUEST: Registration creation's
  // useUnitsByIdsQuery re-fetches each selected unit's own detail by id (useRegistrationCreation.ts)
  // as reference data, not to manage Unit as a module. Tariff's applicability picker only calls the
  // LIST endpoint above, never this by-id route, so TARIFF_CREATE/TARIFF_EDIT are deliberately not
  // added here.
  @Get(':id')
  @Permission(ACTION_CODES.VIEW_UNIT, ACTION_CODES.VIEW_COMMUNITY, ACTION_CODES.CREATE_REGISTRATION_REQUEST, ACTION_CODES.EDIT_REGISTRATION_REQUEST)
  @ApiOperation({ summary: 'Get unit detail' })
  @ApiOkResponse({ type: UnitDetailDto })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.units.findOne(id);
  }
}
