import { hasGreeted } from '../shared/communication.js'
import { scoreToStars, sourcingCandidateQualified, sourcingMinimumScore } from '../shared/sourcing-score.js'
import type {
  DashboardHeatmapCell,
  DashboardJobOption,
  DashboardPositionRow,
  DashboardPositionTokenSummary,
  DashboardRadarSeries,
  DashboardRange,
  DashboardRejectSlice,
  DashboardRoundBubble,
  DashboardScoreBucket,
  DashboardTokenBucket,
  DashboardTokenModelRow,
  DashboardTokenModuleRow,
  DashboardTokenUsage,
  SourcingDashboardData,
  TokenCounters,
} from '../shared/sourcing-dashboard.js'
import { emptyCounters, type StoredTaskTokenUsage } from './token-usage.js'
import type { ScreeningSummary, SourcingCandidate, SourcingJob } from '../shared/sourcing.js'
import { PLATFORMS, PLATFORM_KEYS, type JobOption, type Platform, type WorkbenchJob } from '../shared/workbench.js'
import { candidateResumeReceipt, type CandidateContact } from './candidate-contact.js'
import { greetingRows } from './greeting-history.js'
import { matchesReceivedResume, type ReceivedResumeRecord } from './received-resume-store.js'
import { candidateCommunication, communicationIndex } from './sourcing-review.js'

const DAY_MS = 24 * 60 * 60 * 1000
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

const PLATFORM_COLORS: Record<Platform, string> = {
  boss: '#06B6D4',
  liepin: '#F59E0B',
  job51: '#3B82F6',
}

const JOB_BUBBLE_PALETTE = ['#7C3AED', '#3B82F6', '#06B6D4', '#10B981', '#F59E0B', '#EC4899']

const SCORE_BUCKET_DEFS: Omit<DashboardScoreBucket, 'count'>[] = [
  { range: '1.0–2.0★', min: 0, max: 47 },
  { range: '2.5★', min: 48, max: 57 },
  { range: '3.0★', min: 58, max: 65 },
  { range: '3.5★', min: 66, max: 73 },
  { range: '4.0★', min: 74, max: 79 },
  { range: '4.5★', min: 80, max: 85 },
  { range: '5.0★', min: 86, max: 100 },
]

const round1 = (value: number) => Math.round(value * 10) / 10
const ratioPct = (num: number, den: number): number | null => (den > 0 ? round1((num / den) * 100) : null)

function parseTime(iso?: string): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

function beijingDateKey(ms: number): string {
  const shifted = new Date(ms + BEIJING_OFFSET_MS)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function beijingDayStartMs(ms: number): number {
  const shifted = new Date(ms + BEIJING_OFFSET_MS)
  const utcDay = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate())
  return utcDay - BEIJING_OFFSET_MS
}

function isWithinWindow(iso: string | undefined, startMs: number | null, endMs: number | null): boolean {
  if (startMs === null && endMs === null) return true
  const ms = parseTime(iso)
  if (ms === null) return false
  if (startMs !== null && ms < startMs) return false
  if (endMs !== null && ms >= endMs) return false
  return true
}

function jobScannedCount(job: SourcingJob, screening?: ScreeningSummary[]): number {
  const viewed = job.viewedCandidates?.length ?? 0
  const candidates = job.candidates?.length ?? 0
  const scanned = Number.isInteger(job.scanned) ? job.scanned! : 0
  const screeningCount = screening?.length ?? 0
  return Math.max(scanned, viewed, candidates, screeningCount)
}

function jobEvaluatedCount(job: SourcingJob, screening?: ScreeningSummary[]): number {
  if (Number.isInteger(job.evaluatedCount) && job.evaluatedCount! >= 0) {
    return Math.max(job.evaluatedCount!, job.candidates?.length ?? 0)
  }
  if (screening?.length) {
    const scored = screening.filter(row =>
      row.outcome === 'qualified'
      || row.outcome === 'low_score'
      || row.outcome === 'core_cutoff'
      || row.outcome === 'hard_conflict'
      || row.outcome === 'insufficient'
      || typeof row.score === 'number',
    ).length
    if (scored > 0) return Math.max(scored, job.candidates?.length ?? 0)
  }
  const skipped = (job.skippedLowScore ?? 0) + (job.skippedHardConditions ?? 0) + (job.skippedUnverified ?? 0)
  return Math.max(job.candidates?.length ?? 0, (job.candidates?.length ?? 0) + skipped)
}

function jobListRejectedCount(job: SourcingJob, scanned: number, evaluated: number, screening?: ScreeningSummary[]): number {
  if (Number.isInteger(job.listRejectedCount) && job.listRejectedCount! >= 0) {
    return job.listRejectedCount!
  }
  if (screening?.length) {
    const count = screening.filter(row => row.outcome === 'list_mismatch' || row.outcome === 'list_unknown' || row.outcome === 'filter_mismatch' || row.outcome === 'filter_unknown').length
    if (count > 0) return count
  }
  if (Number.isInteger(job.skippedByFilters) && job.skippedByFilters! > 0) {
    return job.skippedByFilters!
  }
  return Math.max(0, scanned - evaluated)
}

function candidateHasResume(
  candidate: SourcingCandidate,
  contacts: CandidateContact[],
  resumes: ReceivedResumeRecord[],
): boolean {
  if (candidate.resumeReceived) return true
  if (candidate.resumeAttachments?.length) return true
  if (candidateResumeReceipt(candidate, contacts).resumeReceived) return true
  return resumes.some(row => matchesReceivedResume(candidate, row))
}

function candidateIsGreeted(
  candidate: SourcingCandidate,
  communications: ReturnType<typeof communicationIndex>,
  job: SourcingJob,
): boolean {
  if (candidate.communication === 'recorded') return true
  if (candidateCommunication(candidate, communications) === 'recorded') return true
  return (job.greetings ?? []).some(row => row.candidateKey === candidate.key && hasGreeted(row))
}

function normalizePlatformList(job: SourcingJob): Platform[] {
  const platforms = (job.platforms?.length ? job.platforms : [job.platform]).filter((item): item is Platform => PLATFORM_KEYS.includes(item))
  return platforms.length ? [...new Set(platforms)] : ['boss']
}

function jobDisplayName(job: SourcingJob, catalog: Map<string, JobOption>): string {
  const fromCatalog = catalog.get(job.jobId)
  return job.position?.name || fromCatalog?.name || job.jobName || job.platformJobName || job.jobId
}

function buildHeatmap(sourcingJobs: SourcingJob[], screenings: Map<string, ScreeningSummary[]>, nowMs: number) {
  const days = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']
  const weeks = ['4周前', '3周前', '2周前', '本周']
  const todayStart = beijingDayStartMs(nowMs)
  const shiftedToday = new Date(todayStart + BEIJING_OFFSET_MS)
  const mondayOffset = (shiftedToday.getUTCDay() + 6) % 7
  const currentWeekMonday = todayStart - mondayOffset * DAY_MS
  const gridStart = currentWeekMonday - 21 * DAY_MS

  const byDate = new Map<string, { rounds: number; scanned: number }>()
  for (const job of sourcingJobs) {
    const ms = parseTime(job.createdAt)
    if (ms === null || ms < gridStart || ms >= currentWeekMonday + 7 * DAY_MS) continue
    const key = beijingDateKey(ms)
    const prev = byDate.get(key) ?? { rounds: 0, scanned: 0 }
    prev.rounds += 1
    prev.scanned += jobScannedCount(job, screenings.get(job.id))
    byDate.set(key, prev)
  }

  const cells: DashboardHeatmapCell[] = []
  for (let weekIndex = 0; weekIndex < 4; weekIndex++) {
    for (let dayIndex = 0; dayIndex < 7; dayIndex++) {
      const cellMs = gridStart + (weekIndex * 7 + dayIndex) * DAY_MS
      const date = beijingDateKey(cellMs)
      const stat = byDate.get(date) ?? { rounds: 0, scanned: 0 }
      cells.push({ weekIndex, dayIndex, date, rounds: stat.rounds, scanned: stat.scanned })
    }
  }
  return { weeks, days, cells }
}

function addCounters(target: TokenCounters, source: TokenCounters) {
  target.inputTokens += source.inputTokens
  target.cacheReadTokens += source.cacheReadTokens
  target.cacheWriteTokens += source.cacheWriteTokens
  target.outputTokens += source.outputTokens
  target.reasoningTokens += source.reasoningTokens
  target.turns += source.turns
  target.missingUsageTurns += source.missingUsageTurns
}

function billedInput(c: TokenCounters): number {
  return c.inputTokens + c.cacheReadTokens + c.cacheWriteTokens
}

function totalTokensOf(c: TokenCounters): number {
  return billedInput(c) + c.outputTokens
}

function buildTokenUsageSummary(
  tasks: Pick<WorkbenchJob, 'id' | 'platform' | 'createdAt'>[],
  tokenUsages: Map<string, StoredTaskTokenUsage>,
): DashboardTokenUsage {
  const totals = emptyCounters()
  const byDayMap = new Map<string, DashboardTokenBucket>()
  const byPlatformMap = new Map<string, DashboardTokenBucket>()
  const byModelMap = new Map<string, TokenCounters>()
  const byModuleMap = new Map<string, { totalTokens: number; turns: number; missingUsageTurns: number }>()

  for (const task of tasks) {
    const usage = tokenUsages.get(task.id)
    if (!usage) continue
    addCounters(totals, usage)

    const ms = parseTime(task.createdAt) ?? parseTime(usage.updatedAt)
    if (ms !== null) {
      const fullDate = beijingDateKey(ms)
      const shortDate = fullDate.slice(5)
      const dayBucket = byDayMap.get(fullDate) ?? { key: fullDate, label: shortDate, ...emptyCounters() }
      addCounters(dayBucket, usage)
      byDayMap.set(fullDate, dayBucket)
    }

    const platformKey = PLATFORM_KEYS.includes(task.platform) ? task.platform : (PLATFORM_KEYS.includes(usage.platform as Platform) ? (usage.platform as Platform) : 'boss')
    const platformBucket = byPlatformMap.get(platformKey) ?? { key: platformKey, label: PLATFORMS[platformKey].label, ...emptyCounters() }
    addCounters(platformBucket, usage)
    byPlatformMap.set(platformKey, platformBucket)

    for (const [model, counters] of Object.entries(usage.byModel ?? {})) {
      const target = byModelMap.get(model) ?? emptyCounters()
      addCounters(target, counters)
      byModelMap.set(model, target)
    }

    for (const [mod, stats] of Object.entries(usage.byModule ?? {})) {
      const target = byModuleMap.get(mod) ?? { totalTokens: 0, turns: 0, missingUsageTurns: 0 }
      target.totalTokens += stats.totalTokens
      target.turns += stats.turns
      target.missingUsageTurns += stats.missingUsageTurns
      byModuleMap.set(mod, target)
    }
  }

  const byDay = [...byDayMap.values()].sort((a, b) => a.key.localeCompare(b.key))
  const byPlatform = [...byPlatformMap.values()].sort((a, b) => totalTokensOf(b) - totalTokensOf(a))
  const byModel: DashboardTokenModelRow[] = [...byModelMap.entries()]
    .map(([model, c]) => {
      const bi = billedInput(c)
      return {
        model,
        ...c,
        billedInputTokens: bi,
        totalTokens: bi + c.outputTokens,
        cacheRate: ratioPct(c.cacheReadTokens, bi),
      }
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)
  const byModule: DashboardTokenModuleRow[] = [...byModuleMap.entries()]
    .map(([module, s]) => ({ module, ...s }))
    .sort((a, b) => b.totalTokens - a.totalTokens)

  const totalBilled = billedInput(totals)
  return {
    ...totals,
    billedInputTokens: totalBilled,
    totalTokens: totalBilled + totals.outputTokens,
    cacheRate: ratioPct(totals.cacheReadTokens, totalBilled),
    byDay,
    byPlatform,
    byModel,
    byModule,
  }
}

export function buildSourcingDashboard(input: {
  tasks: WorkbenchJob[]
  contacts?: CandidateContact[]
  resumes?: ReceivedResumeRecord[]
  screenings?: Map<string, ScreeningSummary[]>
  tokenUsages?: Map<string, StoredTaskTokenUsage>
  jobOptions?: JobOption[]
  range?: DashboardRange
  jobId?: string
  now?: Date
}): SourcingDashboardData {
  const range: DashboardRange = input.range ?? '7d'
  const requestedJobId = input.jobId && input.jobId !== 'all' ? input.jobId : 'all'
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const contacts = input.contacts ?? []
  const resumes = input.resumes ?? []
  const screenings = input.screenings ?? new Map<string, ScreeningSummary[]>()
  const tokenUsages = input.tokenUsages ?? new Map<string, StoredTaskTokenUsage>()
  const catalog = new Map((input.jobOptions ?? []).map(opt => [opt.id, opt]))

  const allActiveTasks = input.tasks.filter(task => !task.talentCleared)
  const allSourcingJobs = allActiveTasks
    .filter((task): task is SourcingJob => task.kind === 'talent_sourcing')
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))

  const windowDays = range === '7d' ? 7 : range === '30d' ? 30 : null
  const todayEnd = beijingDayStartMs(nowMs) + DAY_MS
  const windowStart = windowDays !== null ? todayEnd - windowDays * DAY_MS : null
  const prevWindowStart = windowDays !== null && windowStart !== null ? windowStart - windowDays * DAY_MS : null

  const rangeTasks = allActiveTasks.filter(task => isWithinWindow(task.createdAt, windowStart, null))
  const rangeSourcingAllJobs = allSourcingJobs.filter(job => isWithinWindow(job.createdAt, windowStart, null))

  // Build job dropdown options from all sourcing runs (plus current range round count)
  const jobMap = new Map<string, DashboardJobOption>()
  for (const job of allSourcingJobs) {
    const existing = jobMap.get(job.jobId)
    const fromCatalog = catalog.get(job.jobId)
    if (!existing) {
      jobMap.set(job.jobId, {
        id: job.jobId,
        name: jobDisplayName(job, catalog),
        department: job.position?.department || fromCatalog?.department || '',
        city: job.position?.city || fromCatalog?.city || '',
        roundCount: 0,
      })
    }
  }
  for (const job of rangeSourcingAllJobs) {
    const entry = jobMap.get(job.jobId)
    if (entry) entry.roundCount += 1
  }
  const jobOptions = [...jobMap.values()].sort((a, b) => b.roundCount - a.roundCount || a.name.localeCompare(b.name, 'zh-CN'))

  const effectiveJobId = requestedJobId !== 'all' && jobMap.has(requestedJobId) ? requestedJobId : 'all'
  const selectedSourcingJobs = effectiveJobId === 'all'
    ? rangeSourcingAllJobs
    : rangeSourcingAllJobs.filter(job => job.jobId === effectiveJobId)
  const selectedTasks = effectiveJobId === 'all'
    ? rangeTasks
    : rangeTasks.filter(task => task.jobId === effectiveJobId)
  // 简历同步和登录检测独立于寻聘轮次，计入用量，不增加寻聘次数。
  const usageTasks: Pick<WorkbenchJob, 'id' | 'jobId' | 'platform' | 'createdAt'>[] = [...selectedTasks]
  for (const usage of tokenUsages.values()) {
    if ((!usage.syncJobId && !usage.loginCheck) || !isWithinWindow(usage.updatedAt, windowStart, null)) continue
    if (effectiveJobId !== 'all' && usage.syncJobId !== effectiveJobId) continue
    if (PLATFORM_KEYS.includes(usage.platform as Platform)) {
      usageTasks.push({ id: usage.taskId, jobId: usage.syncJobId, platform: usage.platform as Platform, createdAt: usage.updatedAt })
    }
  }
  const selectedImports = input.tasks.filter(task =>
    task.kind === 'resume_import'
    && isWithinWindow(task.createdAt, windowStart, null)
    && (effectiveJobId === 'all' || task.jobId === effectiveJobId),
  )

  const prevSourcingJobs = prevWindowStart !== null
    ? allSourcingJobs.filter(job =>
      isWithinWindow(job.createdAt, prevWindowStart, windowStart)
      && (effectiveJobId === 'all' || job.jobId === effectiveJobId))
    : []

  const communications = communicationIndex(allActiveTasks, contacts)

  // Core aggregates
  let viewed = 0
  let evaluated = 0
  let listRejected = 0
  let qualified = 0
  let greeted = 0
  let autoGreeted = 0
  let resumeCount = 0
  let finishedRounds = 0
  let completedRounds = 0
  const qualifiedScores: number[] = []

  // Score buckets (from all scored candidates / screening summaries)
  const scoreBuckets: DashboardScoreBucket[] = SCORE_BUCKET_DEFS.map(def => ({ ...def, count: 0 }))
  const pushScore = (score: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(score)))
    const bucket = scoreBuckets.find(b => clamped >= b.min && clamped <= b.max)
    if (bucket) bucket.count += 1
  }

  // Screening outcome counters
  const rejectCounts = {
    list_mismatch: 0,
    core_cutoff: 0,
    low_score: 0,
    hard_conflict: 0,
    insufficient: 0,
    unreadable: 0,
  }

  // Platform stats for radar chart
  const platformStats = new Map<Platform, {
    viewed: number
    evaluated: number
    qualified: number
    greeted: number
    resumes: number
    imported: number
    scores: number[]
  }>()
  const ensurePlatform = (platform: Platform) => {
    let entry = platformStats.get(platform)
    if (!entry) {
      entry = { viewed: 0, evaluated: 0, qualified: 0, greeted: 0, resumes: 0, imported: 0, scores: [] }
      platformStats.set(platform, entry)
    }
    return entry
  }

  // Job bubble color mapping
  const jobColorIndex = new Map<string, string>()
  const colorOfJob = (id: string) => {
    let color = jobColorIndex.get(id)
    if (!color) {
      color = JOB_BUBBLE_PALETTE[jobColorIndex.size % JOB_BUBBLE_PALETTE.length]
      jobColorIndex.set(id, color)
    }
    return color
  }

  const roundBubbles: DashboardRoundBubble[] = []
  const roundCounterByJob = new Map<string, number>()

  for (const job of selectedSourcingJobs) {
    const screening = screenings.get(job.id)
    const minScore = sourcingMinimumScore(job)
    const scanned = jobScannedCount(job, screening)
    const evalCount = jobEvaluatedCount(job, screening)
    const listRej = jobListRejectedCount(job, scanned, evalCount, screening)

    viewed += scanned
    evaluated += evalCount
    listRejected += listRej

    if (['completed', 'stopped', 'failed', 'unknown'].includes(job.status)) {
      finishedRounds += 1
      if (job.status === 'completed') completedRounds += 1
    }

    const candidates = job.candidates ?? []
    const qualifiedList = candidates.filter(person => sourcingCandidateQualified(person, minScore))
    qualified += qualifiedList.length

    let roundResumes = 0
    for (const person of qualifiedList) {
      qualifiedScores.push(person.score)
      const isGreeted = candidateIsGreeted(person, communications, job)
      if (isGreeted) greeted += 1
      const hasRes = candidateHasResume(person, contacts, resumes)
      if (hasRes) {
        resumeCount += 1
        roundResumes += 1
      }
      const pStat = ensurePlatform(person.platform)
      pStat.qualified += 1
      pStat.scores.push(person.score)
      if (isGreeted) pStat.greeted += 1
      if (hasRes) pStat.resumes += 1
    }

    // Auto-greet count from sourcing job greetings array
    const autoCount = (job.greetings ?? []).filter(hasGreeted).length
    autoGreeted += autoCount

    // Score distribution + reject outcomes
    const seenScoredKeys = new Set<string>()
    for (const person of candidates) {
      seenScoredKeys.add(`${person.platform}:${person.key}`)
      pushScore(person.score)
    }
    if (screening?.length) {
      for (const row of screening) {
        const key = `${row.platform}:${row.key}`
        if (typeof row.score === 'number' && !seenScoredKeys.has(key)) {
          seenScoredKeys.add(key)
          pushScore(row.score)
        }
        if (row.outcome === 'list_mismatch' || row.outcome === 'list_unknown' || row.outcome === 'filter_mismatch' || row.outcome === 'filter_unknown') {
          rejectCounts.list_mismatch += 1
        } else if (row.outcome === 'core_cutoff') {
          rejectCounts.core_cutoff += 1
        } else if (row.outcome === 'low_score') {
          rejectCounts.low_score += 1
        } else if (row.outcome === 'hard_conflict') {
          rejectCounts.hard_conflict += 1
        } else if (row.outcome === 'insufficient') {
          rejectCounts.insufficient += 1
        } else if (row.outcome === 'unreadable' || row.outcome === 'assessment_timeout' || row.outcome === 'assessment_failed') {
          rejectCounts.unreadable += 1
        }
      }
    } else {
      // Fallback for legacy rounds without screening-* files
      rejectCounts.list_mismatch += listRej
      rejectCounts.low_score += job.skippedLowScore ?? 0
      rejectCounts.hard_conflict += job.skippedHardConditions ?? 0
      rejectCounts.insufficient += job.skippedUnverified ?? 0
      for (const person of candidates) {
        if (sourcingCandidateQualified(person, minScore)) continue
        if (person.verdict === 'unqualified') rejectCounts.hard_conflict += 1
        else if (person.scoring?.needsReview) rejectCounts.insufficient += 1
        else rejectCounts.low_score += 1
      }
    }

    // Platform viewed distribution
    const platforms = normalizePlatformList(job)
    if (job.viewedCandidates?.length) {
      for (const person of job.viewedCandidates) {
        if (PLATFORM_KEYS.includes(person.platform)) ensurePlatform(person.platform).viewed += 1
      }
    } else if (platforms.length === 1) {
      ensurePlatform(platforms[0]).viewed += scanned
    } else {
      const perPlatform = Math.round(scanned / platforms.length)
      for (const platform of platforms) ensurePlatform(platform).viewed += perPlatform
    }
    if (screening?.length) {
      for (const row of screening) {
        if (PLATFORM_KEYS.includes(row.platform) && (row.outcome === 'qualified' || row.outcome === 'low_score' || row.outcome === 'core_cutoff' || row.outcome === 'hard_conflict' || row.outcome === 'insufficient' || typeof row.score === 'number')) {
          ensurePlatform(row.platform).evaluated += 1
        }
      }
    } else if (platforms.length === 1) {
      ensurePlatform(platforms[0]).evaluated += evalCount
    } else {
      const perPlatformEval = Math.round(evalCount / platforms.length)
      for (const platform of platforms) ensurePlatform(platform).evaluated += perPlatformEval
    }

    // Round bubble (cap to 16 recent rounds)
    if (roundBubbles.length < 16 && scanned > 0) {
      const countForJob = (roundCounterByJob.get(job.jobId) ?? 0) + 1
      roundCounterByJob.set(job.jobId, countForJob)
      const shortName = jobDisplayName(job, catalog).slice(0, 8)
      const qualRate = evalCount > 0 ? round1((qualifiedList.length / evalCount) * 100) : round1((qualifiedList.length / Math.max(1, scanned)) * 100)
      roundBubbles.push({
        id: job.id,
        label: `${shortName} #${countForJob}`,
        jobId: job.jobId,
        jobName: jobDisplayName(job, catalog),
        platform: platforms[0],
        color: colorOfJob(job.jobId),
        scanned,
        evaluated: evalCount,
        qualified: qualifiedList.length,
        qualRate,
        resumes: roundResumes,
        createdAt: job.createdAt,
      })
    }
  }

  // Standalone greeting jobs in range (not already counted in autoGreeted)
  for (const task of selectedTasks) {
    if (task.kind === 'greeting') {
      const rows = greetingRows([task]).filter(hasGreeted)
      greeted += rows.length
      if (PLATFORM_KEYS.includes(task.platform)) ensurePlatform(task.platform).greeted += rows.length
    }
  }
  // Ensure greeted is never less than autoGreeted
  greeted = Math.max(greeted, autoGreeted)

  // Resume imports in range
  let imported = 0
  for (const task of selectedImports) {
    const succeeded = task.results.filter(row => row.stage === 'succeeded').length
    imported += succeeded
    if (PLATFORM_KEYS.includes(task.platform)) ensurePlatform(task.platform).imported += succeeded
  }
  // Also count uploaded attachments recorded on candidates if no separate import task existed
  const attachmentUploads = selectedSourcingJobs
    .flatMap(job => job.candidates ?? [])
    .flatMap(c => c.resumeAttachments ?? [])
    .filter(att => Boolean(att.uploadedAt)).length
  if (imported === 0 && attachmentUploads > 0) imported = attachmentUploads

  // Previous window viewed for period-over-period delta
  const prevViewed = prevSourcingJobs.reduce((sum, job) => sum + jobScannedCount(job, screenings.get(job.id)), 0)
  const viewedDeltaPct = prevViewed > 0 ? round1(((viewed - prevViewed) / prevViewed) * 100) : null

  // Estimated saved hours: 15s/viewed + 120s/evaluated + 90s/(greeted + imported)
  const savedSeconds = viewed * 15 + evaluated * 120 + (greeted + imported) * 90
  const savedHours = round1(savedSeconds / 3600)
  const avgScore = qualifiedScores.length
    ? round1(qualifiedScores.reduce((sum, s) => sum + s, 0) / qualifiedScores.length)
    : null
  const successRate = ratioPct(completedRounds, finishedRounds)

  // Reject nested donut data
  const listInterceptTotal = rejectCounts.list_mismatch
  const deepEvalRejectTotal = rejectCounts.core_cutoff + rejectCounts.low_score + rejectCounts.hard_conflict + rejectCounts.insufficient + rejectCounts.unreadable
  const rejectInner: DashboardRejectSlice[] = [
    { key: 'list', name: '列表初筛直接拦截', count: listInterceptTotal, color: '#3B82F6' },
    { key: 'deep', name: 'AI 评估未达标/异常', count: deepEvalRejectTotal, color: '#7C3AED' },
  ]
  const rejectOuter: DashboardRejectSlice[] = [
    { key: 'list_mismatch', name: '基础条件不符', count: rejectCounts.list_mismatch, color: '#60A5FA', desc: '学历/年限/城市不符，直接跳过精读' },
    { key: 'low_score', name: '低于星级门槛', count: rejectCounts.low_score, color: '#7C3AED', desc: 'AI 评级未达本轮最低星级' },
    { key: 'core_cutoff', name: '核心熔断快筛', count: rejectCounts.core_cutoff, color: '#F97316', desc: '核心大项明显不达标，已提前跳过次要项' },
    { key: 'hard_conflict', name: '硬性条件冲突', count: rejectCounts.hard_conflict, color: '#F43F5E', desc: '触发必备项冲突' },
    { key: 'insufficient', name: '简历信息不足', count: rejectCounts.insufficient, color: '#F59E0B', desc: '核心维度证据覆盖不足' },
    { key: 'unreadable', name: '不可读 / 超时', count: rejectCounts.unreadable, color: '#94A3B8', desc: '页面异常或模型超时' },
  ]

  // 5D Radar Series across active platforms
  const activePlatforms = PLATFORM_KEYS.filter(p => {
    const st = platformStats.get(p)
    return st && (st.viewed > 0 || st.qualified > 0 || st.resumes > 0 || st.imported > 0)
  })
  const maxPlatformViewed = Math.max(...activePlatforms.map(p => platformStats.get(p)!.viewed), 1)
  const radarSeries: DashboardRadarSeries[] = activePlatforms.map(p => {
    const st = platformStats.get(p)!
    const qualRate = st.evaluated > 0 ? round1((st.qualified / st.evaluated) * 100) : ratioPct(st.qualified, st.viewed) ?? 0
    const pAvg = st.scores.length ? round1(st.scores.reduce((a, b) => a + b, 0) / st.scores.length) : 0
    const replyRate = ratioPct(st.resumes, st.greeted) ?? 0
    const impRate = ratioPct(st.imported, st.resumes) ?? 0
    const supplyNorm = Math.min(100, Math.round((st.viewed / maxPlatformViewed) * 95))
    const qualNorm = Math.min(100, Math.round(qualRate * 2))
    const avgNorm = Math.min(100, Math.round(pAvg))
    const replyNorm = Math.min(100, Math.round(replyRate * 2))
    const impNorm = Math.min(100, Math.round(impRate))
    return {
      id: p,
      name: PLATFORMS[p].label,
      color: PLATFORM_COLORS[p],
      values: [supplyNorm, qualNorm, avgNorm, replyNorm, impNorm],
      raw: [
        `${st.viewed}人`,
        `${qualRate}%`,
        pAvg > 0 ? `${scoreToStars(pAvg).toFixed(1)}★` : '—',
        `${replyRate}%`,
        `${impRate}%`,
      ],
      viewed: st.viewed,
      qualified: st.qualified,
      resumes: st.resumes,
      imported: st.imported,
    }
  }).sort((a, b) => b.viewed - a.viewed || b.qualified - a.qualified)

  // Position ranking table (always shows all positions with sourcing runs in selected range for cross-filtering!)
  const posGroup = new Map<string, {
    id: string
    name: string
    department: string
    city: string
    platforms: Set<Platform>
    viewed: number
    qualified: number
    greeted: number
    resumes: number
    imported: number
    scores: number[]
    threshold: number
  }>()

  for (const job of rangeSourcingAllJobs) {
    const fromCatalog = catalog.get(job.jobId)
    let entry = posGroup.get(job.jobId)
    if (!entry) {
      entry = {
        id: job.jobId,
        name: jobDisplayName(job, catalog),
        department: job.position?.department || fromCatalog?.department || '',
        city: job.position?.city || fromCatalog?.city || '',
        platforms: new Set<Platform>(),
        viewed: 0,
        qualified: 0,
        greeted: 0,
        resumes: 0,
        imported: 0,
        scores: [],
        threshold: sourcingMinimumScore(job),
      }
      posGroup.set(job.jobId, entry)
    }
    for (const p of normalizePlatformList(job)) entry.platforms.add(p)
    const minScore = sourcingMinimumScore(job)
    entry.viewed += jobScannedCount(job, screenings.get(job.id))
    const qList = (job.candidates ?? []).filter(person => sourcingCandidateQualified(person, minScore))
    entry.qualified += qList.length
    for (const person of qList) {
      entry.scores.push(person.score)
      if (candidateIsGreeted(person, communications, job)) entry.greeted += 1
      if (candidateHasResume(person, contacts, resumes)) entry.resumes += 1
    }
    entry.greeted = Math.max(entry.greeted, (job.greetings ?? []).filter(hasGreeted).length)
  }

  for (const task of input.tasks) {
    if (task.kind === 'resume_import' && task.jobId && isWithinWindow(task.createdAt, windowStart, null)) {
      const entry = posGroup.get(task.jobId)
      if (entry) entry.imported += task.results.filter(row => row.stage === 'succeeded').length
    }
  }

  const posTokenMap = new Map<string, { counters: TokenCounters; byModule: Map<string, { totalTokens: number; turns: number; missingUsageTurns: number }> }>()
  for (const task of usageTasks) {
    if (!task.jobId) continue
    const usage = tokenUsages.get(task.id)
    if (!usage) continue
    let entry = posTokenMap.get(task.jobId)
    if (!entry) {
      entry = { counters: emptyCounters(), byModule: new Map() }
      posTokenMap.set(task.jobId, entry)
    }
    addCounters(entry.counters, usage)
    for (const [mod, stats] of Object.entries(usage.byModule ?? {})) {
      const target = entry.byModule.get(mod) ?? { totalTokens: 0, turns: 0, missingUsageTurns: 0 }
      target.totalTokens += stats.totalTokens
      target.turns += stats.turns
      target.missingUsageTurns += stats.missingUsageTurns
      entry.byModule.set(mod, target)
    }
  }

  const positions: DashboardPositionRow[] = [...posGroup.values()]
    .map(p => {
      const tok = posTokenMap.get(p.id)
      const tokens: DashboardPositionTokenSummary | undefined = tok ? (() => {
        const bi = billedInput(tok.counters)
        return {
          totalTokens: bi + tok.counters.outputTokens,
          billedInputTokens: bi,
          inputTokens: tok.counters.inputTokens,
          cacheReadTokens: tok.counters.cacheReadTokens,
          cacheWriteTokens: tok.counters.cacheWriteTokens,
          outputTokens: tok.counters.outputTokens,
          reasoningTokens: tok.counters.reasoningTokens,
          cacheRate: ratioPct(tok.counters.cacheReadTokens, bi),
          turns: tok.counters.turns,
          missingUsageTurns: tok.counters.missingUsageTurns,
          byModule: [...tok.byModule.entries()].map(([module, s]) => ({ module, ...s })).sort((a, b) => b.totalTokens - a.totalTokens),
        }
      })() : undefined
      return {
        id: p.id,
        name: p.name,
        department: p.department,
        city: p.city,
        platforms: [...p.platforms],
        viewed: p.viewed,
        qualified: p.qualified,
        greeted: p.greeted,
        resumes: p.resumes,
        imported: p.imported,
        avgScore: p.scores.length ? round1(p.scores.reduce((a, b) => a + b, 0) / p.scores.length) : null,
        threshold: p.threshold,
        replyRate: ratioPct(p.resumes, p.greeted),
        ...(tokens ? { tokens } : {}),
      }
    })
    .sort((a, b) => b.viewed - a.viewed || b.qualified - a.qualified)

  const heatmapSource = effectiveJobId === 'all'
    ? allSourcingJobs
    : allSourcingJobs.filter(job => job.jobId === effectiveJobId)

  return {
    range,
    jobId: effectiveJobId,
    jobTitle: effectiveJobId === 'all'
      ? `全部寻聘职位（${jobOptions.length} 个）`
      : (jobMap.get(effectiveJobId)?.name ?? effectiveJobId),
    generatedAt: now.toISOString(),
    jobOptions,
    roi: {
      savedHours,
      imported,
      rounds: selectedSourcingJobs.length,
      autoGreeted,
      avgScore,
      successRate,
    },
    kpis: {
      viewed,
      viewedDeltaPct,
      evaluated,
      listRejected,
      listFilterSavedPct: ratioPct(listRejected, viewed),
      qualified,
      qualifiedRate: ratioPct(qualified, evaluated),
      greeted,
      greetRate: ratioPct(greeted, qualified),
      autoGreeted,
      autoGreetRate: ratioPct(autoGreeted, greeted),
      resumes: resumeCount,
      resumeRate: ratioPct(resumeCount, greeted),
      imported,
      importRate: ratioPct(imported, resumeCount),
    },
    roundBubbles,
    heatmap: buildHeatmap(heatmapSource, screenings, nowMs),
    scoreBuckets,
    rejectInner,
    rejectOuter,
    radarAxes: ['供给规模', 'AI 达标率', '达标均星', '回复收简历', '入库完成率'],
    radarSeries,
    positions,
    tokenUsage: buildTokenUsageSummary(usageTasks, tokenUsages),
  }
}
