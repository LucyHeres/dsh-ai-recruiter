import type { ScreeningOutcome, ScreeningReview, ScreeningSummary, SourcingJob } from '../shared/sourcing.js'
import { sourcingCandidateQualified, sourcingMinimumScore } from '../shared/sourcing-score.js'
import type { Store } from './store.js'
import type { DeveloperLog } from './developer-log.js'
import { getLiveEval } from './sourcing/live-eval.js'

export const screeningPrefix = 'screening-'

// Unknown assessments have no validated quote. Store only bounded excerpts for review.
const excerpt = (text: string) => text.length > 400 ? text.slice(0, 400) + '…' : text
function excerpts<T extends { state: string; quote: string; evidenceQuotes?: string[] }>(rows?: T[]) {
  return rows?.map(row => ({ ...row, quote: row.state === 'unknown' ? '' : excerpt(row.quote),
    evidenceQuotes: row.state === 'unknown' ? undefined : row.evidenceQuotes?.map(excerpt) }))
}

// One private file per round, excluded from job lists, model context and greeting history.
// Each channel owns the browser lock in turn. Replace the pending row on a final decision.
export function screeningWriter(store: Store, job: SourcingJob) {
  const id = screeningPrefix + job.id
  let rows: ScreeningReview[] | undefined
  const isAccepted = (platform: string, key: string) =>
    job.candidates.some(person => person.platform === platform && person.key === key)
  const write = async (row: ScreeningReview) => {
    try {
      rows ??= await store.find<ScreeningReview[]>(id) ?? []
      // At most one active pending candidate per platform; prune orphaned pending rows left by reloads/retries.
      const base = row.outcome === 'pending'
        ? rows.filter(other => !(other.platform === row.platform && other.outcome === 'pending'
          && other.key !== row.key && !isAccepted(other.platform, other.key)))
        : rows.slice()
      const index = base.findIndex(other => other.platform === row.platform && other.key === row.key)
      const next = base.slice()
      next[index < 0 ? next.length : index] = { ...row, listAssessments: excerpts(row.listAssessments),
        filterAssessments: excerpts(row.filterAssessments), assessments: excerpts(row.assessments) }
      await store.put(id, next)
      rows = next
    } catch {
      throw new Error('TASK_STORAGE_UNAVAILABLE: 无法保存本轮寻访明细，已停止')
    }
  }
  write.clearPending = async (platform: ScreeningReview['platform'], key?: string) => {
    try {
      rows ??= await store.find<ScreeningReview[]>(id) ?? []
      const next = rows.filter(other => !(other.platform === platform && other.outcome === 'pending'
        && (key === undefined || other.key === key) && !isAccepted(other.platform, other.key)))
      if (next.length === rows.length) return
      await store.put(id, next)
      rows = next
    } catch {
      throw new Error('TASK_STORAGE_UNAVAILABLE: 无法保存本轮寻访明细，已停止')
    }
  }
  return write
}

// Old versions discarded all evidence for skipped people. Only use recorded decisions
// for this exact task and identity. Never infer a name or a score from event order.
const legacyReasons: Record<string, ScreeningOutcome> = {
  final_score_below_minimum: 'low_score', final_evidence_insufficient: 'insufficient',
  final_required_condition_mismatch: 'hard_conflict', final_conditions_mismatch: 'filter_mismatch',
  final_conditions_unknown: 'filter_unknown',
}
async function historicalRows(job: SourcingJob, logger?: DeveloperLog): Promise<ScreeningReview[]> {
  if (!logger || !job.viewedCandidates?.length) return []
  const viewed = new Set(job.viewedCandidates.map(row => row.platform + ':' + row.key))
  const records = new Map<string, ScreeningReview>()
  const log = await logger.read(job.id, 5000).catch(() => null)
  for (const line of log?.lines ?? []) {
    let item
    try { item = JSON.parse(line) } catch { continue }
    const key = item?.candidateKey, platform = item?.platform, identity = platform + ':' + key
    if (item?.taskId !== job.id || !viewed.has(identity)) continue
    let outcome: ScreeningOutcome | undefined
    if (item.event === 'sourcing.candidate_discarded' && Object.hasOwn(legacyReasons, item.reason)) outcome = legacyReasons[item.reason]
    if (item.event === 'sourcing.candidate_abandoned') outcome = 'unreadable'
    if (item.event === 'sourcing.candidate_preflight') {
      if (item.decision === 'skip_conditions') outcome = 'list_mismatch'
      if (item.decision === 'skip_unverified') outcome = 'list_unknown'
    }
    if (item.event === 'sourcing.channel_finished' && item.candidatePending && !records.has(identity)) outcome = 'pending'
    if (!outcome) continue
    const scored = item.event === 'sourcing.candidate_discarded' && Number.isFinite(item.score)
    records.set(identity, { key, platform, name: '', historical: true, outcome,
      ...(scored ? { score: item.score, coverage: item.coverage } : {}) })
  }
  return [...records.values()]
}

function summarizeReason(row: ScreeningReview): string | undefined {
  if (row.reason?.trim()) return row.reason.trim()
  if (row.note?.trim()) return row.note.trim().slice(0, 80)
  const failedList = row.listAssessments?.filter(item => item.state !== 'match')
  if (failedList?.length && (row.outcome === 'list_mismatch' || row.outcome === 'list_unknown')) {
    return failedList.map(item => item.reason).filter(Boolean).join('；').slice(0, 80) || undefined
  }
  const failedFilters = row.filterAssessments?.filter(item => item.state !== 'match')
  if (failedFilters?.length && (row.outcome === 'filter_mismatch' || row.outcome === 'filter_unknown')) {
    return failedFilters.map(item => item.reason).filter(Boolean).join('；').slice(0, 80) || undefined
  }
  if (row.assessments?.length) {
    if (row.outcome === 'qualified') {
      const top = row.assessments.filter(a => a.state === 'match').slice(0, 2).map(a => a.reason).filter(Boolean)
      if (top.length) return top.join('；').slice(0, 80)
    }
    const gaps = row.assessments.filter(a => a.state === 'mismatch' || a.state === 'partial').slice(0, 2).map(a => a.reason).filter(Boolean)
    if (gaps.length) return gaps.join('；').slice(0, 80)
    const anyReason = row.assessments.map(a => a.reason).filter(Boolean)[0]
    if (anyReason) return anyReason.slice(0, 80)
  }
  return undefined
}

export async function screeningReviews(store: Store, job: SourcingJob, logger?: DeveloperLog, key?: string) {
  const saved = await store.find<ScreeningReview[]>(screeningPrefix + job.id)
  const rows = saved ?? await historicalRows(job, logger)
  // Accepted people already have a full assessment. Reuse it without copying the resume.
  const byKey = new Map(rows.map(row => [row.key, row]))
  for (const person of job.candidates) {
    const { key, platform, name, score, coverage, scoring, assessments, listAssessments, filterAssessments } = person
    const outcome = sourcingCandidateQualified(person, sourcingMinimumScore(job)) ? 'qualified'
      : person.verdict === 'unqualified' ? 'hard_conflict' : scoring?.needsReview ? 'insufficient' : 'low_score'
    byKey.set(key, { sourceTab: person.sourceTab ?? byKey.get(key)?.sourceTab, key, platform, name, score, coverage, outcome, scoring, assessments, listAssessments, filterAssessments })
  }
  if (key) {
    const detail = byKey.get(key)
    if (!detail) throw new Error('本轮未找到该人选的评分记录')
    return detail
  }
  return [...byKey.values()].map((row): ScreeningSummary => {
    const { key, name, platform, outcome, score, coverage, historical, sourceTab } = row
    const reason = summarizeReason(row)
    const liveEval = outcome === 'pending' ? getLiveEval(job.id, key) : undefined
    return { key, name, platform, outcome, score, coverage, historical, ...(sourceTab ? { sourceTab } : {}), ...(reason ? { reason } : {}), ...(liveEval ? { liveEval } : {}) }
  })
}
