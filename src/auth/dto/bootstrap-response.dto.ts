import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { CustomerAccountStatus } from '../../modules/customer/entities/customer.entity';
import { PrincipalType } from '../../common/constants/auth.constants';

class BootstrapRoleDto {
  @ApiProperty()
  id!: number;

  @ApiProperty()
  name!: string;
}

class BootstrapProfileDto {
  @ApiProperty()
  id!: number;

  @ApiProperty({ nullable: true })
  firstName?: string | null;

  @ApiProperty({ nullable: true })
  middleName?: string | null;

  @ApiProperty({ nullable: true })
  lastName?: string | null;

  @ApiProperty()
  email!: string;

  @ApiProperty({ nullable: true })
  employeeCode?: string | null;

  @ApiProperty({ nullable: true })
  designation?: string | null;

  @ApiProperty({ type: BootstrapRoleDto, description: "The user's PRIMARY role (first by assignment order)" })
  role!: BootstrapRoleDto;

  @ApiPropertyOptional({
    type: [BootstrapRoleDto],
    description: "ALL of the user's current roles, in assignment order — `role` above is the first of these",
  })
  roles?: BootstrapRoleDto[];

  @ApiProperty({ nullable: true })
  themeMode!: string | null;

  @ApiProperty({ nullable: true })
  navTheme!: string | null;

  @ApiProperty({ nullable: true })
  preferredLanguageCode!: string | null;

  @ApiProperty({ type: 'object', additionalProperties: true })
  permissions!: unknown;
}

/**
 * Customer session's own context.profile shape — deliberately NOT BootstrapProfileDto: no
 * role/permissions (a Customer has no Role row and no RBAC), and no staff-only fields
 * (employeeCode/designation/themeMode/navTheme — none of which exist on Customer). Reuses
 * CustomerService.findOne's existing self-profile fields; no new query logic.
 */
class BootstrapCustomerProfileDto {
  @ApiProperty()
  id!: number;

  @ApiPropertyOptional({ nullable: true })
  businessCode?: string | null;

  @ApiProperty()
  fullName!: string;

  @ApiProperty()
  email!: string;

  @ApiPropertyOptional({ nullable: true })
  mobile?: string | null;

  @ApiProperty({ enum: CustomerAccountStatus })
  accountStatus!: CustomerAccountStatus;
}

class BootstrapLanguageDto {
  @ApiProperty()
  code!: string;

  @ApiProperty()
  label!: string;

  @ApiProperty({ nullable: true })
  direction!: string | null;

  @ApiProperty({ nullable: true })
  localeCode!: string | null;
}

class BootstrapSessionConfigDto {
  @ApiProperty({ description: 'Minutes of inactivity before the client should force-logout the user' })
  idleTimeoutMinutes!: number;
}

/**
 * Everything the frontend needs to render the authenticated app shell, in one response —
 * session/idle-timeout config and the active language list are shared by BOTH session kinds;
 * `type` tells the frontend which ONE of `profile` (staff, incl. RBAC permission tree) /
 * `customerProfile` (customer, no role/permissions — a Customer has no Role row) is populated.
 * Composes the existing UserService/CustomerService/AttributeService/LovService methods; no new
 * data sources, no duplicated logic.
 */
export class BootstrapResponseDto {
  @ApiProperty({ enum: ['staff', 'customer'] })
  type!: PrincipalType;

  @ApiPropertyOptional({ type: BootstrapProfileDto, description: 'Populated only when type is "staff"' })
  profile?: BootstrapProfileDto;

  @ApiPropertyOptional({ type: BootstrapCustomerProfileDto, description: 'Populated only when type is "customer"' })
  customerProfile?: BootstrapCustomerProfileDto;

  @ApiPropertyOptional({
    description:
      'Populated only when type is "staff". True when the user holds a PLATFORM role (a platform administrator — SUPER_ADMIN, SYSTEM_ADMIN, another platform role): the client draws the System ' +
      'Administration navigation for them and the Business Administration navigation for everybody else — both for the SUPER_ADMIN (the one cross-scope identity; see the profile\'s role names). ' +
      'UX guidance only — the API enforces the platform / business scope on every route.',
  })
  platformScope?: boolean;

  @ApiPropertyOptional({
    description:
      'Populated only when type is "staff". True when the user may work in the BUSINESS (Business Administration): every user that is not a platform administrator, and the SUPER_ADMIN (cross-scope). ' +
      'False for a SYSTEM_ADMIN or any other platform-only role. With platformScope this tells the client which sidebar sections to draw: System Administration (platformScope), Business ' +
      'Administration (businessScope), both for the SUPER_ADMIN. UX guidance only — the API enforces the scope on every route.',
  })
  businessScope?: boolean;

  @ApiPropertyOptional({
    enum: ['restricted', 'full'],
    description:
      'Populated only when type is "customer". "restricted" means the registration/deposit ' +
      'sub-process is not yet resolved (see RegistrationDepositStatus\'s own isDepositResolved rule) ' +
      '— the frontend should show only the registration-completion flow, never the normal Customer ' +
      'Portal nav. UX guidance only: CustomerAccessGuard enforces the real boundary server-side on ' +
      'every request regardless of what the frontend does with this field.',
  })
  portalAccess?: 'restricted' | 'full';

  @ApiProperty({ type: BootstrapSessionConfigDto })
  sessionConfig!: BootstrapSessionConfigDto;

  @ApiProperty({ type: [BootstrapLanguageDto] })
  languages!: BootstrapLanguageDto[];
}
