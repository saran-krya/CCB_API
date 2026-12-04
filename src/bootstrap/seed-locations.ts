import { CommunityStatus } from '../modules/community/entities/community.entity'
import { PropertyStatus, PropertyType } from '../modules/property/entities/property.entity'
import { OccupancyStatus, UnitStatus, UnitType } from '../modules/unit/entities/unit.entity'

// Community / Property / Unit master data loaded once, on a fresh database, by BootstrapService.seedLocations.
//
// Sourced verbatim from seed-community-property-unit.sql (itself taken from the CCB_Template dataset) — nothing here is
// invented or randomised. seed-units-random.sql is deliberately NOT part of the first-time initialization: random
// units are not reference data.
//
// Differences from that SQL file, on purpose:
//  - the units' `master_meter_id` / `sub_meter_id` values are dropped: the units table has no such columns (meters
//    live in master_meters / sub_meters and link to a unit from there), so the SQL no longer ran against the schema;
//  - properties and units reference their parent by business key (community `code`, property `code`) — resolved to
//    ids at seed time, exactly as the SQL's sub-selects did;
//  - the seed `code` fields below are stored as the community's `communityCode` and the property's `propertyCode`; a unit
//    carries no code (its `unitCode` stays empty until a provider or an administrator sets it). There is no generic
//    business code on these entities any more.
// The template defines units only for the first five Azizi Rivera towers (AZR-T01 … AZR-T05); the other 62 properties
// intentionally have none.

export interface SeedCommunity {
  code: string
  name: string
  status: CommunityStatus
  description: string
  location: string
  address: string
  city: string
  state: string
  zipCode: string
  country: string
  contactPerson: string
  contactEmail: string
  contactPhone: string
}

export interface SeedProperty {
  communityCode: string
  code: string
  name: string
  propertyType: PropertyType
  numberOfFloors: number
  status: PropertyStatus
}

export interface SeedUnit {
  propertyCode: string
  unitNumber: string
  floorNumber: number
  unitType: UnitType
  unitSize: number
  occupancyStatus: OccupancyStatus
  status: UnitStatus
  bedrooms: number | null
  bathrooms: number | null
  balcony: boolean
  parkingSpaces: number
  monthlyRent: number
  handoverDate: string
  ownerId: string | null
  tenantId: string | null
  amenities: string[]
  description: string
}

export const SEED_COMMUNITIES: SeedCommunity[] = [
  {
    code: 'AZR',
    name: 'Azizi Rivera',
    status: CommunityStatus.ACTIVE,
    description: 'A premium residential community with modern amenities and sustainable energy solutions.',
    location: 'Downtown Dubai',
    address: 'Sheikh Zayed Road, Dubai Marina',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Fatima Al Mansouri',
    contactEmail: 'fatima.almansouri@azizirivera.ae',
    contactPhone: '+971 4 362 7000',
  },
  {
    code: 'AZP',
    name: 'Azizi Pearl',
    status: CommunityStatus.ACTIVE,
    description: 'Eco-friendly community focused on green living and renewable energy.',
    location: 'Dubai Marina',
    address: 'Marina Mall District, Dubai Marina',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Mohamed Al Naqbi',
    contactEmail: 'mohamed.alnaqbi@azizipearl.ae',
    contactPhone: '+971 4 350 6000',
  },
  {
    code: 'AZS',
    name: 'Azizi Star',
    status: CommunityStatus.ACTIVE,
    description: 'Luxury waterfront high-rise community with panoramic harbor views.',
    location: 'Downtown Dubai',
    address: 'Old Town District, Downtown Dubai',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Aisha Al Mansoori',
    contactEmail: 'aisha.almansouri@azizistar.ae',
    contactPhone: '+971 4 309 2000',
  },
  {
    code: 'AZG',
    name: 'Azizi Grand',
    status: CommunityStatus.ACTIVE,
    description: 'Premium mixed-use community with scenic views and modern facilities.',
    location: 'Business Bay',
    address: 'Business Bay Avenue, Dubai',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Hassan Al Harthi',
    contactEmail: 'hassan.alharthi@azizigrand.ae',
    contactPhone: '+971 4 361 7000',
  },
  {
    code: 'AZH',
    name: 'Azizi Heights',
    status: CommunityStatus.ACTIVE,
    description: 'Peaceful elevated community with parks and recreational facilities.',
    location: 'JBR District',
    address: 'Jumeirah Beach Residence, Dubai',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Layla Al Mazrouei',
    contactEmail: 'layla.almazrouei@aziziheights.ae',
    contactPhone: '+971 4 394 1111',
  },
  {
    code: 'AZJ',
    name: 'Azizi Jewel',
    status: CommunityStatus.ACTIVE,
    description: 'Urban luxury living at its finest with premium amenities and city access.',
    location: 'Deira',
    address: 'Al Khaleej Street, Deira',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Noor Al Falahi',
    contactEmail: 'noor.alfalahi@azizijewel.ae',
    contactPhone: '+971 4 222 8888',
  },
  {
    code: 'AZC',
    name: 'Azizi Crest',
    status: CommunityStatus.ACTIVE,
    description: 'Upscale residential community with landscaped gardens and family-friendly environment.',
    location: 'Arabian Ranches',
    address: 'Arabian Ranches South, Dubai',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Rania Al Shehhi',
    contactEmail: 'rania.alshehhi@azizicrest.ae',
    contactPhone: '+971 4 365 9000',
  },
  {
    code: 'AZV',
    name: 'Azizi Vista',
    status: CommunityStatus.ACTIVE,
    description: 'Contemporary high-rise community with stunning skyline views and modern infrastructure.',
    location: 'DIFC District',
    address: 'Sheikh Zayed Road Extension, Dubai',
    city: 'Dubai',
    state: 'Dubai',
    zipCode: '0000',
    country: 'UAE',
    contactPerson: 'Sara Al Ketbi',
    contactEmail: 'sara.alketbi@azizivista.ae',
    contactPhone: '+971 4 331 1000',
  },
]

export const SEED_PROPERTIES: SeedProperty[] = [
  { communityCode: 'AZR', code: 'AZR-T01', name: 'Rivera Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T02', name: 'Rivera Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T03', name: 'Rivera Tower C', propertyType: PropertyType.MIXED, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T04', name: 'Rivera Tower D', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T05', name: 'Rivera Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 20, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T06', name: 'Rivera Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T07', name: 'Rivera Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T08', name: 'Rivera Tower H', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 18, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T09', name: 'Rivera Tower I', propertyType: PropertyType.MIXED, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T10', name: 'Rivera Tower J', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T11', name: 'Rivera Tower K', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 20, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZR', code: 'AZR-T12', name: 'Rivera Tower L', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 20, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T01', name: 'Pearl Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T02', name: 'Pearl Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T03', name: 'Pearl Tower C', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T04', name: 'Pearl Tower D', propertyType: PropertyType.MIXED, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T05', name: 'Pearl Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T06', name: 'Pearl Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T07', name: 'Pearl Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T08', name: 'Pearl Tower H', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZP', code: 'AZP-T09', name: 'Pearl Tower I', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T01', name: 'Star Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T02', name: 'Star Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T03', name: 'Star Tower C', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T04', name: 'Star Tower D', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T05', name: 'Star Tower E', propertyType: PropertyType.MIXED, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T06', name: 'Star Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T07', name: 'Star Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZS', code: 'AZS-T08', name: 'Star Tower H', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T01', name: 'Grand Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T02', name: 'Grand Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T03', name: 'Grand Tower C', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T04', name: 'Grand Tower D', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T05', name: 'Grand Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T06', name: 'Grand Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T07', name: 'Grand Tower G', propertyType: PropertyType.MIXED, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T08', name: 'Grand Tower H', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZG', code: 'AZG-T09', name: 'Grand Tower I', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T01', name: 'Heights Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T02', name: 'Heights Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T03', name: 'Heights Tower C', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T04', name: 'Heights Tower D', propertyType: PropertyType.MIXED, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T05', name: 'Heights Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T06', name: 'Heights Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T07', name: 'Heights Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZH', code: 'AZH-T08', name: 'Heights Tower H', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T01', name: 'Jewel Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T02', name: 'Jewel Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T03', name: 'Jewel Tower C', propertyType: PropertyType.MIXED, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T04', name: 'Jewel Tower D', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T05', name: 'Jewel Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T06', name: 'Jewel Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZJ', code: 'AZJ-T07', name: 'Jewel Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 24, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T01', name: 'Crest Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T02', name: 'Crest Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T03', name: 'Crest Tower C', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 22, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T04', name: 'Crest Tower D', propertyType: PropertyType.MIXED, numberOfFloors: 20, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T05', name: 'Crest Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 20, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T06', name: 'Crest Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 20, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZC', code: 'AZC-T07', name: 'Crest Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 18, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T01', name: 'Vista Tower A', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T02', name: 'Vista Tower B', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T03', name: 'Vista Tower C', propertyType: PropertyType.MIXED, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T04', name: 'Vista Tower D', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T05', name: 'Vista Tower E', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 28, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T06', name: 'Vista Tower F', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
  { communityCode: 'AZV', code: 'AZV-T07', name: 'Vista Tower G', propertyType: PropertyType.RESIDENTIAL, numberOfFloors: 26, status: PropertyStatus.ACTIVE },
]

export const SEED_UNITS: SeedUnit[] = [
  { propertyCode: 'AZR-T01', unitNumber: 'A01', floorNumber: 1, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: true, parkingSpaces: 1, monthlyRent: 2500, handoverDate: '2021-12-01', ownerId: null, tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A02', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 2600, handoverDate: '2021-12-01', ownerId: 'OWN0002', tenantId: 'TEN0002', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A03', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2700, handoverDate: '2021-12-01', ownerId: 'OWN0003', tenantId: 'TEN0003', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A04', floorNumber: 2, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: false, parkingSpaces: 1, monthlyRent: 2800, handoverDate: '2021-12-01', ownerId: 'OWN0004', tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A05', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2900, handoverDate: '2021-12-01', ownerId: null, tenantId: 'TEN0005', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A06', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 3000, handoverDate: '2021-12-01', ownerId: 'OWN0006', tenantId: 'TEN0006', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A07', floorNumber: 4, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: true, parkingSpaces: 1, monthlyRent: 3100, handoverDate: '2021-12-01', ownerId: 'OWN0007', tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A08', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 3200, handoverDate: '2021-12-01', ownerId: 'OWN0008', tenantId: 'TEN0008', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A09', floorNumber: 5, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3300, handoverDate: '2021-12-01', ownerId: null, tenantId: 'TEN0009', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A10', floorNumber: 5, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: false, parkingSpaces: 1, monthlyRent: 3400, handoverDate: '2021-12-01', ownerId: 'OWN0010', tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A11', floorNumber: 6, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3500, handoverDate: '2021-12-01', ownerId: 'OWN0011', tenantId: 'TEN0011', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A12', floorNumber: 6, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 3600, handoverDate: '2021-12-01', ownerId: 'OWN0012', tenantId: 'TEN0012', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A13', floorNumber: 7, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: true, parkingSpaces: 1, monthlyRent: 3700, handoverDate: '2021-12-01', ownerId: null, tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A14', floorNumber: 7, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 3800, handoverDate: '2021-12-01', ownerId: 'OWN0014', tenantId: 'TEN0014', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A15', floorNumber: 8, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3900, handoverDate: '2021-12-01', ownerId: 'OWN0015', tenantId: 'TEN0015', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A16', floorNumber: 8, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: false, parkingSpaces: 1, monthlyRent: 4000, handoverDate: '2021-12-01', ownerId: 'OWN0016', tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A17', floorNumber: 9, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4100, handoverDate: '2021-12-01', ownerId: null, tenantId: 'TEN0017', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A18', floorNumber: 9, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 4200, handoverDate: '2021-12-01', ownerId: 'OWN0018', tenantId: 'TEN0018', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A19', floorNumber: 10, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: true, parkingSpaces: 1, monthlyRent: 4300, handoverDate: '2021-12-01', ownerId: 'OWN0019', tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A20', floorNumber: 10, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 4400, handoverDate: '2021-12-01', ownerId: 'OWN0020', tenantId: 'TEN0020', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A21', floorNumber: 11, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4500, handoverDate: '2021-12-01', ownerId: null, tenantId: 'TEN0021', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A22', floorNumber: 11, unitType: UnitType.STUDIO, unitSize: 450, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 0, bathrooms: 1, balcony: false, parkingSpaces: 1, monthlyRent: 4600, handoverDate: '2021-12-01', ownerId: 'OWN0022', tenantId: null, amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern studio apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A23', floorNumber: 12, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4700, handoverDate: '2021-12-01', ownerId: 'OWN0023', tenantId: 'TEN0023', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T01', unitNumber: 'A24', floorNumber: 12, unitType: UnitType.APARTMENT, unitSize: 850, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: false, parkingSpaces: 1, monthlyRent: 4800, handoverDate: '2021-12-01', ownerId: 'OWN0024', tenantId: 'TEN0024', amenities: ['AC', 'Furnished', 'Modular Kitchen'], description: 'Modern 2-bedroom apartment with city views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B01', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2800, handoverDate: '2022-01-15', ownerId: 'OWN0100', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B02', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2850, handoverDate: '2022-01-15', ownerId: 'OWN0101', tenantId: 'TEN0101', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B03', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2900, handoverDate: '2022-01-15', ownerId: 'OWN0102', tenantId: 'TEN0102', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B04', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2950, handoverDate: '2022-01-15', ownerId: 'OWN0103', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B05', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3000, handoverDate: '2022-01-15', ownerId: 'OWN0104', tenantId: 'TEN0104', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B06', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3050, handoverDate: '2022-01-15', ownerId: 'OWN0105', tenantId: 'TEN0105', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B07', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3100, handoverDate: '2022-01-15', ownerId: 'OWN0106', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B08', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3150, handoverDate: '2022-01-15', ownerId: 'OWN0107', tenantId: 'TEN0107', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B09', floorNumber: 5, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3200, handoverDate: '2022-01-15', ownerId: 'OWN0108', tenantId: 'TEN0108', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B10', floorNumber: 5, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3250, handoverDate: '2022-01-15', ownerId: 'OWN0109', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B11', floorNumber: 6, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3300, handoverDate: '2022-01-15', ownerId: 'OWN0110', tenantId: 'TEN0110', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B12', floorNumber: 6, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3350, handoverDate: '2022-01-15', ownerId: 'OWN0111', tenantId: 'TEN0111', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B13', floorNumber: 7, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3400, handoverDate: '2022-01-15', ownerId: 'OWN0112', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B14', floorNumber: 7, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3450, handoverDate: '2022-01-15', ownerId: 'OWN0113', tenantId: 'TEN0113', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B15', floorNumber: 8, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3500, handoverDate: '2022-01-15', ownerId: 'OWN0114', tenantId: 'TEN0114', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B16', floorNumber: 8, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3550, handoverDate: '2022-01-15', ownerId: 'OWN0115', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B17', floorNumber: 9, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3600, handoverDate: '2022-01-15', ownerId: 'OWN0116', tenantId: 'TEN0116', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B18', floorNumber: 9, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3650, handoverDate: '2022-01-15', ownerId: 'OWN0117', tenantId: 'TEN0117', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B19', floorNumber: 10, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3700, handoverDate: '2022-01-15', ownerId: 'OWN0118', tenantId: null, amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T02', unitNumber: 'B20', floorNumber: 10, unitType: UnitType.APARTMENT, unitSize: 900, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3750, handoverDate: '2022-01-15', ownerId: 'OWN0119', tenantId: 'TEN0119', amenities: ['AC', 'Balcony', 'Parking'], description: 'Spacious 2-bedroom family apartment with garden views' },
  { propertyCode: 'AZR-T03', unitNumber: 'C01', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3000, handoverDate: '2022-12-15', ownerId: 'OWN0200', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C02', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3075, handoverDate: '2022-12-15', ownerId: 'OWN0201', tenantId: 'TEN0201', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C03', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3150, handoverDate: '2022-12-15', ownerId: 'OWN0202', tenantId: 'TEN0202', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C04', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3225, handoverDate: '2022-12-15', ownerId: 'OWN0203', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C05', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3300, handoverDate: '2022-12-15', ownerId: 'OWN0204', tenantId: 'TEN0204', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C06', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3375, handoverDate: '2022-12-15', ownerId: 'OWN0205', tenantId: 'TEN0205', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C07', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3450, handoverDate: '2022-12-15', ownerId: 'OWN0206', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C08', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3525, handoverDate: '2022-12-15', ownerId: 'OWN0207', tenantId: 'TEN0207', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C09', floorNumber: 5, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3600, handoverDate: '2022-12-15', ownerId: 'OWN0208', tenantId: 'TEN0208', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C10', floorNumber: 5, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3675, handoverDate: '2022-12-15', ownerId: 'OWN0209', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C11', floorNumber: 6, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3750, handoverDate: '2022-12-15', ownerId: 'OWN0210', tenantId: 'TEN0210', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C12', floorNumber: 6, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3825, handoverDate: '2022-12-15', ownerId: 'OWN0211', tenantId: 'TEN0211', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C13', floorNumber: 7, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3900, handoverDate: '2022-12-15', ownerId: 'OWN0212', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C14', floorNumber: 7, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3975, handoverDate: '2022-12-15', ownerId: 'OWN0213', tenantId: 'TEN0213', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C15', floorNumber: 8, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4050, handoverDate: '2022-12-15', ownerId: 'OWN0214', tenantId: 'TEN0214', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C16', floorNumber: 8, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4125, handoverDate: '2022-12-15', ownerId: 'OWN0215', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C17', floorNumber: 9, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4200, handoverDate: '2022-12-15', ownerId: 'OWN0216', tenantId: 'TEN0216', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C18', floorNumber: 9, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4275, handoverDate: '2022-12-15', ownerId: 'OWN0217', tenantId: 'TEN0217', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C19', floorNumber: 10, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4350, handoverDate: '2022-12-15', ownerId: 'OWN0218', tenantId: null, amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'C20', floorNumber: 10, unitType: UnitType.APARTMENT, unitSize: 950, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 2, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 4425, handoverDate: '2022-12-15', ownerId: 'OWN0219', tenantId: 'TEN0219', amenities: ['AC', 'Modern Kitchen', 'Parking'], description: 'Premium mixed-use apartment' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP01', floorNumber: 11, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0220', tenantId: 'TEN0220', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP02', floorNumber: 11, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0221', tenantId: null, amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP03', floorNumber: 12, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0222', tenantId: 'TEN0222', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP04', floorNumber: 12, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0223', tenantId: 'TEN0223', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP05', floorNumber: 13, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0224', tenantId: null, amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP06', floorNumber: 13, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0225', tenantId: 'TEN0225', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP07', floorNumber: 14, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0226', tenantId: 'TEN0226', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP08', floorNumber: 14, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0227', tenantId: null, amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP09', floorNumber: 15, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0228', tenantId: 'TEN0228', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP10', floorNumber: 15, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0229', tenantId: 'TEN0229', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP11', floorNumber: 16, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0230', tenantId: null, amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP12', floorNumber: 16, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0231', tenantId: 'TEN0231', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP13', floorNumber: 17, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0232', tenantId: 'TEN0232', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP14', floorNumber: 17, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0233', tenantId: null, amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T03', unitNumber: 'SHP15', floorNumber: 18, unitType: UnitType.SHOP, unitSize: 1200, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: null, bathrooms: null, balcony: false, parkingSpaces: 2, monthlyRent: 5000, handoverDate: '2022-12-15', ownerId: 'OWN0234', tenantId: 'TEN0234', amenities: ['Display Area', 'Storage', 'Parking'], description: 'Retail shop space with visibility' },
  { propertyCode: 'AZR-T04', unitNumber: 'D01', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 2600, handoverDate: '2021-11-01', ownerId: 'OWN0300', tenantId: null, amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D02', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 2700, handoverDate: '2021-11-01', ownerId: 'OWN0301', tenantId: 'TEN0301', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D03', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 2800, handoverDate: '2021-11-01', ownerId: 'OWN0302', tenantId: 'TEN0302', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D04', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 2900, handoverDate: '2021-11-01', ownerId: 'OWN0303', tenantId: 'TEN0303', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D05', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3000, handoverDate: '2021-11-01', ownerId: 'OWN0304', tenantId: null, amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D06', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3100, handoverDate: '2021-11-01', ownerId: 'OWN0305', tenantId: 'TEN0305', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D07', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3200, handoverDate: '2021-11-01', ownerId: 'OWN0306', tenantId: 'TEN0306', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D08', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3300, handoverDate: '2021-11-01', ownerId: 'OWN0307', tenantId: 'TEN0307', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D09', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3400, handoverDate: '2021-11-01', ownerId: 'OWN0308', tenantId: null, amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D10', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3500, handoverDate: '2021-11-01', ownerId: 'OWN0309', tenantId: 'TEN0309', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D11', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3600, handoverDate: '2021-11-01', ownerId: 'OWN0310', tenantId: 'TEN0310', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D12', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3700, handoverDate: '2021-11-01', ownerId: 'OWN0311', tenantId: 'TEN0311', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D13', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3800, handoverDate: '2021-11-01', ownerId: 'OWN0312', tenantId: null, amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D14', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 3900, handoverDate: '2021-11-01', ownerId: 'OWN0313', tenantId: 'TEN0313', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D15', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 4000, handoverDate: '2021-11-01', ownerId: 'OWN0314', tenantId: 'TEN0314', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T04', unitNumber: 'D16', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1100, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 2, monthlyRent: 4100, handoverDate: '2021-11-01', ownerId: 'OWN0315', tenantId: 'TEN0315', amenities: ['AC', 'Large Balcony', 'Dual Parking'], description: 'Spacious 3-bedroom unit with garden access' },
  { propertyCode: 'AZR-T05', unitNumber: 'E01', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2550, handoverDate: '2021-11-15', ownerId: 'OWN0320', tenantId: null, amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E02', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2630, handoverDate: '2021-11-15', ownerId: 'OWN0321', tenantId: 'TEN0321', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E03', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2710, handoverDate: '2021-11-15', ownerId: 'OWN0322', tenantId: 'TEN0322', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E04', floorNumber: 1, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2790, handoverDate: '2021-11-15', ownerId: 'OWN0323', tenantId: null, amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E05', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2870, handoverDate: '2021-11-15', ownerId: 'OWN0324', tenantId: 'TEN0324', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E06', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 2950, handoverDate: '2021-11-15', ownerId: 'OWN0325', tenantId: 'TEN0325', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E07', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3030, handoverDate: '2021-11-15', ownerId: 'OWN0326', tenantId: null, amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E08', floorNumber: 2, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3110, handoverDate: '2021-11-15', ownerId: 'OWN0327', tenantId: 'TEN0327', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E09', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3190, handoverDate: '2021-11-15', ownerId: 'OWN0328', tenantId: 'TEN0328', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E10', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3270, handoverDate: '2021-11-15', ownerId: 'OWN0329', tenantId: null, amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E11', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3350, handoverDate: '2021-11-15', ownerId: 'OWN0330', tenantId: 'TEN0330', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E12', floorNumber: 3, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3430, handoverDate: '2021-11-15', ownerId: 'OWN0331', tenantId: 'TEN0331', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E13', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3510, handoverDate: '2021-11-15', ownerId: 'OWN0332', tenantId: null, amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E14', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3590, handoverDate: '2021-11-15', ownerId: 'OWN0333', tenantId: 'TEN0333', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E15', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.OCCUPIED, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3670, handoverDate: '2021-11-15', ownerId: 'OWN0334', tenantId: 'TEN0334', amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
  { propertyCode: 'AZR-T05', unitNumber: 'E16', floorNumber: 4, unitType: UnitType.APARTMENT, unitSize: 1050, occupancyStatus: OccupancyStatus.VACANT, status: UnitStatus.ACTIVE, bedrooms: 3, bathrooms: 2, balcony: true, parkingSpaces: 1, monthlyRent: 3750, handoverDate: '2021-11-15', ownerId: 'OWN0335', tenantId: null, amenities: ['AC', 'Balcony', 'Storage Room'], description: 'Premium 3-bedroom unit with orchard views' },
]
