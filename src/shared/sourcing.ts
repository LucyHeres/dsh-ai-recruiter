import type { Platform, WorkbenchJob, TaskResult, JobOption, PublishedChannel, PlatformCandidateIdentity } from './workbench.js'

export interface SourcingPosition {
  id: string; name: string; department: string; city: string; description: string; descriptionHtml?: string; fetchedAt: string
  /** Separate display content; description retains the complete source used for scoring. */
  jobDescription?: { text: string; html: string }
  basicRequirements?: { education?: string; experience?: string; city?: string; salary?: string }
  searchFields?: SourcingSearchFilters
  /** Current main-system job channel associations, never inferred from past tasks. */
  platforms?: Platform[]
  publishedChannels?: PublishedChannel[]
  /** Last edited settings, scoped to this position in the local workbench. */
  settings?: import('./sourcing-settings.js').SourcingSettings
  /** Current assessment model's declared thinking capability (honest UI hint). */
  assessmentModelInfo?: { model: string; supportsThinkingOff: boolean; lowestEffort?: string; availableEfforts?: string[] }
}
export interface SourcingSearchFilters { city?: string; experience?: string; education?: string }
export type SourcingRubricVersion = 2 | 3 | 4 | 5
export interface SourcingCriterion {
  id: string; label: string; quote: string; must: boolean; weight: number
  /** Absent on historical rubrics, which retain their original scoring. */
  guide?: { full: string; half: string; zero: string }
  tier?: 'must' | 'core' | 'bonus' | 'verify'
}
export interface SourcingSupplementCoverage { quote: string; criterionIds: string[]; listFields: SourcingListField[]; reason?: string }
export type SourcingListField = 'age' | 'education' | 'experience' | 'city' | 'company' | 'salary'
export interface SourcingListCriterion { field: SourcingListField; requirement: string; quote: string }
export interface SourcingListAssessment { field: SourcingListField; state: 'match' | 'mismatch' | 'unknown'; quote: string; reason: string }
export interface SourcingRequirements {
  keyword: string; criteria: SourcingCriterion[]
  rubricVersion?: SourcingRubricVersion
  supplementCoverage?: SourcingSupplementCoverage[]
  /** Host-resolved basic conditions, shared by extraction, preview and detail. */
  basicFilters?: SourcingSearchFilters
  /** Absent on historical runs; new runs must explicitly define their list conditions, including an empty set. */
  listCriteria?: SourcingListCriterion[]
}
export interface SourcingAssessment {
  criterionId: string; state: 'match' | 'partial' | 'mismatch' | 'unknown'; quote: string; reason: string
  points?: number
  partialLevel?: 'limited' | 'moderate' | 'substantial'
  evidenceKind?: 'direct' | 'inferred'; confidence?: 'high' | 'medium' | 'low'
  evidenceQuotes?: string[]; verificationQuestion?: string
}
export interface SourcingScoring { version: SourcingRubricVersion; baseScore: number; bonusScore: number; assessedWeight: number; needsReview: boolean }
export interface CandidateHistorySummary {
  organization: string; description?: string; period?: string
}
export interface CandidateListProfile {
  age?: string
  expectation?: { city?: string; role?: string }
  work: CandidateHistorySummary[]
  education: CandidateHistorySummary[]
}
export type SourcingFeed = '推荐' | '精选' | '最新'
export type BossFeed = SourcingFeed
export type LiepinFeed = '推荐' | '最新'
export interface SourcingCandidate {
  sourceTab?: SourcingFeed
  key: string; name: string; platform: Platform; profileUrl: string; sourceUrl: string; collectedAt: string
  /** Verified previous text-key formats, excluding mutable UI contact state. */
  identityAliases?: string[]
  platformIdentity?: PlatformCandidateIdentity
  communication?: import('./communication.js').CommunicationState
  resumeReceived?: boolean
  /** First observed platform receipt time; not the candidate's send time. */
  resumeReceivedAt?: string
  resumeAttachments?: ReceivedResumeAttachment[]
  /** Bounded display excerpts from this person's observed list card/resume. */
  listProfile?: CandidateListProfile
  scope: 'summary' | 'online'; fields: { label: string; value: string }[]; resumeText: string
  resumeEvidence?: { kind: 'visual'; imageHashes: string[]; pages: number }
  resumeTruncated?: boolean
  assessments: SourcingAssessment[]; filterAssessments?: { field: 'city' | 'education' | 'experience'; state: 'match' | 'mismatch' | 'unknown'; quote: string; reason: string }[]; score: number; coverage: number
  verdict: 'recommended' | 'review' | 'unqualified'; analysis: string; scoring?: SourcingScoring
  listAssessments?: SourcingListAssessment[]
}
export interface SourcingJob extends WorkbenchJob {
  clearedCandidateCount?: number
  kind: 'talent_sourcing'; jobId: string; position?: SourcingPosition; supplement: string
  jobDescription?: string
  platforms: Platform[]; sourceMode?: 'recommend' | 'search'; requirements?: SourcingRequirements; requirementVersion?: string
  limitScope?: 'per_platform'; searchFilters?: SourcingSearchFilters
  minimumScore?: number; autoGreet?: boolean; deepThinking?: boolean; greetings?: SourcingGreeting[]; scanned?: number; skippedLowScore?: number; skippedByFilters?: number; skippedUnverified?: number
  /** Absent on historical executions: never infer completed evaluations from scans. */
  evaluatedCount?: number; listRejectedCount?: number; skippedHardConditions?: number
  platformJobs?: Partial<Record<Platform, { id: string; name: string }[]>>
  candidates: SourcingCandidate[]
  /** Verified identities read during list screening, including rejected candidates. */
  viewedCandidates?: Pick<SourcingCandidate, 'key' | 'platform' | 'identityAliases' | 'platformIdentity'>[]
  channels: { platform: Platform; startedAt?: string; screeningStarted?: boolean; errorSummary?: string; status: 'queued' | 'running' | 'completed' | 'stopped' | 'failed'; detail: string; candidateCount?: number; limit?: number }[]
}

export interface SourcingRound {
  id: string; jobId: string; number: number; createdAt: string; updatedAt: string
  status: SourcingJob['status']; limit: number; candidateCount: number
}
export type SourcingRun = Pick<SourcingJob, 'id' | 'jobId' | 'status' | 'phase' | 'createdAt' | 'updatedAt' | 'limit' | 'limitScope' | 'platforms' | 'sourceMode' | 'searchFilters' | 'detail' | 'channels' | 'position' | 'requirements' | 'supplement' | 'minimumScore' | 'autoGreet' | 'deepThinking' | 'greetings' | 'scanned' | 'evaluatedCount' | 'listRejectedCount' | 'skippedHardConditions' | 'skippedLowScore' | 'skippedByFilters' | 'skippedUnverified' | 'events'> & { candidateCount: number }
/** Lists carry identity/score metadata only; a selected evaluation loads its own evidence. */
export type SourcingResultCandidate = Pick<SourcingCandidate, 'key' | 'name' | 'platform' | 'sourceTab' | 'fields' | 'score' | 'coverage' | 'collectedAt' | 'communication' | 'resumeReceived' | 'resumeReceivedAt' | 'resumeAttachments' | 'scoring' | 'listProfile'> & {
  minimumScore?: number; resultKey: string; roundId: string; roundNumber: number; roundCreatedAt: string
}
export interface SourcingResults {
  jobId: string; roundId: string; rounds: SourcingRound[]; candidates: SourcingResultCandidate[]; current?: SourcingRun
}
export interface SourcingCandidateDetail {
  jobId: string; roundId: string; candidate: SourcingCandidate; position?: SourcingPosition; requirements?: SourcingRequirements; supplement: string
}

export interface CommunicationSyncResult {
  checked: number; matched: number; updated: number
  /** Newly persisted attachments only. Status-only platforms report receipts separately. */
  newResumes: number
  platforms: { platform: Platform; matched: number; newResumes?: number; newReceipts?: number; checked?: number; unresolvedRows?: number; detail: string; status?: 'completed' | 'partial' | 'failed'; scanned?: number; unidentified?: number }[]
}

export interface ReceivedResumeAttachment {
  id: string
  fileName: string
  receivedAt?: string
  uploadedAt?: string
  uploadError?: string
  uploadStopped?: boolean
}
export interface ResumeDownloadChunk {
  downloadId: string
  fileName: string; mimeType: string; totalSize: number; offset: number; base64: string; eof: boolean
}
export interface ResumeStorageUsage { fileCount: number; bytes: number }
export type DataGroup = 'tasks' | 'talents'
export interface DataStorageUsage { tasks: { bytes: number }; talents: { bytes: number } }

export interface SourcingGreeting extends TaskResult { candidateKey: string; platform: Platform; knownContacted?: boolean }
export interface PositionOverview extends JobOption { viewedCount: number; candidateCount: number; greetedCount: number; resumeCount: number; importedCount: number; activeKind?: WorkbenchJob['kind'] }

/** Kept separate from talent results and greeting eligibility. */
export type ScreeningOutcome = 'pending' | 'list_mismatch' | 'list_unknown' | 'unreadable' | 'assessment_timeout' | 'assessment_failed' | 'filter_mismatch'
  | 'filter_unknown' | 'hard_conflict' | 'insufficient' | 'core_cutoff' | 'low_score' | 'qualified'
export interface LiveEvalItem {
  criterionId: string
  label: string
  state: 'match' | 'partial' | 'mismatch' | 'unknown'
  reason: string
}
export interface LiveEvaluationProgress {
  seq: number
  total: number
  done: number
  latest: LiveEvalItem
}
export interface ScreeningSummary {
  sourceTab?: BossFeed
  key: string; name: string; platform: Platform; outcome: ScreeningOutcome
  score?: number; coverage?: number; historical?: boolean; reason?: string
  liveEval?: LiveEvaluationProgress
}
export interface ScreeningReview extends ScreeningSummary {
  listAssessments?: SourcingListAssessment[]
  filterAssessments?: SourcingCandidate['filterAssessments']
  assessments?: SourcingAssessment[]
  scoring?: SourcingScoring
  note?: string
}
