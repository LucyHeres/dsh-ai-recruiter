import type { SourcingRubricVersion, SourcingAssessment, SourcingCandidate, SourcingCriterion } from './sourcing.js'

const PARTIAL_TIER_RATIO = { near: 0.90, high: 0.75, mid: 0.5, low: 0.25 } as const
export function partialTierPoints(weight: number, tier: keyof typeof PARTIAL_TIER_RATIO = 'mid') {
  return Math.max(0.5, Math.min(weight - 0.5, Math.round(weight * PARTIAL_TIER_RATIO[tier] * 2) / 2))
}

export const SOURCING_RUBRIC_VERSION = 5
export const SOURCING_MIN_ASSESSED_WEIGHT = 70
export const SOURCING_MAX_BONUS = 10
export const SOURCING_MAX_CRITERIA = 24
export const sourcingTierLabels = { must: '硬性条件', core: '核心能力', bonus: '加分项', verify: '面试核实' }

export function sourcingEvidenceFactor(row: SourcingAssessment, version: 2 | 3 = 2) {
  const indirect = row.evidenceKind === 'inferred' || row.confidence === 'low'
  if (row.state === 'match') return indirect ? .5 : 1
  if (row.state !== 'partial') return 0
  if (version === 3) {
    if (row.partialLevel === 'limited') return .25
    if (row.partialLevel === 'substantial' && row.evidenceKind === 'direct'
      && (row.confidence === 'high' || row.confidence === 'medium')) return .75
  }
  return .5
}

// Only partial credit is discretionary. The host owns both endpoints.
export function sourcingPoints(criterion: SourcingCriterion, row: SourcingAssessment, version?: SourcingRubricVersion) {
  if (!criterion.tier) return sourcingCriterionScore(criterion.weight, row.state)
  if (version === 4 || version === 5) return row.state === 'match' ? criterion.weight : row.state === 'partial' ? row.points ?? 0 : 0
  return criterion.weight * sourcingEvidenceFactor(row, version)
}

export function sourcingRubricScore(criteria: SourcingCriterion[], assessments: SourcingAssessment[], version: SourcingRubricVersion = 2) {
  let earned = 0, assessedWeight = 0, bonusScore = 0, unknownMust = false, conflict = false
  for (const criterion of criteria) {
    const row = assessments.find(item => item.criterionId === criterion.id)!
    const points = sourcingPoints(criterion, row, version)
    if (criterion.tier === 'must') {
      if (row.state === 'mismatch') conflict = true
      else if (row.state !== 'match' || row.evidenceKind === 'inferred' || row.confidence === 'low') unknownMust = true
    } else if (criterion.tier === 'core' && row.state !== 'unknown') {
      assessedWeight += criterion.weight; earned += points
    } else if (criterion.tier === 'bonus') bonusScore += points
  }
  const baseScore = assessedWeight ? earned / assessedWeight * 100 : 0
  const needsReview = !conflict && (unknownMust || assessedWeight < SOURCING_MIN_ASSESSED_WEIGHT)
  return { score: Math.min(100, Math.round(baseScore + bonusScore)), coverage: assessedWeight,
    verdict: conflict ? 'unqualified' as const : needsReview || baseScore + bonusScore < 70 ? 'review' as const : 'recommended' as const,
    scoring: { version, baseScore: Math.round(baseScore * 10) / 10, bonusScore, assessedWeight, needsReview } }
}

export function sourcingCandidateQualified(candidate: Pick<SourcingCandidate, 'score' | 'scoring' | 'verdict'>, minimumScore: number) {
  return candidate.score >= minimumScore && (!candidate.scoring || !candidate.scoring.needsReview && candidate.verdict !== 'unqualified')
}
export function sourcingQualifiedCount(job: { candidates: SourcingCandidate[]; minimumScore?: number }) {
  return job.candidates.filter(candidate => sourcingCandidateQualified(candidate, sourcingMinimumScore(job))).length
}

/** Contribution to the 100-point total; missing evidence contributes no points. */
export function sourcingCriterionScore(weight: number, state: SourcingAssessment['state']): number {
  return weight * (state === 'match' ? 1 : state === 'partial' ? .5 : 0)
}

export const DEFAULT_MINIMUM_SCORE = 74
const LEGACY_MINIMUM_SCORE = 60

export interface StarThresholdPreset {
  stars: number
  minimumScore: number
  label: string
  badge: string
  desc: string
  detail: string
}

/** 4 standard HR-friendly star threshold presets backed by deterministic internal score cutoffs. */
export const STAR_THRESHOLD_PRESETS: readonly StarThresholdPreset[] = [
  {
    stars: 4.5, minimumScore: 80, label: '4.5 星及以上', badge: '严选',
    desc: '仅跟进高度匹配或强推荐人选',
    detail: '适合简历池充沛的常规岗位。核心维度需绝大多数直接符合才打招呼，精度最高。',
  },
  {
    stars: 4.0, minimumScore: 74, label: '4.0 星及以上', badge: '推荐',
    desc: '核心达标即打招呼，兼顾效率与质量',
    detail: '默认推荐档位。核心主干能力达标即可保存并自动打招呼，次要维度允许少量待面试核实项。',
  },
  {
    stars: 3.5, minimumScore: 66, label: '3.5 星及以上', badge: '宽松',
    desc: '核心有相近可迁移经验也纳入沟通',
    detail: '适合冷门或急招岗位。放宽到 3.5 星能快速扩大沟通面，先约聊再进一步筛选。',
  },
  {
    stars: 3.0, minimumScore: 58, label: '3.0 星及以上', badge: '广泛',
    desc: '基本相关即跟进，最大化触达人数',
    detail: '适合基础岗位或海量扩招阶段。仅过滤明显跨行（1.0–2.5 星）与硬条件冲突人选。',
  },
]

/** Deterministic 0–100 score -> 1.0–5.0 star rating (0.5 step). 5.0★ does not require 100 points. */
export function scoreToStars(score: number): number {
  const s = Number.isFinite(score) ? score : 0
  if (s >= 86) return 5.0
  if (s >= 80) return 4.5
  if (s >= 74) return 4.0
  if (s >= 66) return 3.5
  if (s >= 58) return 3.0
  if (s >= 48) return 2.5
  if (s >= 40) return 2.0
  if (s >= 25) return 1.5
  return 1.0
}

/** Convert a star threshold (3.0–5.0 in 0.5 steps) to its internal minimumScore cutoff. */
export function starsToMinimumScore(stars: number): number {
  if (stars >= 5.0) return 86
  if (stars >= 4.5) return 80
  if (stars >= 4.0) return 74
  if (stars >= 3.5) return 66
  if (stars >= 3.0) return 58
  if (stars >= 2.5) return 48
  if (stars >= 2.0) return 40
  if (stars >= 1.5) return 25
  return 0
}

/** Map any stored 0–100 minimumScore (including legacy 80/60) to its corresponding star threshold. */
export function minimumScoreToStars(score: number): number {
  return scoreToStars(score)
}

export function starLevelShortLabel(stars: number): string {
  if (stars >= 5.0) return '高度匹配'
  if (stars >= 4.5) return '很匹配'
  if (stars >= 4.0) return '比较匹配'
  if (stars >= 3.5) return '基本相关'
  if (stars >= 3.0) return '勉强沾边'
  if (stars >= 2.0) return '匹配偏低'
  return '明显不符'
}

export function starLevelLabel(stars: number): string {
  if (stars >= 5.0) return '高度匹配 · 强烈推荐'
  if (stars >= 4.5) return '很匹配 · 推荐优先沟通'
  if (stars >= 4.0) return '比较匹配 · 推荐沟通'
  if (stars >= 3.5) return '基本相关 · 可作备选'
  if (stars >= 3.0) return '勉强沾边'
  if (stars >= 2.0) return '匹配偏低'
  return '明显不符'
}

export function formatStars(stars: number): string {
  return `${stars.toFixed(1)}星`
}

/** Old executions used a shared total; new executions allocate this limit to each platform. */
export function sourcingTotalTarget(value: { limit: number; limitScope?: 'per_platform'; platforms?: string[] }): number {
  return value.limit * (value.limitScope === 'per_platform' ? Math.max(1, new Set(value.platforms ?? []).size) : 1)
}

/** Historical executions without a setting retain their original threshold. */
export function sourcingMinimumScore(value?: { minimumScore?: number }): number {
  const score = value?.minimumScore
  return typeof score === 'number' && Number.isInteger(score) && score >= 0 && score <= 100 ? score : LEGACY_MINIMUM_SCORE
}
