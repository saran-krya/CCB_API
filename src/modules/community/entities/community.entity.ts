import { Column, Entity, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { StatusSource } from '../../../common/entities/status-source.enum';
import { Property } from '../../property/entities/property.entity';

export enum CommunityStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  PENDING = 'pending',
  ARCHIVED = 'archived',
}

@Entity('communities')
export class Community extends BaseEntity {
  @Column({ type: 'varchar', length: 160 })
  name!: string;

  /**
   * THE community's code — what its source (the master-data provider) sends as `fields.communityCode`, kept exactly as sent; the only code a community has. The database column keeps its
   * historical name `code` (no rename, no second column); only the property is called `communityCode`.
   */
  @Column({ name: 'code', type: 'varchar', length: 50, unique: true })
  communityCode!: string;

  @Column({
    name: 'community_status',
    type: 'enum',
    enum: CommunityStatus,
    default: CommunityStatus.ACTIVE,
  })
  status!: CommunityStatus;

  @Column({ name: 'status_source', type: 'enum', enum: StatusSource, nullable: true })
  statusSource?: StatusSource | null;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  location?: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  address?: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  city?: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  state?: string | null;

  @Column({ name: 'zip_code', type: 'varchar', length: 20, nullable: true })
  zipCode?: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true, default: 'UAE' })
  country?: string | null;

  @Column({ name: 'contact_person', type: 'varchar', length: 160, nullable: true })
  contactPerson?: string | null;

  @Column({ name: 'contact_email', type: 'varchar', length: 160, nullable: true })
  contactEmail?: string | null;

  @Column({ name: 'contact_phone', type: 'varchar', length: 30, nullable: true })
  contactPhone?: string | null;

  @OneToMany(() => Property, (property) => property.community)
  properties!: Property[];
}
