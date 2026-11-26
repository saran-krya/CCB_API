import { Column, Entity, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { StatusSource } from '../../../common/entities/status-source.enum';
import { Community } from '../../community/entities/community.entity';
import { Phase } from '../../phase/entities/phase.entity';

export enum DevelopmentStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  ARCHIVED = 'archived',
}

/**
 * ARCHIVE ONLY — Development is no longer a level of the hierarchy (it is Community -> Property -> Unit) and nothing reads or
 * writes this table any more; the class exists so TypeORM's metadata stays identical to the database and no schema sync or
 * `migration:generate` proposes dropping `developments` (see HierarchyArchiveModule and docs/DEVELOPMENT_PHASE_RETIREMENT.md).
 *
 * It was an optional subdivision of a Community into a master-planned development, each later divided into Phases.
 */
@Entity('developments')
export class Development extends BaseEntity {
  @ManyToOne(() => Community, { nullable: false })
  @JoinColumn({ name: 'community_id' })
  community!: Community;

  @Column({ name: 'development_name', type: 'varchar', length: 160 })
  name!: string;

  @Column({ name: 'development_code', type: 'varchar', length: 50, unique: true })
  code!: string;

  @Column({ name: 'business_code', type: 'varchar', length: 20, unique: true, nullable: true })
  businessCode?: string | null;

  @Column({
    name: 'development_status',
    type: 'enum',
    enum: DevelopmentStatus,
    default: DevelopmentStatus.ACTIVE,
  })
  status!: DevelopmentStatus;

  @Column({ name: 'status_source', type: 'enum', enum: StatusSource, nullable: true })
  statusSource?: StatusSource | null;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  location?: string | null;

  @Column({ name: 'contact_person', type: 'varchar', length: 160, nullable: true })
  contactPerson?: string | null;

  @Column({ name: 'contact_email', type: 'varchar', length: 160, nullable: true })
  contactEmail?: string | null;

  @Column({ name: 'contact_phone', type: 'varchar', length: 30, nullable: true })
  contactPhone?: string | null;

  @OneToMany(() => Phase, (phase) => phase.development)
  phases!: Phase[];
}
