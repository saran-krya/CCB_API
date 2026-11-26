import { Column, Entity, JoinColumn, ManyToOne, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { StatusSource } from '../../../common/entities/status-source.enum';
import { Development } from '../../development/entities/development.entity';
import { Property } from '../../property/entities/property.entity';

export enum PhaseStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  ARCHIVED = 'archived',
}

/**
 * ARCHIVE ONLY — Phase is no longer a level of the hierarchy (it is Community -> Property -> Unit) and nothing reads or writes
 * this table, or `properties.phase_id`, any more; the class exists so TypeORM's metadata stays identical to the database and no
 * schema sync or `migration:generate` proposes dropping `phases` or that column (see HierarchyArchiveModule and
 * docs/DEVELOPMENT_PHASE_RETIREMENT.md).
 *
 * It was an optional subdivision of a Development into a handover phase, with an optional link from a Property.
 */
@Entity('phases')
export class Phase extends BaseEntity {
  @ManyToOne(() => Development, { nullable: false })
  @JoinColumn({ name: 'development_id' })
  development!: Development;

  @Column({ name: 'phase_name', type: 'varchar', length: 160 })
  name!: string;

  @Column({ name: 'phase_code', type: 'varchar', length: 50, unique: true })
  code!: string;

  @Column({ name: 'business_code', type: 'varchar', length: 20, unique: true, nullable: true })
  businessCode?: string | null;

  @Column({
    name: 'phase_status',
    type: 'enum',
    enum: PhaseStatus,
    default: PhaseStatus.ACTIVE,
  })
  status!: PhaseStatus;

  @Column({ name: 'status_source', type: 'enum', enum: StatusSource, nullable: true })
  statusSource?: StatusSource | null;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  @OneToMany(() => Property, (property) => property.phase)
  properties!: Property[];
}
