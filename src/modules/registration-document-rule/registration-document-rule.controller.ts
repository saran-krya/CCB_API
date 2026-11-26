import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Permission } from '../../common/decorators/permission.decorator';
import {
  ApplicableDocumentRuleQueryDto,
  CreateRegistrationDocumentRuleDto,
  RegistrationDocumentRuleQueryDto,
  UpdateRegistrationDocumentRuleDto,
} from './dto/registration-document-rule.dto';
import { RegistrationDocumentRuleService } from './registration-document-rule.service';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';

@ApiBearerAuth()
@ApiTags('Registration Document Rules')
@RouteScope(ROUTE_SCOPE.BUSINESS)
@Controller({ path: 'registration-document-rules', version: '1' })
export class RegistrationDocumentRuleController {
  constructor(private readonly rules: RegistrationDocumentRuleService) {}

  @Post()
  @Permission(ACTION_CODES.EDIT_REGISTRATION_DOCUMENT_RULES)
  @ApiOperation({ summary: 'Create a registration document rule' })
  create(
    @Body() dto: CreateRegistrationDocumentRuleDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.rules.create(dto, user?.sub);
  }

  @Get()
  @Permission(ACTION_CODES.VIEW_REGISTRATION_DOCUMENT_RULES)
  @ApiOperation({ summary: 'List registration document rules' })
  findAll(@Query() query: RegistrationDocumentRuleQueryDto) {
    return this.rules.findAll(query);
  }

  @Get('applicable')
  @Permission(ACTION_CODES.VIEW_REGISTRATION_DOCUMENT_RULES, ACTION_CODES.VIEW_REGISTRATION_REQUESTS, ACTION_CODES.CREATE_REGISTRATION_REQUEST)
  @ApiOperation({ summary: 'Resolve the applicable document rules for a resident/account/contact-type profile' })
  getApplicable(@Query() query: ApplicableDocumentRuleQueryDto) {
    return this.rules.getApplicableRules(query);
  }

  @Get(':id')
  @Permission(ACTION_CODES.VIEW_REGISTRATION_DOCUMENT_RULES)
  @ApiOperation({ summary: 'Get a registration document rule' })
  @ApiParam({ name: 'id', type: Number })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.rules.findOne(id);
  }

  @Patch(':id')
  @Permission(ACTION_CODES.EDIT_REGISTRATION_DOCUMENT_RULES)
  @ApiOperation({ summary: 'Update a registration document rule' })
  @ApiParam({ name: 'id', type: Number })
  update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateRegistrationDocumentRuleDto,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.rules.update(id, dto, user?.sub);
  }

  @Delete(':id')
  @Permission(ACTION_CODES.EDIT_REGISTRATION_DOCUMENT_RULES)
  @ApiOperation({ summary: 'Soft-delete a registration document rule' })
  @ApiParam({ name: 'id', type: Number })
  remove(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() user?: AuthenticatedUser,
  ) {
    return this.rules.remove(id, user?.sub);
  }
}
