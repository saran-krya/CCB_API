import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { CreateLovDto, UpdateLovDto } from './dto/lov.dto';
import { LovCategory } from './entities/lov-category.entity';
import { LovValue } from './entities/lov-value.entity';
import { LOV_CATEGORY } from './lov.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { APP_MODULE_KEY } from '../../common/constants/app-module.constants';

// Nationality list — kept separate from the main LOV_SEED literal purely for readability given its
// size (~195 rows); merged into LOV_SEED below like every other category. Codes are ISO 3166-1
// alpha-2 country codes; labels are the nationality adjective (what a registration form displays),
// not the country name.
const NATIONALITY_SEED: {
  category: string;
  code: string;
  label: string;
  displayOrder: number;
}[] = [
  'Afghan|AF', 'Albanian|AL', 'Algerian|DZ', 'American|US', 'Andorran|AD', 'Angolan|AO',
  'Argentine|AR', 'Armenian|AM', 'Australian|AU', 'Austrian|AT', 'Azerbaijani|AZ', 'Bahamian|BS',
  'Bahraini|BH', 'Bangladeshi|BD', 'Barbadian|BB', 'Belarusian|BY', 'Belgian|BE', 'Belizean|BZ',
  'Beninese|BJ', 'Bhutanese|BT', 'Bolivian|BO', 'Bosnian|BA', 'Motswana|BW', 'Brazilian|BR',
  'Bruneian|BN', 'Bulgarian|BG', 'Burkinabe|BF', 'Burmese|MM', 'Burundian|BI', 'Cambodian|KH',
  'Cameroonian|CM', 'Canadian|CA', 'Cape Verdean|CV', 'Central African|CF', 'Chadian|TD',
  'Chilean|CL', 'Chinese|CN', 'Colombian|CO', 'Comoran|KM', 'Congolese|CG', 'Costa Rican|CR',
  'Croatian|HR', 'Cuban|CU', 'Cypriot|CY', 'Czech|CZ', 'Danish|DK', 'Djiboutian|DJ', 'Dominican|DO',
  'Dutch|NL', 'Timorese|TL', 'Ecuadorian|EC', 'Egyptian|EG', 'Emirati|AE', 'Salvadoran|SV',
  'Equatorial Guinean|GQ', 'Eritrean|ER', 'Estonian|EE', 'Ethiopian|ET', 'Fijian|FJ', 'Finnish|FI',
  'French|FR', 'Gabonese|GA', 'Gambian|GM', 'Georgian|GE', 'German|DE', 'Ghanaian|GH', 'Greek|GR',
  'Grenadian|GD', 'Guatemalan|GT', 'Guinean|GN', 'Bissau-Guinean|GW', 'Guyanese|GY', 'Haitian|HT',
  'Honduran|HN', 'Hungarian|HU', 'Icelandic|IS', 'Indian|IN', 'Indonesian|ID', 'Iranian|IR',
  'Iraqi|IQ', 'Irish|IE', 'Israeli|IL', 'Italian|IT', 'Ivorian|CI', 'Jamaican|JM', 'Japanese|JP',
  'Jordanian|JO', 'Kazakhstani|KZ', 'Kenyan|KE', 'I-Kiribati|KI', 'Kuwaiti|KW', 'Kyrgyzstani|KG',
  'Lao|LA', 'Latvian|LV', 'Lebanese|LB', 'Basotho|LS', 'Liberian|LR', 'Libyan|LY',
  'Liechtensteiner|LI', 'Lithuanian|LT', 'Luxembourgish|LU', 'Malagasy|MG', 'Malawian|MW',
  'Malaysian|MY', 'Maldivian|MV', 'Malian|ML', 'Maltese|MT', 'Marshallese|MH', 'Mauritanian|MR',
  'Mauritian|MU', 'Mexican|MX', 'Micronesian|FM', 'Moldovan|MD', 'Monacan|MC', 'Mongolian|MN',
  'Montenegrin|ME', 'Moroccan|MA', 'Mozambican|MZ', 'Namibian|NA', 'Nauruan|NR', 'Nepali|NP',
  'New Zealander|NZ', 'Nicaraguan|NI', 'Nigerien|NE', 'Nigerian|NG', 'North Korean|KP',
  'North Macedonian|MK', 'Norwegian|NO', 'Omani|OM', 'Pakistani|PK', 'Palauan|PW',
  'Palestinian|PS', 'Panamanian|PA', 'Papua New Guinean|PG', 'Paraguayan|PY', 'Peruvian|PE',
  'Filipino|PH', 'Polish|PL', 'Portuguese|PT', 'Qatari|QA', 'Romanian|RO', 'Russian|RU',
  'Rwandan|RW', 'Kittitian|KN', 'Saint Lucian|LC', 'Vincentian|VC', 'Samoan|WS', 'Sammarinese|SM',
  'Sao Tomean|ST', 'Saudi|SA', 'Senegalese|SN', 'Serbian|RS', 'Seychellois|SC', 'Sierra Leonean|SL',
  'Singaporean|SG', 'Slovak|SK', 'Slovenian|SI', 'Solomon Islander|SB', 'Somali|SO',
  'South African|ZA', 'South Korean|KR', 'South Sudanese|SS', 'Spanish|ES', 'Sri Lankan|LK',
  'Sudanese|SD', 'Surinamese|SR', 'Swazi|SZ', 'Swedish|SE', 'Swiss|CH', 'Syrian|SY',
  'Taiwanese|TW', 'Tajikistani|TJ', 'Tanzanian|TZ', 'Thai|TH', 'Togolese|TG', 'Tongan|TO',
  'Trinidadian|TT', 'Tunisian|TN', 'Turkish|TR', 'Turkmen|TM', 'Tuvaluan|TV', 'Ugandan|UG',
  'Ukrainian|UA', 'British|GB', 'Uruguayan|UY', 'Uzbekistani|UZ', 'Ni-Vanuatu|VU', 'Vatican|VA',
  'Venezuelan|VE', 'Vietnamese|VN', 'Yemeni|YE', 'Zambian|ZM', 'Zimbabwean|ZW',
].map((entry, i) => {
  const [label, code] = entry.split('|');
  return { category: LOV_CATEGORY.NATIONALITY, code: code.toLowerCase(), label, displayOrder: i + 1 };
});

const LOV_SEED: {
  category: string;
  code: string;
  label: string;
  displayOrder: number;
  direction?: string;
  localeCode?: string;
  isSystem?: boolean;
}[] = [
  { category: LOV_CATEGORY.BILLING_FREQUENCY, code: 'monthly',   label: 'Monthly',   displayOrder: 1 },
  { category: LOV_CATEGORY.BILLING_FREQUENCY, code: 'quarterly', label: 'Quarterly', displayOrder: 2 },
  { category: LOV_CATEGORY.BILLING_FREQUENCY, code: 'annually',  label: 'Annually',  displayOrder: 3 },
  { category: LOV_CATEGORY.USER_CATEGORY,     code: 'internal',  label: 'Internal',  displayOrder: 1 },
  { category: LOV_CATEGORY.USER_CATEGORY,     code: 'external',  label: 'External',  displayOrder: 2 },
  { category: LOV_CATEGORY.USER_TYPE,         code: 'employee',  label: 'Employee',  displayOrder: 1 },
  { category: LOV_CATEGORY.USER_TYPE,         code: 'customer',  label: 'Customer',  displayOrder: 2 },
  { category: LOV_CATEGORY.TARIFF_UNIT_TYPE,  code: 'residential', label: 'Residential', displayOrder: 1 },
  { category: LOV_CATEGORY.TARIFF_UNIT_TYPE,  code: 'commercial',  label: 'Commercial',  displayOrder: 2 },
  { category: LOV_CATEGORY.TARIFF_REJECTION_REASON, code: 'incomplete',     label: 'Incomplete Information',      displayOrder: 1 },
  { category: LOV_CATEGORY.TARIFF_REJECTION_REASON, code: 'rate-incorrect', label: 'Rate Configuration Incorrect', displayOrder: 2 },
  { category: LOV_CATEGORY.TARIFF_REJECTION_REASON, code: 'applicability',  label: 'Applicability Scope Issue',    displayOrder: 3 },
  { category: LOV_CATEGORY.TARIFF_REJECTION_REASON, code: 'scope',          label: 'Scope Reduction Conflict',     displayOrder: 4 },
  { category: LOV_CATEGORY.TARIFF_REJECTION_REASON, code: 'other',          label: 'Other',                        displayOrder: 5 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'dewa-realign',        label: 'DEWA Billing Realignment',        displayOrder: 1 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'building-handover',   label: 'Building Handover',                displayOrder: 2 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'finance-period',      label: 'Finance Period Change',            displayOrder: 3 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'correction',          label: 'Data Correction',                  displayOrder: 4 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'operational',         label: 'Operational Requirement',          displayOrder: 5 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'regulatory',          label: 'Regulatory Requirement',           displayOrder: 6 },
  { category: LOV_CATEGORY.BILLING_CYCLE_CHANGE_REASON, code: 'other',               label: 'Other',                            displayOrder: 7 },
  { category: LOV_CATEGORY.BILLING_CYCLE_DEPRECATION_REASON, code: 'dewa-realign',          label: 'DEWA Billing Realignment',    displayOrder: 1 },
  { category: LOV_CATEGORY.BILLING_CYCLE_DEPRECATION_REASON, code: 'building-decommission', label: 'Building Decommissioned',     displayOrder: 2 },
  { category: LOV_CATEGORY.BILLING_CYCLE_DEPRECATION_REASON, code: 'replaced-by-new-version', label: 'Replaced by New Version',   displayOrder: 3 },
  { category: LOV_CATEGORY.BILLING_CYCLE_DEPRECATION_REASON, code: 'regulatory',            label: 'Regulatory Requirement',      displayOrder: 4 },
  { category: LOV_CATEGORY.BILLING_CYCLE_DEPRECATION_REASON, code: 'other',                 label: 'Other',                       displayOrder: 5 },
  { category: LOV_CATEGORY.LANGUAGE, code: 'en', label: 'English',  displayOrder: 1, direction: 'ltr', localeCode: 'en-US', isSystem: true },
  { category: LOV_CATEGORY.LANGUAGE, code: 'ar', label: 'العربية', displayOrder: 2, direction: 'rtl', localeCode: 'ar-AE', isSystem: true },

  // Regional lookups behind Settings > Regional Preferences / System Settings. TIMEZONE codes are IANA names (an admin may
  // add more; a value that is not a real time zone is refused when a preference is saved). DATE_FORMAT lists exactly the
  // layouts the web app can render, so those rows are system-defined (no rename / delete).
  { category: LOV_CATEGORY.TIMEZONE, code: 'Asia/Dubai',       label: 'Dubai (GMT+4)',          displayOrder: 1, isSystem: true },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Asia/Riyadh',      label: 'Riyadh (GMT+3)',         displayOrder: 2 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Asia/Qatar',       label: 'Doha (GMT+3)',           displayOrder: 3 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Asia/Karachi',     label: 'Karachi (GMT+5)',        displayOrder: 4 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Asia/Kolkata',     label: 'India (GMT+5:30)',       displayOrder: 5 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Asia/Singapore',   label: 'Singapore (GMT+8)',      displayOrder: 6 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Europe/London',    label: 'London (GMT/BST)',       displayOrder: 7 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'Europe/Paris',     label: 'Central Europe (CET)',   displayOrder: 8 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'America/New_York', label: 'New York (ET)',          displayOrder: 9 },
  { category: LOV_CATEGORY.TIMEZONE, code: 'UTC',              label: 'UTC',                    displayOrder: 10 },

  { category: LOV_CATEGORY.DATE_FORMAT, code: 'DD/MM/YYYY',  label: '31/12/2026 (DD/MM/YYYY)',  displayOrder: 1, isSystem: true },
  { category: LOV_CATEGORY.DATE_FORMAT, code: 'MM/DD/YYYY',  label: '12/31/2026 (MM/DD/YYYY)',  displayOrder: 2, isSystem: true },
  { category: LOV_CATEGORY.DATE_FORMAT, code: 'YYYY-MM-DD',  label: '2026-12-31 (YYYY-MM-DD)',  displayOrder: 3, isSystem: true },
  { category: LOV_CATEGORY.DATE_FORMAT, code: 'DD-MMM-YYYY', label: '31-Dec-2026 (DD-MMM-YYYY)', displayOrder: 4, isSystem: true },

  { category: LOV_CATEGORY.SALUTATION, code: 'mr', label: 'Mr', displayOrder: 1 },
  { category: LOV_CATEGORY.SALUTATION, code: 'mrs', label: 'Mrs', displayOrder: 2 },
  { category: LOV_CATEGORY.SALUTATION, code: 'ms', label: 'Ms', displayOrder: 3 },
  { category: LOV_CATEGORY.SALUTATION, code: 'dr', label: 'Dr', displayOrder: 4 },

  { category: LOV_CATEGORY.MARITAL_STATUS, code: 'single', label: 'Single', displayOrder: 1 },
  { category: LOV_CATEGORY.MARITAL_STATUS, code: 'married', label: 'Married', displayOrder: 2 },
  { category: LOV_CATEGORY.MARITAL_STATUS, code: 'divorced', label: 'Divorced', displayOrder: 3 },
  { category: LOV_CATEGORY.MARITAL_STATUS, code: 'widowed', label: 'Widowed', displayOrder: 4 },

  { category: LOV_CATEGORY.COMMUNICATION_CHANNEL, code: 'email', label: 'Email', displayOrder: 1 },
  { category: LOV_CATEGORY.COMMUNICATION_CHANNEL, code: 'sms', label: 'SMS', displayOrder: 2 },
  { category: LOV_CATEGORY.COMMUNICATION_CHANNEL, code: 'whatsapp', label: 'WhatsApp', displayOrder: 3 },
  { category: LOV_CATEGORY.COMMUNICATION_CHANNEL, code: 'phone-call', label: 'Phone Call', displayOrder: 4 },

  { category: LOV_CATEGORY.RELATIONSHIP, code: 'spouse', label: 'Spouse', displayOrder: 1 },
  { category: LOV_CATEGORY.RELATIONSHIP, code: 'parent', label: 'Parent', displayOrder: 2 },
  { category: LOV_CATEGORY.RELATIONSHIP, code: 'child', label: 'Child', displayOrder: 3 },
  { category: LOV_CATEGORY.RELATIONSHIP, code: 'sibling', label: 'Sibling', displayOrder: 4 },
  { category: LOV_CATEGORY.RELATIONSHIP, code: 'friend', label: 'Friend', displayOrder: 5 },
  { category: LOV_CATEGORY.RELATIONSHIP, code: 'relative', label: 'Relative', displayOrder: 6 },
  { category: LOV_CATEGORY.RELATIONSHIP, code: 'other', label: 'Other', displayOrder: 7 },

  { category: LOV_CATEGORY.LEGAL_STRUCTURE, code: 'llc', label: 'LLC', displayOrder: 1 },
  { category: LOV_CATEGORY.LEGAL_STRUCTURE, code: 'free-zone-company', label: 'Free Zone Company', displayOrder: 2 },
  { category: LOV_CATEGORY.LEGAL_STRUCTURE, code: 'sole-establishment', label: 'Sole Establishment', displayOrder: 3 },
  { category: LOV_CATEGORY.LEGAL_STRUCTURE, code: 'branch-of-foreign-company', label: 'Branch of Foreign Company', displayOrder: 4 },

  { category: LOV_CATEGORY.PAYMENT_METHOD_TYPE, code: 'card', label: 'Card', displayOrder: 1 },
  { category: LOV_CATEGORY.PAYMENT_METHOD_TYPE, code: 'direct-debit', label: 'Direct Debit', displayOrder: 2 },
  { category: LOV_CATEGORY.PAYMENT_METHOD_TYPE, code: 'bank-transfer', label: 'Bank Transfer', displayOrder: 3 },
  { category: LOV_CATEGORY.PAYMENT_METHOD_TYPE, code: 'cheque', label: 'Cheque', displayOrder: 4 },
  { category: LOV_CATEGORY.PAYMENT_METHOD_TYPE, code: 'cash', label: 'Cash', displayOrder: 5 },
  { category: LOV_CATEGORY.PAYMENT_METHOD_TYPE, code: 'online-portal', label: 'Online Portal', displayOrder: 6 },

  { category: LOV_CATEGORY.GENDER, code: 'male', label: 'Male', displayOrder: 1 },
  { category: LOV_CATEGORY.GENDER, code: 'female', label: 'Female', displayOrder: 2 },
  { category: LOV_CATEGORY.GENDER, code: 'other', label: 'Other', displayOrder: 3 },

  { category: LOV_CATEGORY.BILLING_TYPE, code: 'consolidated', label: 'Consolidated', displayOrder: 1 },
  { category: LOV_CATEGORY.BILLING_TYPE, code: 'per-unit', label: 'Per Unit', displayOrder: 2 },

  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'dtu-connectivity',      label: 'DTU Connectivity Issue',        displayOrder: 1 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'meter-hardware-fault',  label: 'Meter Hardware Fault',          displayOrder: 2 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'physical-damage',       label: 'Physical Damage Assessment',    displayOrder: 3 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'tamper-investigation',  label: 'Tamper Investigation',          displayOrder: 4 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'data-transmission',     label: 'Data Transmission Failure',     displayOrder: 5 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'routine-verification',  label: 'Routine Verification',          displayOrder: 6 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_TYPE, code: 'other',                 label: 'Other',                         displayOrder: 7 },

  { category: LOV_CATEGORY.FIELD_INSPECTION_PRIORITY, code: 'urgent', label: 'Urgent', displayOrder: 1 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_PRIORITY, code: 'high',   label: 'High',   displayOrder: 2 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_PRIORITY, code: 'normal', label: 'Normal', displayOrder: 3 },

  { category: LOV_CATEGORY.FIELD_INSPECTION_NOTIFY_ROLE, code: 'operations-manager', label: 'Operations Manager', displayOrder: 1 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_NOTIFY_ROLE, code: 'finance-team',       label: 'Finance Team',       displayOrder: 2 },
  { category: LOV_CATEGORY.FIELD_INSPECTION_NOTIFY_ROLE, code: 'property-manager',   label: 'Property Manager',   displayOrder: 3 },

  // Meter master data. Starting values only: every one is editable under the Meter Information lists (nothing here is a system value), and a meter stores the CODE.
  { category: LOV_CATEGORY.METER_TYPE, code: 'thermal-energy', label: 'Thermal energy', displayOrder: 1 },
  { category: LOV_CATEGORY.METER_TYPE, code: 'electricity',    label: 'Electricity',    displayOrder: 2 },
  { category: LOV_CATEGORY.METER_TYPE, code: 'water',          label: 'Water',          displayOrder: 3 },
  { category: LOV_CATEGORY.METER_TYPE, code: 'other',          label: 'Other',          displayOrder: 4 },

  { category: LOV_CATEGORY.METER_SIZE, code: 'dn15',  label: 'DN15',  displayOrder: 1 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn20',  label: 'DN20',  displayOrder: 2 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn25',  label: 'DN25',  displayOrder: 3 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn32',  label: 'DN32',  displayOrder: 4 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn40',  label: 'DN40',  displayOrder: 5 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn50',  label: 'DN50',  displayOrder: 6 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn65',  label: 'DN65',  displayOrder: 7 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn80',  label: 'DN80',  displayOrder: 8 },
  { category: LOV_CATEGORY.METER_SIZE, code: 'dn100', label: 'DN100', displayOrder: 9 },

  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'm-bus',  label: 'M-Bus',        displayOrder: 1 },
  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'modbus', label: 'Modbus',       displayOrder: 2 },
  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'lorawan', label: 'LoRaWAN',     displayOrder: 3 },
  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'nb-iot', label: 'NB-IoT',       displayOrder: 4 },
  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'pulse',  label: 'Pulse output', displayOrder: 5 },
  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'manual', label: 'Manual read',  displayOrder: 6 },
  { category: LOV_CATEGORY.METER_COMMUNICATION_TYPE, code: 'other',  label: 'Other',        displayOrder: 7 },

  { category: LOV_CATEGORY.METER_UNIT_OF_MEASURE, code: 'kwh', label: 'kWh', displayOrder: 1 },
  { category: LOV_CATEGORY.METER_UNIT_OF_MEASURE, code: 'mwh', label: 'MWh', displayOrder: 2 },
  { category: LOV_CATEGORY.METER_UNIT_OF_MEASURE, code: 'gj',  label: 'GJ',  displayOrder: 3 },
  { category: LOV_CATEGORY.METER_UNIT_OF_MEASURE, code: 'm3',  label: 'm³',  displayOrder: 4 },

  ...NATIONALITY_SEED,
];

const LOV_CATEGORY_MODULES: Record<string, string> = {
  BILLING_FREQUENCY: APP_MODULE_KEY.BILLING_CYCLE,      // Billing Cycle Configuration
  USER_CATEGORY: APP_MODULE_KEY.USER_MANAGEMENT,
  USER_TYPE: APP_MODULE_KEY.USER_MANAGEMENT,
  TARIFF_UNIT_TYPE: APP_MODULE_KEY.TARIFF,              // Tariff Configuration
  TARIFF_REJECTION_REASON: APP_MODULE_KEY.TARIFF,
  BILLING_CYCLE_CHANGE_REASON: APP_MODULE_KEY.BILLING_CYCLE,
  BILLING_CYCLE_DEPRECATION_REASON: APP_MODULE_KEY.BILLING_CYCLE,
  SALUTATION: APP_MODULE_KEY.CUSTOMER,                  // Registration Requests
  MARITAL_STATUS: APP_MODULE_KEY.CUSTOMER,
  COMMUNICATION_CHANNEL: APP_MODULE_KEY.CUSTOMER,
  RELATIONSHIP: APP_MODULE_KEY.CUSTOMER,
  LEGAL_STRUCTURE: APP_MODULE_KEY.CUSTOMER,
  PAYMENT_METHOD_TYPE: APP_MODULE_KEY.CUSTOMER,
  GENDER: APP_MODULE_KEY.CUSTOMER,
  NATIONALITY: APP_MODULE_KEY.CUSTOMER,
  BILLING_TYPE: APP_MODULE_KEY.CUSTOMER,
  // 'meter' matches this admin UI's real module key (APP_MODULES, meter-management group) —
  // Billing Readiness/Field Inspection lives under Meter Management, not a standalone module key,
  // so admins can manage these values from the existing Meter Information LOV tab.
  FIELD_INSPECTION_TYPE: APP_MODULE_KEY.METER,
  FIELD_INSPECTION_PRIORITY: APP_MODULE_KEY.METER,
  FIELD_INSPECTION_NOTIFY_ROLE: APP_MODULE_KEY.METER,
  METER_TYPE: APP_MODULE_KEY.METER,
  METER_SIZE: APP_MODULE_KEY.METER,
  METER_COMMUNICATION_TYPE: APP_MODULE_KEY.METER,
  METER_UNIT_OF_MEASURE: APP_MODULE_KEY.METER,
};

@Injectable()
export class LovService {
  constructor(
    @InjectRepository(LovValue)
    private readonly lovValues: Repository<LovValue>,
    @InjectRepository(LovCategory)
    private readonly lovCategories: Repository<LovCategory>,
  ) {}

  async findCategories(): Promise<string[]> {
    const rows = await this.lovValues
      .createQueryBuilder('lv')
      .select('DISTINCT lv.category', 'category')
      .orderBy('lv.category', SORT_ORDER.ASC)
      .getRawMany<{ category: string }>();
    return rows.map((r) => r.category);
  }

  async findByCategory(category: string, includeInactive = false): Promise<LovValue[]> {
    return this.lovValues.find({
      where: includeInactive ? { category } : { category, isActive: true },
      order: { displayOrder: SORT_ORDER.ASC, code: SORT_ORDER.ASC },
    });
  }

  async findActiveLanguages(): Promise<LovValue[]> {
    return this.findByCategory(LOV_CATEGORY.LANGUAGE, false);
  }

  async findAll(): Promise<LovValue[]> {
    return this.lovValues.find({ order: { category: SORT_ORDER.ASC, displayOrder: SORT_ORDER.ASC } });
  }

  async findCategoryModules(): Promise<Record<string, string | null>> {
    const rows = await this.lovCategories.find();
    const map: Record<string, string | null> = {};
    for (const row of rows) map[row.category] = row.module;
    return map;
  }

  async setCategoryModule(category: string, module: string | null | undefined): Promise<LovCategory> {
    let entity = await this.lovCategories.findOne({ where: { category } });
    if (!entity) {
      entity = this.lovCategories.create({ category, module: module ?? null });
    } else {
      entity.module = module ?? null;
    }
    return this.lovCategories.save(entity);
  }

  async create(dto: CreateLovDto): Promise<LovValue> {
    const existing = await this.lovValues.findOne({
      where: { category: dto.category, code: dto.code },
    });
    if (existing) {
      throw new ConflictException(
        `LOV value with code "${dto.code}" already exists in category "${dto.category}"`,
      );
    }
    const { module, ...rest } = dto;
    const entity = this.lovValues.create({ ...rest, isActive: dto.isActive ?? true });
    const saved = await this.lovValues.save(entity);

    if (module !== undefined) {
      await this.setCategoryModule(dto.category, module);
    }

    return saved;
  }

  async update(id: number, dto: UpdateLovDto): Promise<LovValue> {
    const entity = await this.lovValues.findOne({ where: { id } });
    if (!entity) throw new NotFoundException(`LOV value #${id} not found`);

    if (entity.isSystem) {
      const attemptsContentChange =
        (dto.code !== undefined && dto.code !== entity.code) ||
        (dto.label !== undefined && dto.label !== entity.label);
      if (attemptsContentChange) {
        throw new ConflictException('System-defined values cannot be renamed or recoded');
      }
    }

    if (dto.code && dto.code !== entity.code) {
      const conflict = await this.lovValues.findOne({
        where: { category: dto.category ?? entity.category, code: dto.code },
      });
      if (conflict) {
        throw new ConflictException(
          `LOV value with code "${dto.code}" already exists in this category`,
        );
      }
    }

    Object.assign(entity, dto);
    return this.lovValues.save(entity);
  }

  async remove(id: number): Promise<void> {
    const entity = await this.lovValues.findOne({ where: { id } });
    if (!entity) throw new NotFoundException(`LOV value #${id} not found`);
    if (entity.isSystem) {
      throw new ConflictException('System-defined values cannot be deleted');
    }
    await this.lovValues.softRemove(entity);
  }

  async ensureCriticalDefaults(): Promise<void> {
    const criticalCategories = [
      'TARIFF_UNIT_TYPE',
      'TARIFF_REJECTION_REASON',
      'BILLING_CYCLE_CHANGE_REASON',
      'BILLING_CYCLE_DEPRECATION_REASON',
      'LANGUAGE',
      'TIMEZONE',
      'DATE_FORMAT',
      'SALUTATION',
      'MARITAL_STATUS',
      'COMMUNICATION_CHANNEL',
      'RELATIONSHIP',
      'LEGAL_STRUCTURE',
      'PAYMENT_METHOD_TYPE',
      'GENDER',
      'NATIONALITY',
      'BILLING_TYPE',
      'FIELD_INSPECTION_TYPE',
      'FIELD_INSPECTION_PRIORITY',
      'FIELD_INSPECTION_NOTIFY_ROLE',
      'METER_TYPE',
      'METER_SIZE',
      'METER_COMMUNICATION_TYPE',
      'METER_UNIT_OF_MEASURE',
    ];
    for (const category of criticalCategories) {
      const existing = await this.lovValues.count({ where: { category } });
      if (existing > 0) continue;

      for (const seed of LOV_SEED.filter((v) => v.category === category)) {
        await this.lovValues.save(this.lovValues.create({ ...seed, isActive: true }));
      }
      const module = LOV_CATEGORY_MODULES[category];
      if (module) await this.setCategoryModule(category, module);
    }

    await this.correctSystemFlags();
  }

  private async correctSystemFlags(): Promise<void> {
    for (const seed of LOV_SEED.filter((v) => v.isSystem)) {
      const existing = await this.lovValues.findOne({
        where: { category: seed.category, code: seed.code },
      });
      if (existing && !existing.isSystem) {
        existing.isSystem = true;
        await this.lovValues.save(existing);
      }
    }
  }

  /** First-time seed: inserts every LOV value / category that is not there yet and leaves existing rows exactly as they
   *  are, so it is safe to run against a database that already holds some of them. Looks rows up INCLUDING soft-deleted
   *  ones — the unique keys span deleted rows too, and a value an admin removed must not be re-created. Returns the
   *  `CATEGORY:code` → id map for every seeded value (existing rows included) so dependent seeds can reference them. */
  async seedValues(manager: EntityManager): Promise<Map<string, number>> {
    const idMap = new Map<string, number>()
    for (const v of LOV_SEED) {
      const existing = await manager.findOne(LovValue, {
        where: { category: v.category, code: v.code },
        withDeleted: true,
      });
      const row = existing ?? (await manager.save(LovValue, manager.create(LovValue, { ...v, isActive: true })));
      idMap.set(`${v.category}:${v.code}`, row.id)
    }
    for (const [category, module] of Object.entries(LOV_CATEGORY_MODULES)) {
      const existing = await manager.findOne(LovCategory, { where: { category }, withDeleted: true });
      if (existing) continue;
      await manager.save(LovCategory, manager.create(LovCategory, { category, module }));
    }
    return idMap
  }
}
