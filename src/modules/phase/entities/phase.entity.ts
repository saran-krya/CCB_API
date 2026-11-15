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
 * An optional subdivision of a Development into a handover phase, containing zero or more
 * Buildings (Property). A Property's relationship to Phase is OPTIONAL (Property.phase, nullable)
 * — Property.community remains the mandatory, unchanged relationship every existing Property
 * already has. Assigning a Property to a Phase is an additional, narrower scope layered on top,
 * not a replacement: PropertyService enforces that a Property's phase (when set) belongs to a
 * Development under the SAME Community as the Property itself.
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
