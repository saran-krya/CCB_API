import { ReadingRiskLevel } from './entities/meter-reading.entity';
import { readSetting } from './reading-checks';

/**
 * Risk-based approval of readings — the pure rules. The automatic checks (reading-checks.ts) produce findings, each worth some risk points; this turns them into ONE score (0-100) and a
 * level, and says whether a reading may be approved by the system or needs a person — and which kind of person.
 *
 *   score  = the worst finding's points + a third of the others' (capped at 100); no finding = 0.
 *   level  = low (< 30) · medium (30 … high-1) · high (≥ the HIGH threshold, default 70) · critical (≥ the CRITICAL threshold, default 90).
 *   auto   = a reading with NO finding is approved by the system (as it always was). A reading WITH findings is auto-approved only when none of them is blocking AND its score is at or
 *            below the administrator's limit (READING_AUTO_APPROVE_MAX_RISK, default 0 = never: the behaviour before this setting existed).
 *   tier   = a medium or low reading is reviewed by anybody who may approve readings; a HIGH or CRITICAL one only by somebody who also holds the senior permission, with a note.
 */

export interface ReadingRiskSettings {
  /** A reading whose findings are all non-blocking is auto-approved when its score is at or below this (0 = only finding-free readings). */
  autoApproveMaxScore: number;
  /** From this score a reading is HIGH risk (senior review). */
  highMinScore: number;
  /** From this score a reading is CRITICAL (senior review). */
  criticalMinScore: number;
}

export const DEFAULT_READING_RISK_SETTINGS: ReadingRiskSettings = { autoApproveMaxScore: 0, highMinScore: 70, criticalMinScore: 90 };

/** Below this score a reading with findings is still only LOW risk. */
export const MEDIUM_RISK_MIN_SCORE = 30;

/** The bounds the settings are kept inside (the same ones Settings > Attributes validates). */
export const RISK_SETTING_BOUNDS = {
  autoApproveMaxScore: { min: 0, max: 60 },
  highMinScore: { min: 40, max: 95 },
  criticalMinScore: { min: 50, max: 100 },
} as const;

/** Reads the three attribute values; anything unusable falls back to the default, and a CRITICAL threshold that is not above the HIGH one falls back to the defaults as a pair. */
export function riskSettingsFrom(raw: { autoApprove?: string | null; high?: string | null; critical?: string | null }): ReadingRiskSettings {
  const d = DEFAULT_READING_RISK_SETTINGS;
  const autoApproveMaxScore = Math.floor(readSetting(raw.autoApprove, d.autoApproveMaxScore, RISK_SETTING_BOUNDS.autoApproveMaxScore.min, RISK_SETTING_BOUNDS.autoApproveMaxScore.max));
  const highMinScore = Math.floor(readSetting(raw.high, d.highMinScore, RISK_SETTING_BOUNDS.highMinScore.min, RISK_SETTING_BOUNDS.highMinScore.max));
  const criticalMinScore = Math.floor(readSetting(raw.critical, d.criticalMinScore, RISK_SETTING_BOUNDS.criticalMinScore.min, RISK_SETTING_BOUNDS.criticalMinScore.max));
  if (criticalMinScore <= highMinScore) return { ...d, autoApproveMaxScore };
  return { autoApproveMaxScore, highMinScore, criticalMinScore };
}

export interface ScoredFinding {
  points: number;
  blocking: boolean;
}

/** The risk score of a set of findings: the worst one's points plus a third of the rest, never above 100. */
export function riskScore(findings: readonly ScoredFinding[]): number {
  if (findings.length === 0) return 0;
  const points = findings.map((f) => f.points).sort((a, b) => b - a);
  const rest = points.slice(1).reduce((sum, p) => sum + p, 0);
  return Math.min(100, points[0] + Math.floor(rest / 3));
}

export function riskLevelOf(score: number, settings: ReadingRiskSettings = DEFAULT_READING_RISK_SETTINGS): ReadingRiskLevel {
  if (score >= settings.criticalMinScore) return ReadingRiskLevel.CRITICAL;
  if (score >= settings.highMinScore) return ReadingRiskLevel.HIGH;
  if (score >= MEDIUM_RISK_MIN_SCORE) return ReadingRiskLevel.MEDIUM;
  return ReadingRiskLevel.LOW;
}

export interface RiskAssessment {
  score: number;
  level: ReadingRiskLevel;
  /** The system may approve the reading itself. */
  autoApprove: boolean;
}

export function assessRisk(findings: readonly ScoredFinding[], settings: ReadingRiskSettings = DEFAULT_READING_RISK_SETTINGS): RiskAssessment {
  const score = riskScore(findings);
  const level = riskLevelOf(score, settings);
  const autoApprove = findings.length === 0 || (!findings.some((f) => f.blocking) && score <= settings.autoApproveMaxScore);
  return { score, level, autoApprove };
}

/** Who may approve a reading of this risk level: `standard` (any reviewer who may approve readings) or `senior` (also holds the high-risk permission, and gives a note). */
export type ApprovalTier = 'standard' | 'senior';

export function approvalTierOf(level: ReadingRiskLevel | null | undefined): ApprovalTier {
  return level === ReadingRiskLevel.HIGH || level === ReadingRiskLevel.CRITICAL ? 'senior' : 'standard';
}
