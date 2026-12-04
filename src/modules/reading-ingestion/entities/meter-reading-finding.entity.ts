import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { MeterReading, ReadingAnomalyCode } from '../../sftp/entities/meter-reading.entity';
import { AnomalySeverity } from '../../sftp/validation.service';

/**
 * ONE finding of the automatic checks on a stored reading. The reading itself keeps only the worst finding in `anomaly_code` (what every existing screen and filter reads);
 * every finding — with its risk points and the numbers behind it — is kept here, so the reasons behind a reading's risk score are never lost and a reviewer sees all of them.
 *
 * Written once with the reading and replaced as a whole by a reprocess (the reading is re-evaluated: its findings are the checks' CURRENT verdict, and the audit trail keeps
 * what they were before). Deleted with the reading it belongs to.
 */
@Entity('meter_reading_findings')
@Index('IDX_mrf_reading', ['reading'])
@Index('IDX_mrf_code', ['code'])
export class MeterReadingFinding {
  @PrimaryGeneratedColumn()
  id!: number;

  @ManyToOne(() => MeterReading, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'reading_id', foreignKeyConstraintName: 'FK_mrf_reading' })
  reading!: MeterReading;

  @Column({ type: 'varchar', length: 10 })
  code!: ReadingAnomalyCode;

  @Column({ type: 'varchar', length: 10 })
  severity!: AnomalySeverity;

  /** How much this finding adds to the reading's risk score (0-100). */
  @Column({ name: 'risk_points', type: 'smallint', unsigned: true, default: 0 })
  riskPoints!: number;

  /** A blocking finding is one a reading can never be auto-approved with, whatever the risk setting says (a counter that went backwards, a future date, a retired device, a billed period). */
  @Column({ type: 'boolean', default: false })
  blocking!: boolean;

  @Column({ type: 'varchar', length: 255 })
  message!: string;

  /** The figures the finding is based on (the previous reading, the average, the limit …) — names and numbers only. */
  @Column({ type: 'json', nullable: true })
  details!: Record<string, unknown> | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
