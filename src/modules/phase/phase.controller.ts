import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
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
import { MAX_IMPORT_FILE_SIZE_BYTES } from '../../common/constants/file.constants';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { PhaseService } from './phase.service';
import {
  CreatePhaseDto,
  PhaseQueryDto,
  UpdatePhaseDto,
  UpdatePhaseStatusDto,
} from './dto/create-phase.dto';
import { PhaseDetailDto, PhaseListDto } from './dto/phase-response.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Phases')
@Controller({ path: 'phases', version: '1' })
export class PhaseController {
  constructor(private readonly phases: PhaseService) {}

  @Post()
  @Permission(ACTION_CODES.CREATE_PHASE)
  @ApiOperation({ summary: 'Create a phase' })
  create(
    @Body() dto: CreatePhaseDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.phases.create(dto, user?.sub);
  }

  @Post('import')
  @Permission(ACTION_CODES.IMPORT_PHASE, ACTION_CODES.CREATE_PHASE)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_FILE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Bulk import phases from an uploaded Excel (.xlsx) file' })
  importPhases(@UploadedFile() file: Express.Multer.File, @CurrentUser() user?: AuthenticatedUser) {
    if (!file) throw new BadRequestException(ERROR_MESSAGES.NO_FILE_UPLOADED);
    return this.phases.importPhases(file.buffer, file.originalname, file.mimetype, user?.sub);
  }

  // Also CREATE_PROPERTY/EDIT_PROPERTY: same reasoning as DevelopmentController's GET — the
  // Property form's optional phase picker reads this list as reference data.
  @Get()
  @Permission(ACTION_CODES.VIEW_PHASE, ACTION_CODES.CREATE_PROPERTY, ACTION_CODES.EDIT_PROPERTY)
  @ApiOperation({ summary: 'List all phases with pagination and filters' })
  @ApiOkResponse({ type: PhaseListDto, isArray: true, description: 'Paginated list of phases' })
  findAll(@Query() query: PhaseQueryDto) {
    return this.phases.findAll(query);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_PHASE)
  @ApiOperation({ summary: 'Get phase detail with its properties' })
  @ApiOkResponse({ type: PhaseDetailDto })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.phases.findOne(id);
  }

  @Patch(':id')
  @Permission(ACTION_CODES.EDIT_PHASE)
  @ApiOperation({ summary: 'Update phase' })
  @ApiParam({ name: 'id', type: Number })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdatePhaseDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.phases.update(id, dto, user?.sub);
  }

  @Patch(':id/status')
  @Permission(ACTION_CODES.PHASE_STATUS)
  @ApiOperation({ summary: 'Update phase status' })
  @ApiParam({ name: 'id', type: Number })
  updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdatePhaseStatusDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.phases.updateStatus(id, dto, user?.sub);
  }

  @Delete(':id')
  @Permission(ACTION_CODES.DELETE_PHASE)
  @ApiOperation({ summary: 'Soft-delete a phase (blocked while properties are assigned to it)' })
  @ApiParam({ name: 'id', type: Number })
  remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.phases.remove(id, user?.sub);
  }
}
