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
import { DevelopmentService } from './development.service';
import {
  CreateDevelopmentDto,
  DevelopmentQueryDto,
  UpdateDevelopmentDto,
  UpdateDevelopmentStatusDto,
} from './dto/create-development.dto';
import { DevelopmentDetailDto, DevelopmentListDto } from './dto/development-response.dto';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Developments')
@Controller({ path: 'developments', version: '1' })
export class DevelopmentController {
  constructor(private readonly developments: DevelopmentService) {}

  @Post()
  @Permission(ACTION_CODES.CREATE_DEVELOPMENT)
  @ApiOperation({ summary: 'Create a development' })
  create(
    @Body() dto: CreateDevelopmentDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.developments.create(dto, user?.sub);
  }

  @Post('import')
  @Permission(ACTION_CODES.IMPORT_DEVELOPMENT, ACTION_CODES.CREATE_DEVELOPMENT)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_FILE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Bulk import developments from an uploaded Excel (.xlsx) file' })
  importDevelopments(@UploadedFile() file: Express.Multer.File, @CurrentUser() user?: AuthenticatedUser) {
    if (!file) throw new BadRequestException(ERROR_MESSAGES.NO_FILE_UPLOADED);
    return this.developments.importDevelopments(file.buffer, file.originalname, file.mimetype, user?.sub);
  }

  // Also CREATE_PROPERTY/EDIT_PROPERTY: the Property create/edit form's optional phase picker
  // reads this list (and Phase's own list) as reference data to let the user pick a
  // development/phase, not to manage Development as a module — same OR-list pattern Community's
  // own GET already uses for its cross-module read-only cases.
  @Get()
  @Permission(ACTION_CODES.VIEW_DEVELOPMENT, ACTION_CODES.CREATE_PROPERTY, ACTION_CODES.EDIT_PROPERTY)
  @ApiOperation({ summary: 'List all developments with pagination and filters' })
  @ApiOkResponse({ type: DevelopmentListDto, isArray: true, description: 'Paginated list of developments' })
  findAll(@Query() query: DevelopmentQueryDto) {
    return this.developments.findAll(query);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_DEVELOPMENT)
  @ApiOperation({ summary: 'Get development detail with its phases' })
  @ApiOkResponse({ type: DevelopmentDetailDto })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.developments.findOne(id);
  }

  @Patch(':id')
  @Permission(ACTION_CODES.EDIT_DEVELOPMENT)
  @ApiOperation({ summary: 'Update development' })
  @ApiParam({ name: 'id', type: Number })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDevelopmentDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.developments.update(id, dto, user?.sub);
  }

  @Patch(':id/status')
  @Permission(ACTION_CODES.DEVELOPMENT_STATUS)
  @ApiOperation({ summary: 'Update development status' })
  @ApiParam({ name: 'id', type: Number })
  updateStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateDevelopmentStatusDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.developments.updateStatus(id, dto, user?.sub);
  }

  @Delete(':id')
  @Permission(ACTION_CODES.DELETE_DEVELOPMENT)
  @ApiOperation({ summary: 'Soft-delete a development (blocked while it still has phases)' })
  @ApiParam({ name: 'id', type: Number })
  remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.developments.remove(id, user?.sub);
  }
}
