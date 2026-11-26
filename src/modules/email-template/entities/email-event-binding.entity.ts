import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/**
 * Which e-mail template a business event sends — one row per event (never per language: the recipient's language picks the English or the
 * Arabic version of the template at send time). The event itself is defined in code (email-events.ts); this row only says which template key
 * it uses and whether the event is switched on.
 *
 *  • `template_key` is a template KEY, never a template row id or a version id: an edit, a restored version or a reset of that template reaches
 *    the event at once, and the English and Arabic rows of the key are both covered.
 *  • A mandatory event is always on, whatever `is_enabled` says (EmailEventBindingService refuses to switch it off, and the dispatch ignores a
 *    stored false for it).
 *  • A row that is missing means "the event's built-in default, on" — so the e-mail flows keep working before the table exists or before the
 *    first start has written the rows.
 *
 * The table is created by migration 1799100000000; keep this entity and that migration identical (TypeORM's schema comparison must stay at 0
 * pending changes).
 */
@Entity('email_event_bindings')
@Index('UQ_email_event_bindings_event_code', ['eventCode'], { unique: true })
export class EmailEventBinding {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'event_code', type: 'varchar', length: 80 })
  eventCode!: string;

  @Column({ name: 'template_key', type: 'varchar', length: 60 })
  templateKey!: string;

  @Column({ name: 'is_enabled', type: 'boolean', default: true })
  isEnabled!: boolean;

  /** The administrator who last changed the row; null for a row written by the migration or the first start. */
  @Column({ name: 'updated_by', type: 'int', nullable: true })
  updatedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;
}
