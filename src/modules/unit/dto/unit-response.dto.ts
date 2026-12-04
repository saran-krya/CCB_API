import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { UnitCustomerSummaryDto } from '../../customer/dto/customer-response.dto';
import { OccupancyStatus, UnitStatus, UnitType } from '../entities/unit.entity';

export class UnitListDto {
  @ApiProperty() id!: number;
  @ApiProperty() unitNumber!: string;
  @ApiPropertyOptional({ description: "The code the unit's source gives it (units.unit_code)." }) unitCode!: string | null;
  @ApiProperty() floorNumber!: number;
  @ApiProperty({ enum: UnitType }) unitType!: UnitType;
  @ApiPropertyOptional({ description: 'sq ft' }) unitSize!: number | null;
  @ApiProperty({ enum: OccupancyStatus }) occupancyStatus!: OccupancyStatus;
  @ApiProperty({ enum: UnitStatus }) status!: UnitStatus;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
  @ApiProperty() propertyId!: number;
  @ApiProperty() propertyName!: string;
  @ApiProperty() communityId!: number;
  @ApiProperty() communityName!: string;
}

/** The Units list's statistics: every unit, and how many are occupied, vacant and of unknown occupancy ("Unknown / Not Registered"). */
export class UnitStatsDto {
  @ApiProperty() totalUnits!: number;
  @ApiProperty() occupiedUnits!: number;
  @ApiProperty() vacantUnits!: number;
  @ApiProperty({ description: 'Units whose occupancy nobody has confirmed (a move-in or move-out has never been recorded).' }) unknownUnits!: number;
}

export class UnitDetailDto {
  @ApiProperty() id!: number;
  @ApiProperty() unitNumber!: string;
  @ApiPropertyOptional({ description: "The code the unit's source gives it (units.unit_code)." }) unitCode!: string | null;
  @ApiProperty() floorNumber!: number;
  @ApiProperty({ enum: UnitType }) unitType!: UnitType;
  @ApiPropertyOptional({ description: 'sq ft' }) unitSize!: number | null;
  @ApiProperty({ enum: OccupancyStatus }) occupancyStatus!: OccupancyStatus;
  @ApiProperty({ enum: UnitStatus }) status!: UnitStatus;
  @ApiProperty({ description: 'ISO-8601 date string' }) createdDate!: string;
  @ApiPropertyOptional() monthlyRent!: number | null;
  @ApiPropertyOptional() bedrooms!: number | null;
  @ApiPropertyOptional() bathrooms!: number | null;
  @ApiProperty() parkingSpaces!: number;
  @ApiProperty() balcony!: boolean;
  @ApiPropertyOptional({ description: 'ISO-8601 date string' }) handoverDate!: string | null;
  @ApiPropertyOptional() ownerId!: string | null;
  @ApiPropertyOptional() tenantId!: string | null;
  @ApiPropertyOptional() masterMeterId!: number | null;
  @ApiPropertyOptional() masterMeterCode!: string | null;
  @ApiPropertyOptional() subMeterId!: number | null;
  @ApiPropertyOptional() subMeterCode!: string | null;
  @ApiPropertyOptional({ type: [String] }) amenities!: string[] | null;
  @ApiPropertyOptional() description!: string | null;
  @ApiProperty() propertyId!: number;
  @ApiProperty() propertyName!: string;
  @ApiProperty() propertyCode!: string;
  @ApiProperty() communityId!: number;
  @ApiProperty() communityName!: string;
  // Owner/Tenant summary, composed server-side (CustomerService.findByUnitId) — see that method's
  // own doc comment for why this replaces a separate GET /customers call from the frontend.
  @ApiProperty({ type: () => [UnitCustomerSummaryDto] }) customers!: UnitCustomerSummaryDto[];
}
