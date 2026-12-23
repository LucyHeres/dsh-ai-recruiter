import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeftIcon, ArrowRightIcon, GearIcon, ChevronDownIcon, ExternalLinkIcon, PlayIcon, ReloadIcon, StopIcon, DownloadIcon, FileTextIcon, UploadIcon, MixerHorizontalIcon, CheckIcon, CheckCircledIcon, ExclamationTriangleIcon, InfoCircledIcon, MagnifyingGlassIcon, Cross2Icon, StarFilledIcon, Half2Icon, QuestionMarkCircledIcon, DotFilledIcon } from '@radix-ui/react-icons'
import { PLATFORMS, type JobOption, type Platform, type TaskResult, type WorkbenchJob, type WorkbenchState } from '../../shared/workbench.js'
import { FastModelPicker } from './fast-model-picker.js'
import { SelectMenu } from '../components/select-menu.js'
import { ScreeningButton, renderAssessments } from './screening-review.js'
import { SourcingStageOverlay } from './sourcing-stage-overlay.js'
import { SidePanel } from '../components/side-panel.js'
import { JobDescription } from '../components/job-description.js'
import type { CommunicationSyncResult, SourcingCandidate, SourcingCandidateDetail, SourcingJob, SourcingRun, SourcingPosition, SourcingRequirements, SourcingResults, SourcingResultCandidate, ReceivedResumeAttachment, ResumeDownloadChunk, CandidateListProfile } from '../../shared/sourcing.js'
import { readResumeDownload } from '../received-resume-download.js'
import { modelCallNotice, sourcingChannelReason, sourcingConclusion, sourcingRunNotice } from '../../shared/sourcing-status.js'
import { communicationLabels, communicationState, greetingNotice, hasGreeted } from '../../shared/communication.js'
import { DEFAULT_MINIMUM_SCORE, formatStars, minimumScoreToStars, scoreToStars, sourcingMinimumScore, sourcingTotalTarget, STAR_THRESHOLD_PRESETS, starLevelLabel } from '../../shared/sourcing-score.js'
import { sourcingPlatformsForChannels } from '../../shared/published-channels.js'
import { renderPlatformTag } from '../components/platform-tag.js'
import { renderStarIcons, renderStarPill } from '../components/star-rating.js'
import { defaultSourcingSettings, SOURCING_MAX_LIMIT, withSourcingJobDescription, type SourcingSettings } from '../../shared/sourcing-settings.js'
import { isExtensionRequired, extensionNeedsSetup, extensionSetupMessage } from '../../shared/connection-status.js'
import { useResizableSplit } from '../components/resizable-split.js'
import type { SourcingStartObserver } from '../sourcing-start.js'

type Rpc = <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>
const stamp = (s: string) => new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
const roundStamp = (s: string) => new Date(s).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const states = { queued: '等待执行', running: '寻聘中', stopping: '停止中', completed: '本轮完成', stopped: '异常中断', failed: '异常中断', unknown: '结果待核对' } as const
const statusTones = {
  '读取中…': 'neutral', 尚未开始: 'neutral', 启动中: 'blue', 启动确认中: 'blue', 等待执行: 'blue', 寻聘中: 'purple',
  停止中: 'amber', 手动停止: 'slate', 本轮完成: 'green', 本轮结束: 'teal',
  需处理: 'amber', 已自动暂停: 'amber', 结果待核对: 'orange', 启动失败: 'red', 异常中断: 'red',
} as const
const phases: Record<string, string> = { connecting: '正在连接浏览器扩展', preparing: '正在整理职位要求', searching: '正在准备推荐人才', reading: '正在读取候选人简历', evaluating: 'AI 正在评估匹配度', greeting: '正在核对身份并打招呼' }
const channelStates = { queued: '等待中', running: '寻聘中', completed: '已完成', stopped: '已停止', failed: '未完成' }
type CandidateFilters = { score: string; communication: string; received: string; platform: string }
type SourcingLaunch = {
  id: string; jobId: string; platforms: Platform[]; limit: number; minimumScore: number
  status: 'starting' | 'confirming' | 'failed' | 'accepted'; job?: SourcingJob; error?: string
}
type SyncDialogState = {
  phase: 'running' | 'success' | 'partial' | 'error'
  jobId: string
  jobName: string
  roundId: string
  platforms: Platform[]
  result?: CommunicationSyncResult
  expanded?: boolean
  message?: string
}
type UploadDialogState = {
  phase: 'starting' | 'running' | 'stopping' | 'stopped' | 'success' | 'partial' | 'error'
  jobId: string
  jobName: string
  roundId: string
  total: number
  requestId: string
  attachmentIds: string[]
  taskId?: string
  job?: WorkbenchJob
  results: TaskResult[]
  detail: string
  minimized: boolean
  message?: string
}
type ResumeUploadRecord = {
  id: string
  time: string
  jobName: string
  status: UploadDialogState['phase']
  results: TaskResult[]
  total: number
  pendingLeft: number
}
const emptyFilters: CandidateFilters = { score: 'all', communication: 'all', received: 'all', platform: 'all' }
const UPLOAD_STAGE: Record<TaskResult['stage'], { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' }> = {
  sending: { label: '处理中', tone: 'neutral' },
  succeeded: { label: '已入库', tone: 'success' },
  skipped: { label: '跳过', tone: 'warning' },
  failed: { label: '失败', tone: 'danger' },
  unknown: { label: '待核对', tone: 'warning' },
}
function uploadResultsOf(job: WorkbenchJob | undefined, fallback: TaskResult[]) {
  return (job?.results ?? fallback).filter((row): row is TaskResult => !!row)
}
function uploadResultCounts(results: TaskResult[]) {
  let succeeded = 0, skipped = 0, failed = 0
  for (const result of results) {
    if (result.stage === 'succeeded') succeeded += 1
    else if (result.stage === 'skipped') skipped += 1
    else if (result.stage === 'failed') failed += 1
  }
  return { succeeded, skipped, failed }
}
const isUploadTerminal = (phase: UploadDialogState['phase'] | undefined) => phase === 'stopped' || phase === 'success' || phase === 'partial' || phase === 'error'
function resolveUploadPhase(dialog: UploadDialogState, job: WorkbenchJob | undefined): UploadDialogState['phase'] {
  if (dialog.phase === 'starting' || isUploadTerminal(dialog.phase)) return dialog.phase
  const status = job?.status
  if (!status) return dialog.phase
  const results = uploadResultsOf(job, dialog.results)
  if (status === 'completed') return results.some(row => row.stage === 'failed') ? 'partial' : 'success'
  if (status === 'stopped' || status === 'unknown') return 'stopped'
  if (status === 'failed') return results.length ? 'partial' : 'error'
  if (status === 'stopping') return 'stopping'
  return dialog.phase === 'stopping' ? 'stopping' : 'running'
}

function CircleCheckIcon() {
  return <svg className="air-circle-check-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="8" r="7.5" fill="currentColor" />
    <path d="M5 8.2L7.1 10.3L11.2 5.8" stroke="#ffffff" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
}

function resumeProgressSteps(person: Pick<SourcingResultCandidate, 'communication' | 'resumeReceived' | 'resumeAttachments'>) {
  return [
    { key: 'greet', label: '打招呼', done: communicationState(person.communication) === 'recorded', status: communicationLabels[communicationState(person.communication)] },
    { key: 'resume', label: '有简历', done: !!person.resumeReceived || !!person.resumeAttachments?.length, status: '未获取简历' },
    { key: 'imported', label: '简历入库', done: !!person.resumeAttachments?.some(file => file.uploadedAt), status: '未入库' },
  ] as const
}

function resumeProgress(person: Pick<SourcingResultCandidate, 'communication' | 'resumeReceived' | 'resumeAttachments'>, variant: 'stepper' | 'chips' = 'stepper') {
  const steps = resumeProgressSteps(person)
  const anyDone = steps.some(step => step.done)
  return <ol className={`air-resume-progress${variant === 'chips' ? ' is-chips' : ''}`} aria-label="简历流程进度">
    {steps.map((step, index) => <li key={step.label} className={`air-resume-progress-step is-${step.key}${step.done ? ' is-complete' : ''}${index > 0 && step.done && steps[index - 1].done ? ' is-connected' : ''}`} aria-label={step.done ? `${step.label}已完成` : step.status} title={step.done ? `${step.label}已完成` : step.status}>
      <span className="air-resume-progress-pill">{step.done ? <CircleCheckIcon /> : <span className="air-resume-progress-node" aria-hidden="true" />}<span>{step.label}</span></span>
    </li>)}
    {variant === 'chips' && !anyDone && <li className="air-resume-progress-empty" aria-hidden="true">未打招呼</li>}
  </ol>
}

function historySummary(profile: CandidateListProfile | undefined, kind: 'work' | 'education') {
  const rows = profile?.[kind] ?? []
  const label = kind === 'work' ? '工作经历' : '教育经历'
  return <section className={`air-person-history is-${kind}`} aria-label={label}>
    {rows.length ? <ul>{rows.slice(0, 2).map((row, index) => <li key={`${row.organization}:${index}`}>
      <span className="air-person-history-text"><span title={row.organization}>{row.organization}</span>{row.description && <span title={row.description}>· {row.description}</span>}</span>
      {row.period && <span className="air-person-history-period" title={row.period}>{row.period}</span>}
    </li>)}</ul> : <span className="air-person-history-empty">未展示{label}</span>}
  </section>
}

const SELF_DESCRIBING_FIELDS = new Set(['当前职位', '公司', '城市', '工作经验', '学历', '年龄'])
const PRIMARY_FIELDS = new Set(['当前职位', '公司', '期望薪资'])

function candidateBasics(person: SourcingResultCandidate) {
  const basic = ['工作经验', '学历'].flatMap(label => person.fields.filter(field => field.label === label))
  const age = person.listProfile?.age?.replace(/\s+/g, '')
  const expectation = [person.listProfile?.expectation?.city, person.listProfile?.expectation?.role].filter(Boolean).join(' · ')
  return <div className="air-person-basics" aria-label="基础信息">
    <p className="air-person-basic-line">{age && <span>{age}</span>}{basic.map(field => <span key={field.label}>{field.label === '工作经验' ? field.value.replace(/^工作(?:经验)?\s*/, '').replace(/\s+(?=年)/g, '') : field.value}</span>)}{!basic.length && !age && <span>基础信息未展示</span>}</p>
    <p className="air-person-expectation" title={`期望：${expectation || '未展示'}`}><span className="air-person-expectation-label">期望：</span>{expectation || '未展示'}</p>
    {!person.listProfile?.work.length && <p className="air-person-current-company" title={person.fields.find(field => field.label === '公司')?.value}>{person.fields.find(field => field.label === '公司')?.value}</p>}
  </div>
}

function matchesCandidateSearch(person: SourcingResultCandidate, terms: string[]) {
  if (!terms.length) return true
  const profile = person.listProfile
  const text = [person.name, ...person.fields.map(field => field.value), profile?.age,
    profile?.expectation?.city, profile?.expectation?.role,
    ...[...(profile?.work ?? []), ...(profile?.education ?? [])].flatMap(row => [row.organization, row.description]),
  ].filter(Boolean).join('\n').normalize('NFKC').toLowerCase()
  return terms.every(term => text.includes(term))
}

type AnalysisTone = 'match' | 'bonus' | 'partial' | 'mismatch' | 'unknown' | 'neutral'
type AnalysisPoint = { text: string; tone: AnalysisTone }

const FILTER_FIELD_LABELS: Record<'city' | 'education' | 'experience', string> = {
  city: '工作城市',
  education: '学历',
  experience: '工作经验',
}

const ANALYSIS_TONE_LABELS: Record<AnalysisTone, string> = {
  match: '符合',
  bonus: '加分命中',
  partial: '部分符合',
  mismatch: '不符',
  unknown: '待核实',
  neutral: '分析要点',
}

function analysisItems(analysis: string | undefined): string[] {
  if (!analysis?.trim()) return []
  return analysis.split(/[；;\n]+/).map(part => part.trim()).filter(Boolean)
}

function buildAnalysisPoints(candidate: SourcingCandidate, requirements?: SourcingRequirements): { points: AnalysisPoint[]; matchedAny: boolean } {
  const items = analysisItems(candidate.analysis)
  if (!items.length) return { points: [], matchedAny: false }
  const criteriaById = new Map(requirements?.criteria.map(c => [c.id, c]))
  const toneByLabel = new Map<string, AnalysisTone>()
  for (const row of candidate.assessments) {
    const criterion = criteriaById.get(row.criterionId)
    const label = criterion?.label?.trim()
    if (!label || toneByLabel.has(label)) continue
    const isBonusHit = criterion?.tier === 'bonus' && (row.state === 'match' || row.state === 'partial')
    toneByLabel.set(label, isBonusHit ? 'bonus' : row.state)
  }
  for (const row of candidate.filterAssessments ?? []) {
    const label = FILTER_FIELD_LABELS[row.field]
    if (label && !toneByLabel.has(label)) toneByLabel.set(label, row.state)
  }
  let matchedAny = false
  const points = items.map((text): AnalysisPoint => {
    const sep = text.search(/[：:]/)
    const label = sep > 0 ? text.slice(0, sep).trim() : ''
    const byLabel = label ? toneByLabel.get(label) : undefined
    if (byLabel) { matchedAny = true; return { text, tone: byLabel } }
    if (label && /加分/.test(label) && /命中|符合|具备/.test(text)) { matchedAny = true; return { text, tone: 'bonus' } }
    return { text, tone: 'neutral' }
  })
  return { points, matchedAny }
}

function renderAnalysisIcon(tone: AnalysisTone) {
  const label = ANALYSIS_TONE_LABELS[tone]
  const icon = tone === 'match' ? <CheckIcon aria-hidden="true" />
    : tone === 'bonus' ? <StarFilledIcon aria-hidden="true" />
    : tone === 'partial' ? <Half2Icon aria-hidden="true" />
    : tone === 'mismatch' ? <Cross2Icon aria-hidden="true" />
    : tone === 'unknown' ? <QuestionMarkCircledIcon aria-hidden="true" />
    : <DotFilledIcon aria-hidden="true" />
  return <span className={`air-analysis-icon is-${tone}`} title={label} aria-label={label}>{icon}</span>
}

function renderAnalysisPoint(point: AnalysisPoint, index: number) {
  return <li key={index} className={`is-${point.tone}`}>{renderAnalysisIcon(point.tone)}<span>{point.text}</span></li>
}

function scoreTone(score: number, needsReview?: boolean) {
  if (needsReview) return 'is-review'
  return score >= 85 ? 'is-high' : 'is-mid'
}

export function SourcingPanel({ rpc, state, locked, pending, busy, blockingReason = '', onStart, onReconcile, onRequireExtension, selectedTaskId, selectedRecord, positionId, compact = false, positions, executionId }: {
  positionId?: string; rpc: Rpc; state?: WorkbenchState; locked: boolean; pending: boolean; busy: string; selectedTaskId?: string; selectedRecord?: WorkbenchJob
  compact?: boolean; positions?: JobOption[]
  blockingReason?: string
  /** Undefined permits workbench history; null means this conversation has no execution. */
  executionId?: string | null
  onStart: (settings: Record<string, unknown>, observer?: SourcingStartObserver) => void; onReconcile: () => void
  onRequireExtension?: () => void
}) {
  const [jobs, setJobs] = useState<JobOption[]>([])
  const [jobsLoading, setJobsLoading] = useState(false)
  const [jobId, setJobId] = useState(positionId || '')
  const [position, setPosition] = useState<SourcingPosition>()
  const [positionLoading, setPositionLoading] = useState(false)
  const [supplement, setSupplement] = useState('')
  const [platforms, setPlatforms] = useState<Platform[]>([])
  const [limit, setLimit] = useState(20)
  const [results, setResults] = useState<SourcingResults>()
  const [roundId, setRoundId] = useState('all')
  const [detailData, setDetailData] = useState<SourcingCandidateDetail>()
  const [view, setView] = useState<'requirements' | 'results'>('results')
  const [selectedKey, setSelectedKey] = useState('')
  const [filter, setFilter] = useState<CandidateFilters>(emptyFilters)
  const [detail, setDetail] = useState<'analysis' | 'resume'>('analysis')
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [loading, setLoading] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [mobileDetail, setMobileDetail] = useState(false)
  const [sort, setSort] = useState('newest')
  const [detailLoading, setDetailLoading] = useState(false)
  const [minimumScore, setMinimumScore] = useState(DEFAULT_MINIMUM_SCORE)
  const [syncingCommunication, setSyncingCommunication] = useState(false)
  const [startingUpload, setStartingUpload] = useState(false)
  const [downloading, setDownloading] = useState('')
  const [jobDescription, setJobDescription] = useState<string>()
  const [candidateQuery, setCandidateQuery] = useState('')
  const [launch, setLaunch] = useState<SourcingLaunch>()
  const [deepThinking, setDeepThinking] = useState(false)
  const [stageOpen, setStageOpen] = useState(false)
  const [stageMinimized, setStageMinimized] = useState(false)
  const [screeningSignal, setScreeningSignal] = useState(0)
  const [syncDialog, setSyncDialog] = useState<SyncDialogState>()
  const [uploadDialog, setUploadDialog] = useState<UploadDialogState>()
  const [resumeRecord, setResumeRecord] = useState<ResumeUploadRecord>()
  const [savingModel, setSavingModel] = useState(false)
  const launchRequest = useRef<string>()
  const candidateSearch = useRef<HTMLInputElement>(null)
  const communicationRequest = useRef<AbortController>()
  const downloadRequest = useRef<AbortController>()
  const uploadRequest = useRef<AbortController>()
  const resumeTrigger = useRef<HTMLElement>()
  const resumeDialogCard = useRef<HTMLDivElement>(null)
  const resumeRecordCard = useRef<HTMLElement>(null)
  const settingsJobId = useRef(jobId)
  settingsJobId.current = jobId
  const filterMenu = useRef<HTMLDetailsElement>(null), feedbackMenu = useRef<HTMLDetailsElement>(null), attachmentMenu = useRef<HTMLDetailsElement>(null), resumeActionMenu = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    setSyncingCommunication(false); setStartingUpload(false); setDownloading('')
    setSyncDialog(undefined); setUploadDialog(undefined); setResumeRecord(undefined)
    return () => { launchRequest.current = undefined; communicationRequest.current?.abort(); communicationRequest.current = undefined; downloadRequest.current?.abort(); downloadRequest.current = undefined; uploadRequest.current?.abort(); uploadRequest.current = undefined }
  }, [jobId])
  useEffect(() => {
    const menus = [filterMenu, feedbackMenu, attachmentMenu, resumeActionMenu]
    const dismiss = (event: PointerEvent) => {
      for (const menu of menus) if (event.target instanceof Node && !menu.current?.contains(event.target) && menu.current) menu.current.open = false
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      for (const menu of menus) if (menu.current?.open) {
        menu.current.open = false; menu.current.querySelector('summary')?.focus(); event.preventDefault()
      }
    }
    document.addEventListener('pointerdown', dismiss); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', escape) }
  }, [])
  useEffect(() => {
    if (filterMenu.current) filterMenu.current.open = false
    if (feedbackMenu.current) feedbackMenu.current.open = false
    if (attachmentMenu.current) attachmentMenu.current.open = false
  }, [jobId, view])
  const positionChannels = position?.id === jobId ? position.publishedChannels : undefined
  const availablePlatforms = position?.id === jobId ? positionChannels ? sourcingPlatformsForChannels(positionChannels) : position.platforms ?? [] : []
  const selectedPlatforms = platforms.filter(platform => availablePlatforms.includes(platform))
  useEffect(() => {
    setPlatforms(previous => {
      const retained = previous.filter(platform => availablePlatforms.includes(platform))
      return retained.length || !previous.length ? retained : availablePlatforms
    })
  }, [jobId, position?.id, availablePlatforms.join(',')])
  useEffect(() => { if (positionId && positionId !== jobId) changeJob(positionId) }, [positionId])
  const detailPane = useRef<HTMLElement>(null), listPane = useRef<HTMLDivElement>(null), wasMobileDetail = useRef(false)
  const activeLaunch = launch?.jobId === jobId ? launch : undefined
  const observedLaunchJob = state?.jobs.find(row => row.id === activeLaunch?.id && row.kind === 'talent_sourcing') as SourcingJob | undefined
  const launchJob = observedLaunchJob && (!activeLaunch?.job || observedLaunchJob.updatedAt >= activeLaunch.job.updatedAt) ? observedLaunchJob : activeLaunch?.job
  const resultRoundId = executionId === undefined ? roundId : launchJob?.id ?? executionId
  const stateActiveJob = state?.jobs.find(row => row.id === state.activeJobId)
  const activeJob = launchJob ?? stateActiveJob
  const activeUpload = stateActiveJob?.resumeSource === 'platform_received' && stateActiveJob.jobId === jobId && ['queued', 'running', 'stopping'].includes(stateActiveJob.status) ? stateActiveJob : undefined
  const uploadObservedJob = uploadDialog?.taskId ? state?.jobs.find(row => row.id === uploadDialog.taskId) : undefined
  const uploadJob = uploadObservedJob ?? uploadDialog?.job
  const uploadPhase = uploadDialog ? resolveUploadPhase(uploadDialog, uploadJob) : undefined
  const uploadResults = uploadDialog ? uploadResultsOf(uploadJob, uploadDialog.results) : []
  const uploadCounts = uploadResultCounts(uploadResults)
  const uploadTotal = uploadJob?.limit || uploadDialog?.total || 0
  const uploadProcessed = Math.min(uploadTotal, uploadResults.filter(row => row.stage !== 'sending').length)
  const uploadDetail = uploadJob?.detail || uploadDialog?.detail || ''
  const uploadRemaining = Math.max(0, uploadTotal - uploadCounts.succeeded - uploadCounts.skipped)
  const resumedUpload = uploadDialog?.minimized && !isUploadTerminal(uploadPhase) ? uploadDialog : undefined
  const resumeDialogVisible = !!syncDialog || (!!uploadDialog && !(uploadDialog.minimized && !isUploadTerminal(uploadPhase)))
  const currentActive = activeJob?.kind === 'talent_sourcing' && (activeJob as SourcingJob).jobId === jobId && (executionId === undefined || activeJob.id === resultRoundId) && ['queued', 'running', 'stopping'].includes(activeJob.status)
  const expectedRunId = activeLaunch?.id ?? (currentActive && (resultRoundId === 'all' || resultRoundId === activeJob.id) ? activeJob.id : undefined)
  // A task identity change triggers a fetch immediately and aborts the prior poll.
  const progressRevision = `${expectedRunId ?? ''}:${activeLaunch?.status ?? ''}:${launchJob?.id ?? ''}`
  useEffect(() => { if (executionId !== undefined) { setSelectedKey(''); setDetailData(undefined); setMobileDetail(false); setDetail('analysis'); setError('') } }, [executionId])

  useEffect(() => {
    if (positions) { setJobs(positions); return }
    const abort = new AbortController(); setJobsLoading(true)
    rpc<JobOption[]>('greetingJobOptions', {}, abort.signal).then(value => { if (!abort.signal.aborted) { setJobs(value); setError('') } })
      .catch(e => { if (!abort.signal.aborted) setError(String(e.message || e)) }).finally(() => { if (!abort.signal.aborted) setJobsLoading(false) })
    return () => abort.abort()
  }, [rpc, reload, positions])
  useEffect(() => {
    if (!jobId) return
    const abort = new AbortController(); setPositionLoading(true)
    rpc<SourcingPosition>('sourcingPosition', { jobId }, abort.signal).then(value => {
      if (abort.signal.aborted) return
      const settings = value.settings ?? defaultSourcingSettings()
      const available = value.publishedChannels ? sourcingPlatformsForChannels(value.publishedChannels) : value.platforms ?? []
      setPosition(value); setSupplement(settings.supplement); setLimit(settings.limit); setMinimumScore(settings.minimumScore); setDeepThinking(settings.deepThinking ?? false)
      setJobDescription(settings.jobDescription)
      setPlatforms(settings.platforms === undefined ? available : settings.platforms.filter(platform => available.includes(platform)))
    })
      .catch(e => { if (!abort.signal.aborted) setError(String(e.message || e)) }).finally(() => { if (!abort.signal.aborted) setPositionLoading(false) })
    return () => abort.abort()
  }, [jobId, rpc, reload])
  useEffect(() => {
    if (!jobId || !resultRoundId) { setLoading(false); return }
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>
    setLoading(true)
    const poll = async () => {
      try {
        const value = await rpc<SourcingResults>('sourcingResults', { jobId, roundId: resultRoundId }, abort.signal)
        if (!abort.signal.aborted) { setResults(value); setLoading(false) }
      } catch (error) { if (!abort.signal.aborted) { setError(error instanceof Error ? error.message : String(error)); setLoading(false) } }
      finally { if (!abort.signal.aborted) timer = setTimeout(poll, 2000) }
    }
    void poll(); return () => { abort.abort(); clearTimeout(timer) }
  }, [jobId, resultRoundId, rpc, reload, progressRevision])
  useEffect(() => {
    if (selectedTaskId && selectedTaskId !== selectedRecord?.id) setRoundId('all')
  }, [selectedTaskId])
  useEffect(() => {
    if (selectedRecord?.kind !== 'talent_sourcing') return
    const record = selectedRecord as SourcingJob
    if (record.jobId !== jobId) changeJob(record.jobId)
    setRoundId(record.id); setView('results')
  }, [selectedRecord])

  const displayedResults = resultRoundId && results?.jobId === jobId && results.roundId === resultRoundId ? results : undefined
  const resultRun = displayedResults?.current
  const matchingRun = (!expectedRunId || resultRun?.id === expectedRunId) && (executionId === undefined || resultRun?.id === resultRoundId) ? resultRun : undefined
  const liveJob = expectedRunId && activeJob?.id === expectedRunId && activeJob.kind === 'talent_sourcing' ? activeJob as SourcingJob : undefined
  const liveRun: SourcingRun | undefined = liveJob ? { ...liveJob, candidateCount: liveJob.channels.reduce((sum, channel) => sum + (channel.candidateCount ?? 0), 0) } : undefined
  const displayedRun = liveRun && (!matchingRun || liveRun.updatedAt > matchingRun.updatedAt) ? liveRun : matchingRun
  const launchPending = !!activeLaunch && !displayedRun && activeLaunch.status !== 'failed'
  const launchLabel = activeLaunch?.status === 'failed' ? '启动失败' : activeLaunch?.status === 'confirming' ? '正在确认启动结果' : '正在启动本轮寻聘'
  const rounds = executionId === undefined ? displayedResults?.rounds ?? (results?.jobId === jobId ? results.rounds : []) : displayedResults?.rounds.filter(round => round.id === resultRoundId) ?? []
  const { splitRoot, splitHandle } = useResizableSplit(!compact && view === 'results' && !!jobId && (!!displayedResults || rounds.length > 0))
  const allCandidates = (displayedResults?.candidates ?? []).filter(row => executionId === undefined || row.roundId === resultRoundId)
  const searchTerms = candidateQuery.normalize('NFKC').trim().toLowerCase().split(/\s+/).filter(Boolean)
  const candidates = allCandidates.filter(row =>
    (!row.scoring?.needsReview && row.score >= sourcingMinimumScore(row)) && (filter.score === 'all' || row.score >= Number(filter.score))
    && (filter.communication === 'all' || communicationState(row.communication) === filter.communication)
    && ((filter.received ?? 'all') === 'all' || (filter.received === 'received' ? !!row.resumeReceived : !row.resumeReceived))
    && (filter.platform === 'all' || row.platform === filter.platform)
    && matchesCandidateSearch(row, searchTerms))
    .slice().sort((a, b) => {
      const newer = (Date.parse(b.collectedAt) || 0) - (Date.parse(a.collectedAt) || 0)
      return (sort === 'newest' ? newer : sort === 'score-asc' ? a.score - b.score : sort === 'coverage-desc' ? b.coverage - a.coverage : b.score - a.score) || newer || a.resultKey.localeCompare(b.resultKey)
    })
  const selected = candidates.find(row => row.resultKey === selectedKey) ?? candidates[0]
  useEffect(() => { if (attachmentMenu.current) attachmentMenu.current.open = false }, [selected?.resultKey])
  useEffect(() => { if (selected && selected.resultKey !== selectedKey) setSelectedKey(selected.resultKey) }, [selected?.resultKey, selectedKey])
  const revision = rounds.find(round => round.id === selected?.roundId)?.updatedAt
  useEffect(() => {
    if (!selected || compact && !mobileDetail) { setDetailLoading(false); return }
    const abort = new AbortController(); setDetailLoading(true)
    rpc<SourcingCandidateDetail>('sourcingCandidate', { jobId, id: selected.roundId, key: selected.key }, abort.signal)
      .then(value => { if (!abort.signal.aborted) setDetailData(value) })
      .catch(error => { if (!abort.signal.aborted) setError(error instanceof Error ? error.message : String(error)) })
      .finally(() => { if (!abort.signal.aborted) setDetailLoading(false) })
    return () => abort.abort()
  }, [rpc, jobId, selected?.resultKey, revision, reload, compact, mobileDetail])
  const displayedDetail = detailData?.jobId === jobId && detailData.roundId === selected?.roundId && detailData.candidate.key === selected?.key ? detailData : undefined
  const candidate = displayedDetail ? { ...displayedDetail.candidate,
    communication: communicationState(selected?.communication) === 'recorded' ? 'recorded' as const : communicationState(displayedDetail.candidate.communication),
    resumeReceived: !!(selected?.resumeReceived || displayedDetail.candidate.resumeReceived), resumeAttachments: selected?.resumeAttachments ?? displayedDetail.candidate.resumeAttachments } : undefined
  const pendingAttachmentIds = [...new Set(candidates.flatMap(person => (person.resumeAttachments ?? []).filter(file => !file.uploadedAt && !file.uploadStopped).map(file => file.id)))]
  const effectivePosition = position?.id === jobId ? withSourcingJobDescription(position, jobDescription) : undefined
  const validLimit = Number.isInteger(limit) && limit >= 1 && limit <= SOURCING_MAX_LIMIT
  const valid = !!effectivePosition && !!(effectivePosition.description.trim() || supplement.trim()) && selectedPlatforms.length > 0 && validLimit && Number.isInteger(minimumScore) && minimumScore >= 0 && minimumScore <= 100
  function changeJob(id: string) {
    launchRequest.current = undefined; setLaunch(undefined)
    setStageOpen(false); setStageMinimized(false); setScreeningSignal(0)
    setJobId(id); setPosition(undefined); setPlatforms([]); setResults(undefined); setLoading(true); setRoundId('all'); setDetailData(undefined); setSupplement(''); setSelectedKey(''); setView('results'); setFilter(emptyFilters); setError(''); setMobileDetail(false)
    setLimit(20); setMinimumScore(DEFAULT_MINIMUM_SCORE)
    setJobDescription(undefined)
    setCandidateQuery('')
  }
  async function saveFastModel(fastModel: SourcingSettings['fastModel']) {
    setSavingModel(true)
    try {
      const settings = await rpc<SourcingSettings>('saveSourcingSettings', { jobId, settings: { fastModel } })
      if (settingsJobId.current === jobId) setPosition(value => value?.id === jobId ? { ...value, settings } : value)
    } finally { setSavingModel(false) }
  }
  function persistSettings(settings: Partial<SourcingSettings>) {
    const target = jobId
    // Dispatch on change, without tying the write to a component's abort signal:
    // leaving this position must not cancel its last settings update.
    void rpc('saveSourcingSettings', { jobId: target, settings }).then(() => {
      if (settingsJobId.current === target) setError(current => current.startsWith('寻聘设置保存失败：') ? '' : current)
    }).catch(error => {
      if (settingsJobId.current === target) setError(`寻聘设置保存失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }
  function changeView(next: 'requirements' | 'results') { setView(next) }
  function selectCandidate(key: string) { setSelectedKey(key); setDetail('analysis'); setMobileDetail(true) }
  function changeRound(id: string) { launchRequest.current = undefined; setLaunch(undefined); setRoundId(id); setSelectedKey(''); setDetail('analysis'); setMobileDetail(false) }
  useEffect(() => { detailPane.current?.scrollTo({ top: 0 }) }, [selected?.resultKey, detail])
  useEffect(() => {
    const pane = detailPane.current
    if (mobileDetail && pane && compact) {
      pane.focus({ preventScroll: true }); pane.scrollIntoView({ block: 'nearest' })
    } else if (!mobileDetail && wasMobileDetail.current && compact) {
      listPane.current?.querySelector<HTMLButtonElement>('.air-sourcing-person.is-selected .air-sourcing-person-select')?.focus({ preventScroll: true })
    }
    wasMobileDetail.current = mobileDetail
  }, [candidate ? selected?.resultKey : undefined, mobileDetail])
  const extensionRequired = extensionNeedsSetup(state?.extensionInstallation)
  function requireExtension() {
    if (!extensionRequired) return false
    if (onRequireExtension) onRequireExtension()
    else setError(extensionSetupMessage(state?.extensionInstallation))
    return true
  }
  function captureResumeTrigger() {
    if (syncDialog || uploadDialog) return
    if (typeof document !== 'undefined' && typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement) resumeTrigger.current = document.activeElement
  }
  function restoreResumeFocus() {
    if (typeof document === 'undefined') return
    const target = resumeTrigger.current
    setTimeout(() => {
      if (target && target.isConnected && !(target as HTMLButtonElement).disabled) { target.focus(); return }
      const main = document.querySelector<HTMLButtonElement>('.air-resume-split-main:not(:disabled), .air-talent-upload-reopen')
      main?.focus()
    }, 0)
  }
  function closeResumeDialog() {
    if (syncDialog?.phase === 'running') return
    if (uploadDialog && !isUploadTerminal(uploadPhase)) return
    setSyncDialog(undefined); setUploadDialog(undefined)
    restoreResumeFocus()
  }
  function cancelSyncCommunication() {
    const controller = communicationRequest.current
    communicationRequest.current = undefined
    controller?.abort()
    setSyncingCommunication(false)
    setSyncDialog(undefined)
    restoreResumeFocus()
  }
  function minimizeUploadDialog() {
    if (!uploadDialog || uploadPhase !== 'running') return
    setUploadDialog(previous => previous ? { ...previous, minimized: true } : previous)
    restoreResumeFocus()
  }
  function reopenUploadDialog() {
    setUploadDialog(previous => previous ? { ...previous, minimized: false } : previous)
  }
  async function stopUploadTask(id: string) {
    if (!id) return
    const ownsDialog = uploadDialog?.taskId === id || !!uploadDialog?.minimized
    if (ownsDialog) {
      if (uploadDialog?.phase === 'stopping' || uploadPhase === 'stopping') return
      setUploadDialog(previous => previous ? { ...previous, phase: 'stopping' } : previous)
    }
    try { await rpc('stop', { id }) }
    catch (error) {
      if (ownsDialog) setUploadDialog(previous => previous && previous.phase === 'stopping' ? { ...previous, phase: 'running' } : previous)
      setError(error instanceof Error ? error.message : String(error))
    }
  }
  function openUploadRecord() {
    if (!uploadDialog || !uploadPhase || !isUploadTerminal(uploadPhase)) return
    setResumeRecord({
      id: uploadDialog.taskId || uploadDialog.requestId,
      time: new Date().toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }),
      jobName: uploadDialog.jobName,
      status: uploadPhase,
      results: uploadResults,
      total: uploadTotal,
      pendingLeft: uploadPhase === 'stopped' ? uploadRemaining : 0,
    })
    setSyncDialog(undefined); setUploadDialog(undefined)
  }
  function closeUploadRecord() {
    setResumeRecord(undefined)
    restoreResumeFocus()
  }
  async function syncCommunication() {
    if (!jobId || locked || syncingCommunication || startingUpload || communicationRequest.current) return
    if (requireExtension()) return
    captureResumeTrigger()
    const controller = new AbortController(); communicationRequest.current = controller
    const targetJobId = jobId, targetJobName = jobName, targetRoundId = resultRoundId ?? 'all'
    const platforms = [...new Set(allCandidates.map(row => row.platform))]
    setSyncingCommunication(true); setError('')
    setSyncDialog({ phase: 'running', jobId: targetJobId, jobName: targetJobName, roundId: targetRoundId, platforms })
    try {
      const result = await rpc<CommunicationSyncResult>('syncCommunication', { jobId: targetJobId, roundId: targetRoundId }, controller.signal)
      if (controller.signal.aborted) return
      const partial = result.platforms.some(row => row.status === 'partial' || row.status === 'failed')
      setSyncDialog({ phase: partial ? 'partial' : 'success', jobId: targetJobId, jobName: targetJobName, roundId: targetRoundId, platforms, result })
      setReload(value => value + 1)
    } catch (error) {
      if (controller.signal.aborted) return
      if (isExtensionRequired(error) && onRequireExtension) { setSyncDialog(undefined); onRequireExtension() }
      else {
        const raw = error instanceof Error ? error.message : String(error)
        setSyncDialog({ phase: 'error', jobId: targetJobId, jobName: targetJobName, roundId: targetRoundId, platforms, message: sourcingChannelReason(raw) || raw })
      }
    }
    finally { if (communicationRequest.current === controller) { communicationRequest.current = undefined; setSyncingCommunication(false) } }
  }
  async function uploadReceived() {
    if (!jobId || !resultRoundId || locked || syncingCommunication || startingUpload || uploadRequest.current || !pendingAttachmentIds.length) return
    captureResumeTrigger()
    const controller = new AbortController(); uploadRequest.current = controller
    const targetJobId = jobId, targetJobName = jobName, targetRoundId = resultRoundId
    const attachmentIds = [...pendingAttachmentIds]
    const requestId = crypto.randomUUID()
    setStartingUpload(true); setError('')
    setSyncDialog(undefined)
    setUploadDialog({ phase: 'starting', jobId: targetJobId, jobName: targetJobName, roundId: targetRoundId, total: attachmentIds.length, requestId, attachmentIds, results: [], detail: '', minimized: false })
    try {
      const job = await rpc<WorkbenchJob>('uploadReceivedResumes', { id: requestId, jobId: targetJobId, roundId: targetRoundId, attachmentIds }, controller.signal)
      if (controller.signal.aborted) return
      setUploadDialog(previous => previous && previous.requestId === requestId
        ? { ...previous, phase: 'running', taskId: job?.id ?? previous.taskId, job, results: uploadResultsOf(job, previous.results), detail: job?.detail ?? previous.detail, total: job?.limit || previous.total }
        : previous)
      setReload(value => value + 1)
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      setUploadDialog(previous => previous && previous.requestId === requestId ? { ...previous, phase: 'error', message } : previous)
    }
    finally { if (uploadRequest.current === controller) { uploadRequest.current = undefined; setStartingUpload(false) } }
  }
  async function downloadResume(person: SourcingResultCandidate, attachment: ReceivedResumeAttachment) {
    if (downloadRequest.current) return
    const controller = new AbortController(); downloadRequest.current = controller; setDownloading(attachment.id); setError('')
    try {
      const file = await readResumeDownload((offset, downloadId) => rpc<ResumeDownloadChunk>('downloadReceivedResume', { jobId, roundId: person.roundId, key: person.key, attachmentId: attachment.id, offset, ...(downloadId ? { downloadId } : {}) }, controller.signal), controller.signal)
      const url = URL.createObjectURL(file.blob), link = document.createElement('a')
      link.href = url; link.download = file.fileName; document.body.appendChild(link); link.click(); link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error)) }
    finally { if (downloadRequest.current === controller) { downloadRequest.current = undefined; setDownloading('') } }
  }
  function attachmentStatus(file: ReceivedResumeAttachment) {
    return file.uploadedAt ? '已入库' : file.uploadStopped ? activeUpload ? '正在上传…' : '上传已停止，请核对入库记录' : file.uploadError ? '上传失败，可重试' : '未入库'
  }
  function resumeDownload(person: SourcingResultCandidate) {
    const file = person.resumeAttachments?.[0]
    if (!file) return null
    return <button type="button" className="air-attachment-trigger air-person-download" title={`下载 ${file.fileName}（${attachmentStatus(file)}）`} aria-label={`下载${person.name}的附件简历：${file.fileName}`} aria-busy={downloading === file.id} disabled={!!downloading} onClick={() => void downloadResume(person, file)}><DownloadIcon aria-hidden="true" />{downloading === file.id ? '下载中…' : '下载简历'}</button>
  }
  function attachmentDownload(person: SourcingResultCandidate) {
    const files = person.resumeAttachments ?? []
    if (!files.length) return null
    const pending = files.some(file => file.id === downloading)
    const label = <><DownloadIcon aria-hidden="true" />{pending ? '下载中…' : '下载简历'}</>
    if (files.length === 1) return <button type="button" className="air-attachment-trigger" title={`${files[0].fileName}（${attachmentStatus(files[0])}）`} aria-label={`下载${person.name}的附件简历：${files[0].fileName}`} aria-busy={pending} disabled={!!downloading} onClick={() => void downloadResume(person, files[0])}>{label}</button>
    return <details className="air-attachment-menu" ref={attachmentMenu}>
      <summary className="air-attachment-trigger" aria-label={`${person.name}的附件简历，共 ${files.length} 份`} aria-busy={pending} aria-disabled={!!downloading} onClick={event => { if (downloading) event.preventDefault() }}>{label}</summary>
      <div className="air-attachment-popover" aria-label="选择要下载的附件简历">{files.map(file => <button type="button" key={file.id} className="air-attachment-option" title={file.uploadError || file.fileName} aria-label={`下载${person.name}的附件简历：${file.fileName}`} disabled={!!downloading} onClick={() => {
        if (attachmentMenu.current) { attachmentMenu.current.open = false; attachmentMenu.current.querySelector('summary')?.focus() }
        void downloadResume(person, file)
      }}><FileTextIcon aria-hidden="true" /><span><span>{file.fileName}</span><small>{attachmentStatus(file)}</small></span><DownloadIcon aria-hidden="true" /></button>)}</div>
    </details>
  }
  async function stopSourcing() {
    if (!currentActive || stopping) return
    setStopping(true)
    try { await rpc('stop', { id: activeJob?.id }) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setStopping(false) }
  }
  const actionStopping = currentActive && (stopping || activeJob?.status === 'stopping')
  const actionDisabled = currentActive ? actionStopping : savingModel || launchPending || !jobId || locked || pending || !!busy || !extensionRequired && (positionLoading || !availablePlatforms.length)
  const actionLabel = currentActive ? actionStopping ? '正在停止…' : '停止寻聘' : launchPending ? activeLaunch?.status === 'confirming' ? '正在确认…' : '正在启动…' : busy ? '正在处理…' : '开始寻聘'
  const ActionIcon = currentActive ? StopIcon : PlayIcon
  const startDisabledReason = savingModel ? '正在保存评分模型' : !jobId ? '请先选择招聘职位'
    : pending ? '启动结果尚未确认，请刷新任务状态'
    : busy ? '正在处理请求，请稍候'
    : locked ? blockingReason || (state?.activeJobId ? '当前招聘任务结束后可开始寻聘' : state?.connection?.busy || state?.connection?.activeWorkflow ? '浏览器正被其他任务占用，请稍候' : !state ? '正在读取任务状态，请稍候' : '任务状态暂不可用，请刷新后重试')
    : positionLoading ? '正在读取职位信息，请稍候'
    : position?.id !== jobId ? '职位信息读取未完成，请刷新后重试'
    : !availablePlatforms.length ? positionChannels?.length ? '当前发布渠道暂不支持自动寻聘' : '请先在薪人薪事设置职位发布渠道'
    : ''
  const settingsDisabledReason = startDisabledReason || (!(effectivePosition?.description.trim() || supplement.trim()) ? '请先补充职位说明或招聘要求'
    : !selectedPlatforms.length ? '请至少选择一个招聘平台'
    : !validLimit ? `目标打招呼人数须为 1–${SOURCING_MAX_LIMIT} 的整数`
    : !Number.isInteger(minimumScore) || minimumScore < 0 || minimumScore > 100 ? '请选择有效的最低达标星级' : '')
  const resumeActionsDisabled = locked || syncingCommunication || startingUpload || !!syncDialog || !!uploadDialog
  const resumeActionsDisabledReason = !resumeActionsDisabled ? ''
    : startingUpload ? '正在启动简历入库，请稍候'
    : syncingCommunication ? '正在同步平台简历，请稍候'
    : syncDialog || uploadDialog ? '请先处理当前简历操作弹窗'
    : blockingReason || (state?.activeJobId ? '当前招聘任务结束后可操作平台简历' : state?.connection?.busy || state?.connection?.activeWorkflow ? '浏览器正被其他任务占用，请稍候' : !state ? '正在读取任务状态，请稍候' : '任务状态暂不可用，请刷新后重试')
  function actionButton(settings = false) {
    const disabled = actionDisabled || settings && !currentActive && !extensionRequired && !valid
    const reason = disabled && !currentActive ? settings ? settingsDisabledReason : startDisabledReason : ''
    const hintId = `air-start-hint-${compact ? 'compact' : 'workbench'}-${settings ? 'settings' : 'progress'}`
    const button = <button type="button" className="air-button air-button-primary" disabled={disabled} aria-describedby={reason ? hintId : undefined} onClick={sourcingAction}><ActionIcon aria-hidden="true" />{actionLabel}</button>
    return reason ? <span className={`air-start-button-hint ${settings ? 'is-settings' : ''}`} tabIndex={0} aria-label="开始寻聘暂不可用" aria-describedby={hintId}>{button}<span id={hintId} className="air-start-tooltip" role="tooltip">{reason}</span></span> : button
  }
  function sourcingAction() {
    if (actionDisabled) return
    if (currentActive) { void stopSourcing(); return }
    if (requireExtension()) return
    if (!valid) { changeView('requirements'); return }
    if (launchRequest.current && launchRequest.current !== activeLaunch?.id) return
    const id = crypto.randomUUID()
    launchRequest.current = id
    setLaunch({ id, jobId, platforms: [...selectedPlatforms], limit, minimumScore, status: 'starting' })
    setStageOpen(true); setStageMinimized(false)
    setRoundId('all'); setView('results'); setError('')
    const observer: SourcingStartObserver = {
      accepted: job => {
        if (launchRequest.current !== id || settingsJobId.current !== jobId || job.kind !== 'talent_sourcing' || job.id !== id) return
        setLaunch(previous => previous?.id === id ? { ...previous, status: 'accepted', job: job as SourcingJob, error: undefined } : previous)
      },
      failed: (failure, uncertain) => {
        if (launchRequest.current !== id || settingsJobId.current !== jobId) return
        const message = failure instanceof Error ? failure.message : String(failure)
        setLaunch(previous => previous?.id === id ? { ...previous, status: uncertain ? 'confirming' : 'failed', error: message } : previous)
      },
    }
    try { onStart({ id, jobId, platforms: selectedPlatforms, supplement, ...(jobDescription === undefined ? {} : { jobDescription }), limit, minimumScore, deepThinking, autoGreet: true, confirmed: true }, observer) }
    catch (failure) { observer.failed(failure, false) }
  }
  const hasFilters = searchTerms.length > 0 || executionId === undefined && roundId !== 'all' || Object.values(filter).some(value => value !== 'all')
  const activeFilterCount = Object.values(filter).filter(value => value && value !== 'all').length
  function resetFilters() { setFilter(emptyFilters); setCandidateQuery(''); changeRound('all') }
  function updateFilter(key: keyof CandidateFilters, value: string) { setFilter(previous => ({ ...previous, [key]: value })); setMobileDetail(false) }
  const candidateIndex = selected ? candidates.findIndex(row => row.resultKey === selected.resultKey) : -1
  const displayPosition = effectivePosition ?? displayedRun?.position
  const jobName = displayPosition?.name || jobs.find(job => job.id === jobId)?.name || '当前职位'
  const toolbarUpload = activeUpload && !uploadDialog ? activeUpload : undefined
  const toolbarUploadId = resumedUpload ? resumedUpload.taskId || activeUpload?.id : toolbarUpload?.id
  const toolbarUploadStopping = resumedUpload ? uploadPhase === 'stopping' : toolbarUpload?.status === 'stopping'
  const resumeFeedback = toolbarUploadStopping ? '正在停止上传…' : '简历上传中'
  const basicRequirements = displayPosition?.basicRequirements
  const basicFields = [
    { label: '学历要求', value: basicRequirements?.education ?? displayPosition?.searchFields?.education },
    { label: '工作经验', value: basicRequirements?.experience ?? displayPosition?.searchFields?.experience },
    { label: '工作城市', value: basicRequirements?.city ?? displayPosition?.searchFields?.city ?? displayPosition?.city },
    { label: '薪酬范围', value: basicRequirements?.salary },
  ].filter(field => field.value)
  const descriptionText = displayPosition?.jobDescription?.text ?? displayPosition?.description
  const initialResultsLoading = Boolean(jobId && !results && !error)
  const conclusion = displayedRun && sourcingConclusion(displayedRun)
  // 旧记录最后一条宿主事件保存的是当时的整段提示，展示时统一使用当前摘要。
  const modelStop = displayedRun && conclusion?.label === '异常中断' &&
    displayedRun.channels.some(c => ['stopped', 'failed'].includes(c.status) && modelCallNotice(c.detail))
  const statusLabel = displayedRun ? conclusion?.label ?? states[displayedRun.status]
    : activeLaunch ? (activeLaunch.status === 'failed' ? '启动失败' : activeLaunch.status === 'confirming' ? '启动确认中' : '启动中')
    : initialResultsLoading ? '读取中…' : '尚未开始'
  const batchRunning = !!displayedRun && ['queued', 'running', 'stopping'].includes(displayedRun.status)
  const phaseRetrying = displayedRun?.status === 'running' && displayedRun.phase === 'evaluating' && !!displayedRun.detail?.includes('重试')
  const phaseText = !batchRunning ? ''
    : phaseRetrying ? 'AI 正在重试评分'
    : displayedRun.phase === 'searching' && displayedRun.sourceMode === 'search' ? '正在搜索候选人'
    : phases[displayedRun.phase || ''] || '正在处理本轮寻聘'
  useEffect(() => {
    if (!uploadDialog || !uploadDialog.taskId) return
    const observed = state?.jobs.find(row => row.id === uploadDialog.taskId)
    if (!observed) return
    const nextPhase = resolveUploadPhase(uploadDialog, observed)
    const results = uploadResultsOf(observed, uploadDialog.results)
    if (isUploadTerminal(nextPhase)) {
      if (nextPhase !== uploadDialog.phase || uploadDialog.minimized || uploadDialog.job !== observed) {
        setUploadDialog(previous => previous && previous.taskId === uploadDialog.taskId
          ? { ...previous, phase: nextPhase, job: observed, results, detail: observed.detail || previous.detail, minimized: false }
          : previous)
        if (nextPhase !== uploadDialog.phase) setReload(value => value + 1)
      }
      return
    }
    if (observed.status !== uploadDialog.job?.status || observed.detail !== uploadDialog.detail || results.length !== uploadDialog.results.length) {
      setUploadDialog(previous => previous && previous.taskId === uploadDialog.taskId
        ? { ...previous, job: observed, results, detail: observed.detail || previous.detail }
        : previous)
    }
  }, [uploadDialog, state])
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (resumeRecord) { event.preventDefault(); closeUploadRecord(); return }
      if (!syncDialog && !uploadDialog) return
      if (syncDialog?.phase === 'running') return
      if (uploadDialog && !isUploadTerminal(uploadPhase)) return
      event.preventDefault(); closeResumeDialog()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [syncDialog, uploadDialog, uploadPhase, resumeRecord])
  useEffect(() => {
    if (!resumeDialogVisible) return
    resumeDialogCard.current?.focus({ preventScroll: true })
  }, [resumeDialogVisible])
  useEffect(() => {
    if (!resumeRecord) return
    resumeRecordCard.current?.focus({ preventScroll: true })
  }, [!!resumeRecord])
  function renderStatusIcon(kind: 'loading' | 'success' | 'warning' | 'error') {
    return <span className={`air-resume-dialog-status is-${kind}`} aria-hidden="true">
      {kind === 'loading' ? <span className="air-resume-spinner" />
        : kind === 'success' ? <CheckCircledIcon />
        : kind === 'warning' ? <ExclamationTriangleIcon />
        : <Cross2Icon />}
    </span>
  }
  function renderUploadRows(results: TaskResult[]) {
    return <div className="air-resume-detail-list">
      {results.map((result, index) => {
        const stage = UPLOAD_STAGE[result.stage] ?? UPLOAD_STAGE.sending
        return <div className={`air-resume-detail-row is-${stage.tone}`} key={result.key || `${result.name}:${index}`}>
          <div className="air-resume-detail-row-main">
            {stage.tone === 'success' ? <CheckCircledIcon aria-hidden="true" /> : stage.tone === 'danger' ? <Cross2Icon aria-hidden="true" /> : <ExclamationTriangleIcon aria-hidden="true" />}
            <span><b>{result.name || '未命名附件'}</b>{result.detail && <><br />{result.detail}</>}</span>
          </div>
          <span className={`air-resume-badge is-${stage.tone}`}>{stage.label}</span>
        </div>
      })}
    </div>
  }
  function renderSyncDialog(dialog: SyncDialogState) {
    const labels = dialog.platforms.map(id => PLATFORMS[id].label).join('、')
    const subtitle = [dialog.jobName, labels].filter(Boolean).join(' · ')
    const running = dialog.phase === 'running'
    const header = (title: React.ReactNode) => <div className="air-resume-dialog-head">
      <div className="air-resume-dialog-head-copy">
        <h2 id="air-resume-dialog-title">{title}</h2>
        <p id="air-resume-dialog-subtitle">{subtitle}</p>
      </div>
      {!running && <button type="button" className="air-resume-dialog-close" aria-label="关闭弹窗" onClick={closeResumeDialog}><Cross2Icon aria-hidden="true" /></button>}
    </div>
    if (running) return <>
      {header('同步平台简历')}
      <div className="air-resume-dialog-body" aria-live="polite">
        <div className="air-resume-dialog-lead">
          <strong>正在同步平台简历…</strong>
          <p className="air-resume-sync-hint"><span>正在核对本职位候选人的已收简历和沟通记录…</span></p>
        </div>
        <div className="air-sync-progress" role="progressbar" aria-label="同步平台简历进度" aria-valuetext="进行中" />
        <div className="air-resume-platforms" aria-label="正在同步的平台">
          {dialog.platforms.map(id => PLATFORMS[id]).map(platform => <span className="air-resume-platform-chip" key={platform.label}><span className="air-resume-pulse-dot" aria-hidden="true" />{platform.label}</span>)}
        </div>
        <div className="air-resume-sync-tip"><InfoCircledIcon aria-hidden="true" /><span>请保持当前页面与浏览器连接，同步完成后会自动汇总核对结果。</span></div>
      </div>
      <div className="air-resume-dialog-foot">
        <button type="button" className="air-button air-button-outline" onClick={cancelSyncCommunication}>取消同步</button>
      </div>
    </>
    if (dialog.phase === 'error') return <>
      {header('同步失败')}
      <div className="air-resume-dialog-body" role="alert">
        <div className="air-resume-dialog-lead">
          <strong className="air-sync-error"><ExclamationTriangleIcon aria-hidden="true" />未能完成同步</strong>
          <p>{dialog.message}</p>
        </div>
        <div className="air-resume-detail-panel">你可以先处理上述问题，然后点击「重试」重新发起同步。</div>
      </div>
      <div className="air-resume-dialog-foot">
        <button type="button" className="air-button air-button-outline" onClick={closeResumeDialog}>关闭</button>
        <button type="button" className="air-button air-button-primary" onClick={() => void syncCommunication()}>重试</button>
      </div>
    </>
    const result = dialog.result!
    const rows = result.platforms
    const failed = rows.length > 0 && rows.every(row => row.status === 'failed')
    const issues = rows.filter(row => row.status === 'partial' || row.status === 'failed' || row.unidentified)
    const added = result.newResumes
    const receipts = rows.reduce((count, row) => count + (row.newReceipts ?? 0), 0)
    const title = failed ? '简历同步失败'
      : added > 0 ? <>本次新增 <strong>{added}</strong> 份简历</>
      : receipts ? <>新确认 <strong>{receipts}</strong> 人已发简历</>
      : !result.checked ? '暂无可同步的候选人'
      : issues.length ? '暂未发现新简历' : '本次没有新简历'
    return <>
      {header(title)}
      {issues.map(row => <div key={row.platform} className="air-sync-issue">
        <b><ExclamationTriangleIcon aria-hidden="true" />{PLATFORMS[row.platform].label}{row.status === 'failed' ? '同步失败' : row.unresolvedRows ? '有会话未能核对' : '有记录未能核对'}</b>
        <div>{sourcingChannelReason(row.detail) || row.detail}</div>
      </div>)}
      {dialog.expanded && <div className="air-sync-breakdown" id="air-sync-breakdown">
        {rows.map(row => <div key={row.platform}>
          <b><ExclamationTriangleIcon aria-hidden="true" />{PLATFORMS[row.platform].label}</b>
          <span>涉及 {row.checked ?? result.checked} 人{row.scanned != null && `，读取 ${row.scanned} 条记录`}</span>
          {row.status !== 'failed' && <span>{row.newReceipts != null ? `新确认 ${row.newReceipts} 人已发简历` : `新增 ${row.newResumes ?? 0} 份`}</span>}
        </div>)}
      </div>}
      <div className="air-resume-dialog-foot">
        {!failed && rows.length > 0 && <button type="button" className="air-sync-toggle" aria-expanded={!!dialog.expanded}
          aria-controls={dialog.expanded ? 'air-sync-breakdown' : undefined}
          onClick={() => setSyncDialog({ ...dialog, expanded: !dialog.expanded })}>同步详情<ChevronDownIcon aria-hidden="true" /></button>}
        {dialog.phase === 'partial' ? <>
          <button type="button" className="air-button air-button-outline" onClick={closeResumeDialog}>稍后处理</button>
          <button type="button" className="air-button air-button-primary" onClick={() => void syncCommunication()}>重新同步</button>
        </> : <button type="button" className="air-button air-button-primary" onClick={closeResumeDialog}>完成</button>}
      </div>
    </>
  }
  function renderUploadDialog(dialog: UploadDialogState, phase: UploadDialogState['phase']) {
    const subtitle = `目标职位：${dialog.jobName} · 新简历 · 未处理 · 共 ${uploadTotal} 份附件`
    const header = (kind: 'loading' | 'success' | 'warning' | 'error', title: React.ReactNode) => <div className="air-resume-dialog-head">
      {renderStatusIcon(kind)}
      <div className="air-resume-dialog-head-copy">
        <h2 id="air-resume-dialog-title">{title}</h2>
        <p id="air-resume-dialog-subtitle">{subtitle}</p>
      </div>
      {isUploadTerminal(phase) && <button type="button" className="air-resume-dialog-close" aria-label="关闭弹窗" onClick={closeResumeDialog}><Cross2Icon aria-hidden="true" /></button>}
    </div>
    if (phase === 'starting') return <>
      {header('loading', '简历入库')}
      <div className="air-resume-dialog-body" aria-live="polite">
        <div className="air-resume-dialog-lead">
          <strong>正在启动入库任务…</strong>
          <p>正在连接上传服务并准备 {uploadTotal} 份附件简历。</p>
        </div>
        <div className="air-resume-dialog-progress is-indeterminate" role="progressbar" aria-label="简历入库启动进度" aria-valuetext="进行中"><i /></div>
      </div>
      <div className="air-resume-dialog-foot">
        <button type="button" className="air-button air-button-outline" disabled>暂不可停止</button>
      </div>
    </>
    if (phase === 'error') return <>
      {header('error', '简历入库失败')}
      <div className="air-resume-dialog-body" role="alert">
        <div className="air-resume-dialog-lead">
          <strong>{dialog.taskId ? '未能完成入库任务' : '未能启动入库任务'}</strong>
          <p>{dialog.message || '请稍后重试，或确认当前职位与授权状态后再次发起入库。'}</p>
        </div>
        <div className="air-resume-detail-panel">你可以先处理上述问题，然后点击「重试」重新发起入库。</div>
      </div>
      <div className="air-resume-dialog-foot">
        <button type="button" className="air-button air-button-outline" onClick={closeResumeDialog}>关闭</button>
        <button type="button" className="air-button air-button-primary" onClick={() => void uploadReceived()}>重试</button>
      </div>
    </>
    const stopping = phase === 'stopping'
    if (phase === 'running' || stopping) {
      const currentNo = Math.min(uploadProcessed + 1, Math.max(1, uploadTotal))
      return <>
        {header('loading', '简历入库')}
        <div className="air-resume-dialog-body" aria-live="polite">
          <div className="air-resume-dialog-lead">
            <strong>{stopping ? '正在停止上传…' : `正在上传第 ${currentNo} / ${uploadTotal} 份简历…`}</strong>
            <p>{stopping ? '正在等待当前简历上传结束，已处理的简历不受影响。' : '请保持当前页面与浏览器连接，关闭弹窗后任务仍会继续。'}</p>
          </div>
          <div className="air-resume-dialog-progress" role="progressbar" aria-label="简历入库进度" aria-valuemin={0} aria-valuemax={Math.max(1, uploadTotal)} aria-valuenow={uploadProcessed}><i style={{ width: `${uploadTotal ? Math.round(uploadProcessed / uploadTotal * 100) : 0}%` }} /></div>
          <div className="air-resume-detail-panel">
            <div className="air-resume-now-file"><FileTextIcon aria-hidden="true" /><div><span className="air-resume-now-label">正在处理</span><b>{uploadDetail || '正在准备下一份简历…'}</b></div></div>
            <div className="air-resume-detail-note">目标：当前职位 · 新简历 · 未处理</div>
          </div>
          <div className="air-resume-stats" aria-label="入库进度统计">
            <div className="air-resume-stat"><span>新增</span><strong className="is-success">{uploadCounts.succeeded}</strong></div>
            <div className="air-resume-stat"><span>跳过</span><strong>{uploadCounts.skipped}</strong></div>
            <div className="air-resume-stat"><span>失败</span><strong className={uploadCounts.failed ? 'is-danger' : undefined}>{uploadCounts.failed}</strong></div>
          </div>
        </div>
        <div className="air-resume-dialog-foot">
          {!stopping && <button type="button" className="air-button air-button-outline air-resume-dialog-left" onClick={minimizeUploadDialog}>后台运行</button>}
          <button type="button" className="air-button air-button-outline air-resume-dialog-danger" disabled={stopping || !uploadDialog?.taskId} onClick={() => { if (uploadDialog?.taskId) void stopUploadTask(uploadDialog.taskId) }}><StopIcon aria-hidden="true" />{stopping ? '正在停止…' : '停止上传'}</button>
        </div>
      </>
    }
    if (phase === 'stopped') return <>
      {header('warning', '已停止上传')}
      <div className="air-resume-dialog-body">
        <div className="air-resume-dialog-lead">
          <strong>已入库 {uploadCounts.succeeded + uploadCounts.skipped} 份，剩余 {uploadRemaining} 份未处理</strong>
          <p>已完成的简历不受影响；未处理的附件仍保留在待入库列表中。</p>
        </div>
        <div className="air-resume-stats" aria-label="入库结果统计">
          <div className="air-resume-stat"><span>已入库</span><strong className="is-success">{uploadCounts.succeeded}</strong></div>
          <div className="air-resume-stat"><span>跳过</span><strong>{uploadCounts.skipped}</strong></div>
          <div className="air-resume-stat"><span>未处理</span><strong>{uploadRemaining}</strong></div>
        </div>
        {uploadResults.length > 0 && <div className="air-resume-detail-panel">{renderUploadRows(uploadResults)}</div>}
      </div>
      <div className="air-resume-dialog-foot">
        <button type="button" className="air-button air-button-outline" onClick={openUploadRecord}>查看入库记录</button>
        <button type="button" className="air-button air-button-primary" onClick={closeResumeDialog}>完成</button>
      </div>
    </>
    const partial = phase === 'partial'
    return <>
      {header('success', partial ? '部分简历入库失败' : '入库完成')}
      <div className="air-resume-dialog-body">
        {phase === 'success'
          ? <div className="air-resume-dialog-lead"><strong>已成功入库 {uploadCounts.succeeded + uploadCounts.skipped} / {uploadTotal} 份简历</strong><p>候选人附件状态已同步更新。</p></div>
          : <div className="air-resume-dialog-lead"><strong>已处理 {uploadResults.length} / {uploadTotal} 份，其中 {uploadCounts.failed} 份失败</strong><p>失败的附件会保留在待入库列表，可稍后再次发起入库。</p></div>}
        <div className="air-resume-stats" aria-label="入库结果统计">
          <div className="air-resume-stat"><span>新增</span><strong className="is-success">{uploadCounts.succeeded}</strong></div>
          <div className="air-resume-stat"><span>跳过</span><strong>{uploadCounts.skipped}</strong></div>
          <div className="air-resume-stat"><span>失败</span><strong className={uploadCounts.failed ? 'is-danger' : undefined}>{uploadCounts.failed}</strong></div>
        </div>
        {uploadResults.length > 0 && <div className="air-resume-detail-panel">{renderUploadRows(uploadResults)}</div>}
      </div>
      <div className="air-resume-dialog-foot">
        <button type="button" className="air-button air-button-outline" onClick={openUploadRecord}>查看入库记录</button>
        <button type="button" className="air-button air-button-primary" onClick={closeResumeDialog}>完成</button>
      </div>
    </>
  }
  return <section className={`air-sourcing ${compact ? 'is-compact' : ''} ${view === 'requirements' ? 'is-settings-open' : ''}`} aria-label="人才寻聘">
    <section className="air-hunt-progress" aria-label="寻聘进度">
      <header className="air-hunt-progress-header">
        <div className="air-hunt-heading"><h2>寻聘进度</h2><span role="status" className={`air-hunt-tag is-${statusTones[statusLabel]}`}>{statusLabel}</span>
          {displayedRun ? (
          <div className="air-sourcing-run-summary">
            <progress aria-label="本轮达标进度" className={`air-progress-track${batchRunning ? ' is-running' : ''}`} max={sourcingTotalTarget(displayedRun)} value={displayedRun.candidateCount} />
            <span className="air-sourcing-progress-label">达标 <b>{displayedRun.candidateCount}</b> / {sourcingTotalTarget(displayedRun)} 人</span>
            {phaseText && <span className={`air-sourcing-phase is-active${phaseRetrying ? ' is-retry' : ''}`} role="status" aria-live="polite"><span className="air-sourcing-phase-dot" aria-hidden="true" /><span>{phaseText}</span></span>}
            <span className="air-sourcing-run-meta"><span>{executionId !== undefined ? '本次执行' : activeLaunch ? '本轮寻聘' : roundId === 'all' ? '最近一轮' : '所选轮次'}</span><time dateTime={displayedRun.createdAt}>{stamp(displayedRun.createdAt)}</time></span>
          </div>
          ) : activeLaunch ? (
          <div className="air-sourcing-run-summary">
            <progress aria-label="本轮达标进度" className={`air-progress-track${launchPending ? ' is-running' : ''}`} max={Math.max(1, activeLaunch.limit * activeLaunch.platforms.length)} value={0} />
            <span className="air-sourcing-progress-label">达标 <b>0</b> / {activeLaunch.limit * activeLaunch.platforms.length} 人</span>
            {launchPending && <span className="air-sourcing-phase is-active" role="status" aria-live="polite"><span className="air-sourcing-phase-dot" aria-hidden="true" /><span>{launchLabel}</span></span>}
            <span className="air-sourcing-run-meta"><span>{activeLaunch.platforms.map(platform => PLATFORMS[platform].label).join(' / ')}</span></span>
          </div>
          ) : null}
        </div><div className="air-sourcing-context-actions">
        <button type="button" className="air-button air-button-outline" disabled={!jobId} onClick={() => changeView('requirements')}><GearIcon aria-hidden="true" />寻聘设置</button>
        {actionButton()}
      </div></header>
      <div id="air-hunt-progress-body">{displayedRun ? <div className="air-sourcing-run">
          {conclusion && <div className={`air-hunt-conclusion${conclusion.attention ? ' is-attention' : statusLabel === '本轮结束' ? ' is-exhausted' : ''}`} role="status">
            {conclusion.attention ? <ExclamationTriangleIcon aria-hidden="true" /> : statusLabel === '本轮结束' ? <CheckCircledIcon aria-hidden="true" /> : <InfoCircledIcon aria-hidden="true" />}
            <strong>{conclusion.reason}</strong>
            <span>{displayedRun.candidateCount ? `已保留 ${displayedRun.candidateCount} 位达标人选` : displayedRun.scanned === 0 ? '尚未开始初筛' : '本轮暂无达标人选'}{statusLabel === '本轮结束' && '，可调整筛选范围再试。'}</span>
          </div>}
          <div className="air-hunt-metrics" aria-label="本轮寻聘人数">
            <span>已初筛 <b>{displayedRun.scanned ?? '—'}</b></span>
            <span title="完成详情评估后因星级低于本轮达标门槛或核心熔断而跳过的人数">低于门槛（{minimumScoreToStars(sourcingMinimumScore(displayedRun)).toFixed(1)}★）<b>{displayedRun.skippedLowScore ?? '—'}</b></span>
            <span>已达标 <b>{displayedRun.candidateCount}</b></span>
            <span>已打招呼 <b>{displayedRun.greetings?.filter(hasGreeted).length ?? 0}</b></span>
            {batchRunning && (!stageOpen || stageMinimized) && <button type="button" className="air-text-button air-review-link" onClick={() => { setStageOpen(true); setStageMinimized(false) }}><PlayIcon aria-hidden="true" />实时进度</button>}
            {!!(displayedRun.scanned || displayedRun.candidateCount) && <ScreeningButton key={displayedRun.id} run={displayedRun} rpc={rpc} openSignal={screeningSignal} />}
          </div>
          <details className="air-sourcing-execution" key={displayedRun.id}><summary>执行详情</summary>
            <div className="air-sourcing-execution-body">
              <div className="air-hunt-breakdown">
                <span>最低达标星级 {formatStars(minimumScoreToStars(sourcingMinimumScore(displayedRun)))}及以上</span>
                <span>{displayedRun.autoGreet ? '自动打招呼已开启' : '自动打招呼未开启'}</span>
                <span>初筛淘汰 {displayedRun.listRejectedCount == null ? '未记录' : `${displayedRun.listRejectedCount} 人`}</span>
                <span>详情评估 {displayedRun.evaluatedCount == null ? '未记录' : `${displayedRun.evaluatedCount} 人`}</span>
                <span title="包括初筛和详情评估中证据不足、无法可靠读取简历的人选">证据不足 {displayedRun.skippedUnverified ?? 0} 人</span>
                <span title="按跳过原因汇总，包含低于星级门槛、核心熔断、条件不符和证据不足等人选">已跳过 {(displayedRun.skippedLowScore ?? 0) + (displayedRun.skippedByFilters ?? 0) + (displayedRun.skippedUnverified ?? 0) + (displayedRun.skippedHardConditions ?? 0)} 人</span>
              </div>
              {conclusion && displayedRun.channels.filter(c => c.detail && ['stopped', 'failed'].includes(c.status) && !(modelStop && modelCallNotice(c.detail))).map(c =>
                <p className="air-hunt-notice" key={c.platform}>{PLATFORMS[c.platform].label} · {sourcingChannelReason(c.detail, c.errorSummary)}</p>)}
              {conclusion && !displayedRun.channels.some(c => c.detail && ['stopped', 'failed'].includes(c.status)) && <p className="air-hunt-notice">{sourcingRunNotice(displayedRun)}</p>}
              <div className="air-sourcing-channel-status">{displayedRun.channels.map(channel => <span key={channel.platform}><b>{PLATFORMS[channel.platform].label}</b> {channelStates[channel.status]}{channel.limit != null && <> · {channel.candidateCount ?? 0}/{channel.limit} 人</>}</span>)}</div>
              {!!displayedRun.events?.length && <ol className="air-hunt-events" aria-label="寻聘执行动态">
                {displayedRun.events.slice(-5).map((event, index, events) => {
                  const finalNotice = modelStop && index === events.length - 1 && event.source !== 'model'
                    && (event.message === displayedRun.detail || event.message.startsWith('本轮已初筛'))
                  return <li key={index}>
                    <time>{new Date(event.at).toLocaleTimeString('zh-CN', {hour12:false})}</time>
                    <span>{finalNotice ? conclusion.reason : greetingNotice(event.message)}</span>
                  </li>
                })}
              </ol>}
              <details><summary>本轮使用的职位要求与补充</summary><div className="air-sourcing-description">{displayedRun.position?.descriptionHtml ? <JobDescription html={displayedRun.position.descriptionHtml} /> : displayedRun.position?.description || '未保存职位说明'}{displayedRun.supplement && `\n本轮补充：${displayedRun.supplement}`}</div></details>
            </div>
          </details>
        </div>
        : activeLaunch ? <div className="air-sourcing-run" role="status" aria-live="polite" aria-busy={launchPending}>
          <div className="air-hunt-metrics" aria-label="本轮寻聘人数">
            <span>已初筛 <b>0</b></span>
            <span>低于门槛（{minimumScoreToStars(activeLaunch.minimumScore).toFixed(1)}★）<b>0</b></span>
            <span>已达标 <b>0</b></span>
            <span>已打招呼 <b>0</b></span>
          </div>
          {activeLaunch.status === 'confirming' && <p className="air-hunt-notice">启动请求暂未确认，正在核对本轮任务，请勿重复启动。</p>}
          {activeLaunch.status === 'failed' && <p className="air-hunt-notice">{activeLaunch.error ? sourcingChannelReason(activeLaunch.error) : '本轮寻聘未能启动，请重试。'}</p>}
        </div> : <div className="air-hunt-idle"><span>{selectedPlatforms.map(platform => PLATFORMS[platform].label).join(' / ') || (positionLoading ? '正在读取职位发布渠道…' : availablePlatforms.length ? '请选择本轮寻聘平台' : positionChannels?.length ? '当前发布渠道暂不支持自动寻聘' : '当前职位暂无可寻聘的发布渠道')}</span><span>每个平台 {limit} 人 · 共 {limit * selectedPlatforms.length} 人</span><span>最低达标 {Number.isInteger(minimumScore) ? `${formatStars(minimumScoreToStars(minimumScore))}及以上` : '未设置'}</span><span>自动打招呼已开启</span></div>}</div>
    </section>
    {error && <div className="air-alert" role="alert">{error}<button type="button" className="air-text-button" onClick={() => setError('')}>关闭</button></div>}
    {pending && <div className="air-pending"><p>任务启动结果暂未确认，请刷新任务状态后再操作。</p><button type="button" className="air-text-button" disabled={!!busy} onClick={onReconcile}>刷新任务状态</button></div>}
    {!jobId ? <div className="air-sourcing-empty"><h2>从一个在招职位开始</h2><p>选择职位后，自动带入职位说明和招聘要求。补充本轮偏好，即可跨渠道寻聘并比较候选人。</p></div> : <>
      {displayedResults || rounds.length > 0 ? <>
        <div className="air-talent-toolbar">
          <div className="air-talent-heading">
            <div className="air-talent-heading-copy">
              <h2 className="air-talent-title">人才列表 <span>{allCandidates.filter(person => !person.scoring?.needsReview && person.score >= sourcingMinimumScore(person)).length}</span></h2>
              {resumedUpload ? <button type="button" className="air-text-button air-talent-upload-reopen" onClick={reopenUploadDialog}><span className="air-resume-pulse-dot" aria-hidden="true" /><span role="status">{resumeFeedback}</span><span className="air-talent-feedback-label">· 详情</span></button>
                : toolbarUpload && <details className="air-talent-feedback" ref={feedbackMenu} onToggle={event => { if (event.currentTarget.open && filterMenu.current) filterMenu.current.open = false }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false }}>
                <summary aria-label={`${resumeFeedback}，查看详情`}><span role="status">{resumeFeedback}</span><span className="air-talent-feedback-label">详情</span><ChevronDownIcon aria-hidden="true" /></summary>
                <div className="air-talent-feedback-panel"><b>上传进度</b><p>{toolbarUpload.detail}</p></div>
              </details>}
            </div>
            <div className="air-talent-resume-tools" aria-label="平台简历操作">
              {toolbarUploadId ? <button type="button" className="air-button air-button-outline" onClick={() => void stopUploadTask(toolbarUploadId)}><StopIcon aria-hidden="true" />{toolbarUploadStopping ? '正在停止…' : '停止上传'}</button>
                : <div className={`air-resume-split-hint${resumeActionsDisabled ? ' is-disabled' : ''}`} tabIndex={resumeActionsDisabled ? 0 : undefined} aria-label={resumeActionsDisabled ? '平台简历操作暂不可用' : undefined} aria-describedby={resumeActionsDisabled ? 'air-resume-actions-hint' : undefined}>
                  <div className={`air-resume-split-btn${pendingAttachmentIds.length ? ' has-pending' : ''}${resumeActionsDisabled ? ' is-disabled' : ''}`}>
                    {pendingAttachmentIds.length > 0
                      ? <button type="button" className="air-button air-button-outline air-resume-split-main" disabled={resumeActionsDisabled} onClick={() => { if (resumeActionMenu.current) resumeActionMenu.current.open = false; void uploadReceived() }} title={`上传当前筛选列表中 ${pendingAttachmentIds.length} 份未入库附件到 ${jobName} · 新简历 · 未处理`}><UploadIcon aria-hidden="true" />{startingUpload ? '正在启动入库…' : `简历入库（${pendingAttachmentIds.length}）`}</button>
                      : <button type="button" className="air-button air-button-outline air-resume-split-main" disabled={resumeActionsDisabled} onClick={() => { if (resumeActionMenu.current) resumeActionMenu.current.open = false; void syncCommunication() }} title="同步本职位候选人所在平台的已收简历"><ReloadIcon className="air-resume-sync-icon" aria-hidden="true" />{syncingCommunication ? '正在同步…' : '同步平台简历'}</button>}
                    <details className="air-resume-split-menu" ref={resumeActionMenu} onToggle={event => { if (event.currentTarget.open) { if (filterMenu.current) filterMenu.current.open = false; if (feedbackMenu.current) feedbackMenu.current.open = false } }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false }}>
                      <summary className="air-button air-button-outline air-resume-split-toggle" aria-label="更多平台简历操作" aria-disabled={resumeActionsDisabled} onClick={event => { if (resumeActionsDisabled) event.preventDefault() }}><ChevronDownIcon aria-hidden="true" /></summary>
                      <div className="air-resume-split-panel" role="menu">
                        <button type="button" role="menuitem" disabled={resumeActionsDisabled} onClick={() => { if (resumeActionMenu.current) resumeActionMenu.current.open = false; void syncCommunication() }}><ReloadIcon className="air-resume-sync-icon" aria-hidden="true" /><span>{syncingCommunication ? '正在同步…' : '同步平台简历'}</span></button>
                        <button type="button" role="menuitem" disabled={resumeActionsDisabled || !pendingAttachmentIds.length} onClick={() => { if (resumeActionMenu.current) resumeActionMenu.current.open = false; void uploadReceived() }}><UploadIcon aria-hidden="true" /><span>{startingUpload ? '正在启动入库…' : `简历入库（${pendingAttachmentIds.length}）`}</span></button>
                      </div>
                    </details>
                  </div>
                  {resumeActionsDisabled && <span id="air-resume-actions-hint" className="air-start-tooltip" role="tooltip">{resumeActionsDisabledReason}</span>}
                </div>}
            </div>
          </div>
          <div className="air-sourcing-filterbar" aria-label="搜索、筛选与排序候选人">
          <div className="air-sourcing-filter-controls">
            {executionId === undefined && <SelectMenu id="air-filter-round" label="寻聘轮次" value={roundId} onChange={changeRound} options={[{value:'all',label:'寻聘轮次：全部'}, ...rounds.map(round => ({value:round.id,label:roundStamp(round.createdAt)}))]} />}
            <details className={`air-talent-filters${activeFilterCount ? ' is-filtered' : ''}`} ref={filterMenu} onToggle={event => { if (event.currentTarget.open && feedbackMenu.current) feedbackMenu.current.open = false }} onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) event.currentTarget.open = false }}>
              <summary><MixerHorizontalIcon aria-hidden="true" />筛选{activeFilterCount > 0 && <span className="air-talent-filter-count">{activeFilterCount}</span>}<ChevronDownIcon aria-hidden="true" /></summary>
              <div className="air-talent-filter-panel" aria-label="更多筛选条件">
                <div className="air-talent-filter-heading"><b>筛选条件</b><span>选择后立即生效</span></div>
                <div className="air-talent-filter-fields">
                <div><label htmlFor="air-filter-score">匹配星级</label>
            <SelectMenu id="air-filter-score" label="匹配星级" value={filter.score} onChange={value => updateFilter('score', value)} options={[{value:'all',label:'不限'},{value:'86',label:'5.0 星（高度匹配）'},{value:'80',label:'4.5 星及以上'},{value:'74',label:'4.0 星及以上'},{value:'66',label:'3.5 星及以上'},{value:'58',label:'3.0 星及以上'}]} />
                </div><div><label htmlFor="air-filter-communication">沟通情况</label>
            <SelectMenu id="air-filter-communication" label="沟通情况" value={filter.communication} onChange={value => updateFilter('communication', value)} options={[{value:'all',label:'不限'}, ...Object.entries(communicationLabels).map(([value,label]) => ({value,label}))]} />
                </div><div><label htmlFor="air-filter-resume-received">简历接收</label>
            <SelectMenu id="air-filter-resume-received" label="简历接收" value={filter.received ?? 'all'} onChange={value => updateFilter('received', value)} options={[{value:'all',label:'不限'},{value:'received',label:'已收到简历'},{value:'not_received',label:'未收到简历'}]} />
                </div><div><label htmlFor="air-filter-platform">来源平台</label>
            <SelectMenu id="air-filter-platform" label="来源平台" value={filter.platform} onChange={value => updateFilter('platform', value)} options={[{value:'all',label:'不限'}, ...Object.entries(PLATFORMS).map(([value,platform]) => ({value,label:platform.label}))]} />
                </div></div>
                <div className="air-talent-filter-footer"><button type="button" className="air-text-button" disabled={!activeFilterCount} onClick={() => setFilter(emptyFilters)}>清除条件</button><button type="button" className="air-button air-button-outline" onClick={() => { if (filterMenu.current) { filterMenu.current.open = false; filterMenu.current.querySelector('summary')?.focus() } }}>完成</button></div>
              </div>
            </details>
            {hasFilters && <button type="button" className="air-text-button" onClick={resetFilters}>重置</button>}
          </div>
          <div className="air-talent-search-sort">
            <div className="air-talent-search"><MagnifyingGlassIcon aria-hidden="true" /><input ref={candidateSearch} type="search" aria-label="搜索人才" placeholder="搜索姓名、公司、岗位" value={candidateQuery} onChange={event => { setCandidateQuery(event.target.value); setMobileDetail(false) }} onKeyDown={event => { if (event.key === 'Escape') { setCandidateQuery(''); event.stopPropagation() } }} />{candidateQuery && <button type="button" aria-label="清空搜索" title="清空搜索" onClick={() => { setCandidateQuery(''); candidateSearch.current?.focus() }}><Cross2Icon aria-hidden="true" /></button>}</div>
            <SelectMenu id="air-candidate-sort" className="air-talent-sort" label="候选人排序" value={sort} onChange={setSort} align="right" options={[{value:'score-desc',label:'星级从高到低'},{value:'score-asc',label:'星级从低到高'},{value:'newest',label:'最近发现优先'},{value:'coverage-desc',label:'信息完整度优先'}]} />
          </div>
          </div>
        </div>
        <div className={`air-sourcing-results ${mobileDetail ? 'is-detail-open' : ''}`} ref={splitRoot}>
          <div className="air-sourcing-list" ref={listPane} aria-label="候选名单">
            <ul>{candidates.map(person => {
              const personStars = scoreToStars(person.score)
              return <li className={`air-sourcing-person-row${selected?.resultKey === person.resultKey ? ' is-selected' : ''}`} key={person.resultKey}>
              <div className={`air-sourcing-person ${selected?.resultKey === person.resultKey ? 'is-selected' : ''}`}>
                <div className="air-sourcing-person-heading"><span className="air-sourcing-person-identity"><button type="button" className="air-sourcing-person-select" aria-pressed={selected?.resultKey === person.resultKey} aria-label={`查看${person.name}的候选人详情，评级 ${formatStars(personStars)}`} onClick={() => selectCandidate(person.resultKey)}><b>{person.name}</b></button>{renderPlatformTag(person.platform)}</span>{renderStarPill(personStars, { size: 12, tone: person.scoring?.needsReview ? 'low' : undefined })}</div>
                <div className="air-person-overview">{candidateBasics(person)}<div className="air-person-histories">{historySummary(person.listProfile, 'work')}{historySummary(person.listProfile, 'education')}</div></div>
                <div className="air-person-footer">{resumeProgress(person, 'chips')}{!!person.resumeAttachments?.length && resumeDownload(person)}</div>
              </div>
            </li>})}</ul>
            {!candidates.length && <div className="air-sourcing-empty-result"><h3>{loading && !displayedResults ? '正在读取轮次结果…' : searchTerms.length ? '暂无符合搜索条件的人选' : hasFilters ? '暂无符合筛选的人选' : batchRunning ? '正在寻找合适的人选' : roundId === 'all' ? '该职位尚无候选人' : '本轮尚无候选人'}</h3><p>{loading && !displayedResults ? '结果正在读取，请稍候。' : hasFilters ? '试试其他关键词或筛选条件，或查看全部候选人。' : batchRunning ? '结果会陆续出现在这里，可以先查看寻聘设置。' : displayedRun ? '可在执行详情中查看各渠道的寻聘记录。' : '按职位要求开始寻聘后，候选人将显示在这里。'}</p>{hasFilters && <button type="button" className="air-text-button" onClick={resetFilters}>查看全部</button>}</div>}
          </div>
          {!compact && <div className="air-sourcing-splitter" ref={splitHandle} role="separator" aria-orientation="vertical" aria-label="调整候选列表与简历详情的宽度" tabIndex={0} title="左右拖动调整宽度，也可使用方向键" />}
          {candidate ? <article className="air-sourcing-detail" tabIndex={-1} ref={detailPane} key={selected?.resultKey} aria-label={`${candidate.name}的候选人详情`}>
            <header className="air-sourcing-detail-header">
              <button type="button" className="air-text-button air-sourcing-back" onClick={() => setMobileDetail(false)}><ArrowLeftIcon aria-hidden="true" />候选名单</button>
              <div className="air-sourcing-detail-title">
                <div className="air-sourcing-detail-main">
                  <div className="air-sourcing-detail-identity">
                    <h3>{candidate.name}{renderPlatformTag(candidate.platform)}</h3>
                    <p className="air-sourcing-caption">{selected && <time dateTime={selected.roundCreatedAt}>{stamp(selected.roundCreatedAt)} 获取</time>}<span>{candidate.scope === 'summary' ? '平台列表信息' : '在线简历'}</span></p>
                  </div>
                  {!!candidate.fields.length && <dl className="air-sourcing-facts">{candidate.fields.map((field, index) => <div key={index} className={PRIMARY_FIELDS.has(field.label) ? 'is-primary' : ''} title={`${field.label}：${field.value}`}><dt className={SELF_DESCRIBING_FIELDS.has(field.label) ? 'is-sr-hint' : ''}>{field.label}</dt><dd>{field.value}</dd></div>)}</dl>}
                </div>
                {(() => {
                  const candidateStars = scoreToStars(candidate.score)
                  return <div className={`air-detail-star-box${candidate.scoring?.needsReview ? ' is-review' : ''}`} aria-label={`匹配评级 ${formatStars(candidateStars)}`}>
                    <div className="air-detail-star-top">
                      {renderStarIcons(candidateStars, 16)}
                      <strong className="air-detail-star-val">{candidateStars.toFixed(1)}<small>星</small></strong>
                    </div>
                    <span className="air-detail-star-label">{candidate.scoring?.needsReview ? '待核实 · 未达标' : starLevelLabel(candidateStars)}</span>
                  </div>
                })()}
              </div>
              <div className="air-sourcing-detail-bar">
                <nav className="air-sourcing-detail-nav" aria-label="候选人详情内容"><div>{(['analysis', 'resume'] as const).map(value => <button key={value} type="button" aria-pressed={detail === value} onClick={() => setDetail(value)}>{value === 'analysis' ? '匹配分析' : '已读简历'}</button>)}</div></nav>
                <div className="air-sourcing-detail-bar-right">
                  {resumeProgress(candidate, 'stepper')}
                  {candidate.profileUrl && <a className="air-detail-external-link" href={candidate.profileUrl} target="_blank" rel="noreferrer noopener">去平台查看 <ExternalLinkIcon aria-hidden="true" /></a>}
                </div>
              </div>
            </header>
            <div className="air-sourcing-detail-body">
              {detail === 'analysis' ? <>
                {(() => {
                  const criteriaMap = new Map(displayedDetail?.requirements?.criteria.map(c => [c.id, c]))
                  const coreRows = candidate.assessments.filter(a => {
                    const t = criteriaMap.get(a.criterionId)?.tier
                    return !t || t === 'core' || t === 'must'
                  })
                  const bonusRows = candidate.assessments.filter(a => criteriaMap.get(a.criterionId)?.tier === 'bonus')
                  const matchCnt = coreRows.filter(a => a.state === 'match').length
                  const partialCnt = coreRows.filter(a => a.state === 'partial').length
                  const mismatchCnt = coreRows.filter(a => a.state === 'mismatch').length
                  const unknownCnt = coreRows.filter(a => a.state === 'unknown').length
                  const coreTotal = coreRows.length
                  const bonusHit = bonusRows.filter(a => a.state === 'match' || a.state === 'partial').length
                  return <div className="air-sourcing-score">
                    <div className="air-sourcing-score-row">
                      <div className="air-sourcing-score-stats">
                        {coreTotal > 0 ? <>
                          <span className="air-hit-label">核心要求命中：</span>
                          <span className="air-hit-dot"><i className="is-match" aria-hidden="true" />符合 <b>{matchCnt}</b></span>
                          <span className="air-hit-dot"><i className="is-partial" aria-hidden="true" />部分符合 <b>{partialCnt}</b></span>
                          {mismatchCnt > 0 && <span className="air-hit-dot"><i className="is-mismatch" aria-hidden="true" />不符 <b>{mismatchCnt}</b></span>}
                          {unknownCnt > 0 && <span className="air-hit-dot"><i className="is-unknown" aria-hidden="true" />未提及 <b>{unknownCnt}</b></span>}
                          {bonusRows.length > 0 && <><span className="air-score-sep" aria-hidden="true">|</span><span>加分项 <b className="is-bonus">{bonusHit}/{bonusRows.length}</b></span></>}
                        </> : <span>证据覆盖 <b className="is-coverage">{candidate.coverage}%</b></span>}
                      </div>
                      <details className="air-sourcing-score-rule">
                        <summary>评级规则</summary>
                        <p>AI 对各维度做「符合 / 部分符合 / 不符 / 未提及」定性判断，由系统按关键与常规权重确定性换算为 1.0–5.0 星（含半星）。加分项只提星不降星；5.0 星代表核心全面符合且有亮点，无需 100% 完美。{candidate.scoring?.needsReview ? '重要条件或核心证据不足，未达标。' : ''}</p>
                      </details>
                    </div>
                    {coreTotal > 0 && <div className="air-ratio-bar" aria-hidden="true">
                      {matchCnt > 0 && <span className="is-match" style={{ width: `${(matchCnt / coreTotal) * 100}%` }} />}
                      {partialCnt > 0 && <span className="is-partial" style={{ width: `${(partialCnt / coreTotal) * 100}%` }} />}
                      {mismatchCnt > 0 && <span className="is-mismatch" style={{ width: `${(mismatchCnt / coreTotal) * 100}%` }} />}
                      {unknownCnt > 0 && <span className="is-unknown" style={{ width: `${(unknownCnt / coreTotal) * 100}%` }} />}
                    </div>}
                    {candidate.scoring?.needsReview && <p className="air-sourcing-score-warn">重要条件或核心证据不足，未达标。</p>}
                  </div>
                })()}
                {(() => {
                  const { points, matchedAny } = buildAnalysisPoints(candidate, displayedDetail?.requirements)
                  const showList = points.length > 1 || (points.length === 1 && matchedAny)
                  const hasMore = points.length > 3
                  return <div className="air-sourcing-analysis">
                    <h4>AI 匹配要点</h4>
                    <div className="air-sourcing-analysis-card">
                      {showList ? <>
                        <ul className="air-sourcing-analysis-list air-sourcing-analysis-preview">{points.slice(0, 3).map(renderAnalysisPoint)}</ul>
                        {hasMore && <details className="air-sourcing-analysis-more"><summary><span className="air-sourcing-expand">查看完整分析（共 {points.length} 条）</span><span className="air-sourcing-collapse">收起分析</span><ChevronDownIcon aria-hidden="true" /></summary><ul className="air-sourcing-analysis-list">{points.map(renderAnalysisPoint)}</ul></details>}
                      </> : <>
                        <p className="air-sourcing-analysis-text air-sourcing-analysis-preview">{candidate.analysis || '暂无综合分析'}</p>
                        {!!candidate.analysis && candidate.analysis.length > 120 && <details className="air-sourcing-analysis-more"><summary><span className="air-sourcing-expand">查看完整分析</span><span className="air-sourcing-collapse">收起分析</span><ChevronDownIcon aria-hidden="true" /></summary><p className="air-sourcing-analysis-text">{candidate.analysis}</p></details>}
                      </>}
                    </div>
                  </div>
                })()}
                {!!displayedDetail?.requirements?.supplementCoverage?.length && <details className="air-sourcing-analysis"><summary>本轮补充要求的评估方式</summary><ul>{displayedDetail.requirements.supplementCoverage.map((item, index) => <li key={index}><b>{item.quote}</b><p>{item.reason || [...item.criterionIds.map(id => displayedDetail.requirements?.criteria.find(criterion => criterion.id === id)?.label), ...item.listFields.map(field => ({ age: '年龄', education: '学历', experience: '工作年限', city: '工作城市', company: '任职公司', salary: '薪资' })[field])].filter(Boolean).join('、')}</p></li>)}</ul></details>}
                <div className="air-sourcing-section-title"><h4>{candidate.assessments.length > 0 ? `逐项匹配（${candidate.assessments.length} 项）` : '逐项匹配'}</h4><span className="air-sourcing-caption">展开查看证据与职位依据</span></div>
                {renderAssessments(candidate.assessments, displayedDetail?.requirements)}
                {!candidate.assessments.length && <p className="air-sourcing-caption">暂无逐项匹配依据，请结合已读简历核实。</p>}
              </> : <div className="air-sourcing-resume-section"><div className="air-sourcing-caption air-resume-meta"><span>{candidate.scope === 'summary' ? '仅取得列表摘要' : '平台在线简历'}</span><div className="air-resume-attachments"><span>{candidate.resumeAttachments?.length ? `已取得 ${candidate.resumeAttachments.length} 份附件` : '尚未取得附件'}</span>{selected && attachmentDownload({ ...selected, resumeAttachments: candidate.resumeAttachments })}</div>{candidate.resumeTruncated && <span>原文仅保留前 30,000 字符</span>}<time>{stamp(candidate.collectedAt)}</time></div><pre className="air-sourcing-resume">{candidate.resumeText || '暂无已读简历原文'}</pre></div>}
            </div>
            <footer className="air-sourcing-detail-footer"><span>{candidateIndex + 1} / {candidates.length} 条评估</span><div><button type="button" className="air-detail-pager-btn" aria-label="上一位候选人" disabled={candidateIndex <= 0} onClick={() => selectCandidate(candidates[candidateIndex - 1].resultKey)}><ArrowLeftIcon aria-hidden="true" /><span>上一位</span></button><button type="button" className="air-detail-pager-btn" aria-label="下一位候选人" disabled={candidateIndex >= candidates.length - 1} onClick={() => selectCandidate(candidates[candidateIndex + 1].resultKey)}><span>下一位</span><ArrowRightIcon aria-hidden="true" /></button></div></footer>
          </article> : <div className="air-sourcing-detail-placeholder"><p>{selected ? detailLoading ? '正在读取候选人详情…' : '详情暂未读取完成。' : '选中候选人后，在这里查看基本信息、匹配分析和已读简历。'}</p>{selected && !detailLoading && <button type="button" className="air-text-button" onClick={() => setReload(value => value + 1)}>重试读取详情</button>}</div>}
        </div>
      </> : initialResultsLoading ? <div className="air-sourcing-skeleton" aria-busy="true" aria-label="正在读取寻聘记录">
        {[0, 1, 2, 3].map(i => <div className="air-sourcing-skeleton-row" key={i}><span className="air-skel-bar is-title" /><span className="air-skel-bar is-meta" /><span className="air-skel-bar is-body" /></div>)}
      </div> : <div className="air-sourcing-empty" aria-busy={loading}><h3>{loading ? '正在读取寻聘记录…' : '候选人将保存在这里'}</h3><p>{executionId !== undefined ? '这里仅展示当前对话本次寻聘找到的候选人。' : '按职位要求开始寻聘后，即可查看候选人和匹配分析。'}</p>{executionId === undefined && roundId !== 'all' && <button type="button" className="air-text-button" onClick={() => changeRound('all')}>查看全部轮次</button>}{!loading && <button type="button" className="air-button air-button-primary" onClick={() => changeView('requirements')}>设置本轮寻聘</button>}</div>}
    </>}
    {jobId && view === 'requirements' && <SettingsPanel compact={compact} title="寻聘设置" onClose={() => changeView('results')}><div className="air-sourcing-requirements">
      <div className="air-sourcing-brief">
        <div className="air-sourcing-section-title"><h3>{jobName}</h3></div>
        <section className="air-sourcing-requirement-section" aria-label="硬性条件" aria-busy={positionLoading}>
          <label className="air-label" htmlFor="air-sourcing-basic-requirements">硬性条件</label>
          <textarea id="air-sourcing-basic-requirements" className="air-sourcing-readonly" rows={4} readOnly disabled value={positionLoading ? '正在从薪人薪事读取…' : basicFields.length ? basicFields.map(field => `${field.label}：${field.value}`).join('\n') : '该职位暂无硬性条件'} />
        </section>
        <section className="air-sourcing-requirement-section" aria-label="职位描述">
          <label className="air-label" htmlFor="air-sourcing-job-description">职位描述</label>
          <textarea id="air-sourcing-job-description" rows={8} maxLength={20000} disabled={locked || positionLoading || position?.id !== jobId} aria-busy={positionLoading} value={positionLoading ? '' : descriptionText ?? ''} onChange={e => { setJobDescription(e.target.value); persistSettings({ jobDescription: e.target.value }) }} placeholder={positionLoading ? '正在从薪人薪事读取…' : '请输入职位职责和任职要求'} />
        </section>
        <section className="air-sourcing-requirement-section" aria-label="补充要求/加分项">
          <label className="air-label" htmlFor="air-sourcing-supplement">补充要求/加分项 <span className="air-sourcing-caption">选填</span></label>
          <textarea id="air-sourcing-supplement" rows={3} maxLength={4000} disabled={locked || positionLoading || position?.id !== jobId} value={supplement} onChange={e => { setSupplement(e.target.value); persistSettings({ supplement: e.target.value }) }} placeholder="例如：优先看独立负责过核心模块的人。留空则按职位已有要求寻聘。" />
        </section>
      </div>
      <div className="air-sourcing-settings">
        <fieldset className="air-sourcing-settings-field" disabled={locked || positionLoading}><legend className="air-label">招聘平台</legend><div className="air-sourcing-platform-options">{availablePlatforms.map(platform => <label className="air-sourcing-channel" key={platform}><input type="checkbox" checked={selectedPlatforms.includes(platform)} onChange={e => { const next = e.target.checked ? [...new Set([...platforms, platform])] : platforms.filter(row => row !== platform); setPlatforms(next); persistSettings({ platforms: next }) }} /><span>{PLATFORMS[platform].label}</span></label>)}</div>
          {!availablePlatforms.length && <p className="air-sourcing-caption">{positionLoading ? '正在读取当前职位的发布渠道…' : positionChannels?.length ? '当前发布渠道暂不支持自动寻聘，目前支持猎聘和 BOSS 直聘。' : positionChannels ? '当前职位暂无发布渠道，请先在薪人薪事设置后刷新。' : '发布渠道信息尚未读取，请完全退出并重开薪灵后刷新。'}</p>}
        </fieldset>
        <div className="air-sourcing-settings-field">
          <div className="air-sourcing-setting-row"><label className="air-label" htmlFor="air-sourcing-limit">目标打招呼人数</label><div className={`air-number-field${validLimit ? '' : ' is-invalid'}`}><input id="air-sourcing-limit" type="number" min={1} max={SOURCING_MAX_LIMIT} step={1} disabled={locked || positionLoading || position?.id !== jobId} value={Number.isNaN(limit) ? '' : limit} aria-invalid={!validLimit} aria-describedby="air-sourcing-limit-help" onChange={e => { const next = e.target.value ? Number(e.target.value) : NaN; setLimit(next); if (Number.isInteger(next) && next >= 1 && next <= SOURCING_MAX_LIMIT) persistSettings({ limit: next }) }} /><span>人</span></div></div>
          <p id="air-sourcing-limit-help" className={`air-sourcing-caption${validLimit ? '' : ' is-invalid'}`}>{validLimit ? `每个平台分别计算，单轮最多 ${SOURCING_MAX_LIMIT} 人，超量可能触发账号封控。达标后自动打招呼，已沟通的不重复发送。${limit > 50 ? ' 超过 50 人建议分批错峰运行，并注意平台账号自身每日额度；长任务期间每 20–40 分钟会自动休息 2–10 分钟。' : ''}` : `请输入 1–${SOURCING_MAX_LIMIT} 之间的整数。`}</p>
        </div>
        <div className="air-sourcing-settings-field">
          <div className="air-sourcing-setting-row">
            <label className="air-label" id="air-sourcing-minimum-stars-label">最低达标星级</label>
            <span className="air-sourcing-caption">达到即保存并自动打招呼</span>
          </div>
          {(() => {
            const currentStars = minimumScoreToStars(Number.isInteger(minimumScore) ? minimumScore : DEFAULT_MINIMUM_SCORE)
            const activePreset = STAR_THRESHOLD_PRESETS.find(p => p.stars === currentStars) ?? STAR_THRESHOLD_PRESETS[1]
            const disabled = locked || positionLoading || position?.id !== jobId
            return <>
              <div className="air-star-tier-grid" role="radiogroup" aria-labelledby="air-sourcing-minimum-stars-label">
                {STAR_THRESHOLD_PRESETS.map(preset => {
                  const selectedPreset = activePreset.stars === preset.stars
                  return <button
                    key={preset.stars}
                    type="button"
                    role="radio"
                    aria-checked={selectedPreset}
                    disabled={disabled}
                    className={`air-star-tier-opt${selectedPreset ? ' is-selected' : ''}`}
                    onClick={() => { setMinimumScore(preset.minimumScore); persistSettings({ minimumScore: preset.minimumScore }) }}
                  >
                    <span className="air-star-tier-head">
                      <span className="air-star-tier-title">
                        <span className={`air-card-radio${selectedPreset ? ' is-checked' : ''}`} aria-hidden="true">
                          {selectedPreset && <CheckIcon />}
                        </span>
                        <strong>{preset.label}</strong>
                      </span>
                      <span className={`air-star-tier-badge${preset.badge === '推荐' ? ' is-rec' : ''}`}>{preset.badge}</span>
                    </span>
                    {renderStarIcons(preset.stars, 13)}
                    <small>{preset.desc}</small>
                  </button>
                })}
              </div>
            </>
          })()}
        </div>
        <div className="air-sourcing-settings-field">
          <div className="air-sourcing-setting-row">
            <span id="air-sourcing-eval-mode-label" className="air-label">评估模式</span>
          </div>
          <div className="air-star-tier-grid is-two-col" role="radiogroup" aria-labelledby="air-sourcing-eval-mode-label">
            <button
              type="button"
              role="radio"
              aria-checked={!deepThinking}
              disabled={locked || positionLoading || position?.id !== jobId}
              className={`air-star-tier-opt${!deepThinking ? ' is-selected' : ''}`}
              onClick={() => { if (deepThinking) { setDeepThinking(false); persistSettings({ deepThinking: false }) } }}
            >
              <span className="air-star-tier-title">
                <span className={`air-card-radio${!deepThinking ? ' is-checked' : ''}`} aria-hidden="true">
                  {!deepThinking && <CheckIcon />}
                </span>
                <strong>快速模式</strong>
              </span>
              <small>更快完成评分，适合批量寻聘</small>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={deepThinking}
              disabled={locked || positionLoading || position?.id !== jobId}
              className={`air-star-tier-opt${deepThinking ? ' is-selected' : ''}`}
              onClick={() => { if (!deepThinking) { setDeepThinking(true); persistSettings({ deepThinking: true }) } }}
            >
              <span className="air-star-tier-title">
                <span className={`air-card-radio${deepThinking ? ' is-checked' : ''}`} aria-hidden="true">
                  {deepThinking && <CheckIcon />}
                </span>
                <strong>深度思考</strong>
              </span>
              <small>分析更细致，约 30–60 秒/人</small>
            </button>
          </div>
          {position?.id === jobId && !positionLoading && <FastModelPicker key={jobId} position={position}
            mode={deepThinking ? 'deep' : 'fast'} rpc={rpc} disabled={locked || pending} saving={savingModel} onSave={saveFastModel} />}
        </div>
      </div>
    </div><footer className="air-sourcing-settings-actions"><span className="air-sourcing-settings-summary">{[selectedPlatforms.map(p => PLATFORMS[p].label).join(' / ') || '未选平台', `${limit} 人`, `${minimumScoreToStars(Number.isInteger(minimumScore) ? minimumScore : DEFAULT_MINIMUM_SCORE).toFixed(1)} 星及以上`, deepThinking ? '深度思考' : (position?.settings?.fastModel?.model ? `快速模式 · ${position.settings.fastModel.model}` : '快速模式'), '设置自动保存'].join(' · ')}</span>{actionButton(true)}</footer></SettingsPanel>}
    {stageOpen && (displayedRun || activeLaunch) && (
      <SourcingStageOverlay
        jobName={jobName}
        run={displayedRun}
        launch={activeLaunch}
        phaseText={phaseText}
        rpc={rpc}
        minimized={stageMinimized}
        onMinimize={() => setStageMinimized(true)}
        onRestore={() => setStageMinimized(false)}
        onClose={() => { setStageOpen(false); setStageMinimized(false) }}
        onOpenScreening={() => setScreeningSignal(value => value + 1)}
        onStop={currentActive ? () => { void stopSourcing() } : undefined}
        stopping={actionStopping}
        slowModelHint={!deepThinking && !position?.settings?.fastModel && position?.assessmentModelInfo?.supportsThinkingOff === false}
        slowModelName={position?.assessmentModelInfo?.model}
        onStopAndOpenSettings={() => {
          if (currentActive) void stopSourcing()
          setStageOpen(false)
          setStageMinimized(false)
          changeView('requirements')
        }}
      />
    )}
    {resumeDialogVisible && (
      <div className="air-resume-dialog-backdrop" onClick={event => { if (event.target === event.currentTarget) closeResumeDialog() }}>
        <div className={`air-resume-dialog-card${syncDialog?.result ? ' air-sync-result' : ''}`} role="dialog" aria-modal="true" aria-labelledby="air-resume-dialog-title" aria-describedby="air-resume-dialog-subtitle" tabIndex={-1} ref={resumeDialogCard}>
          {syncDialog ? renderSyncDialog(syncDialog) : uploadDialog && uploadPhase ? renderUploadDialog(uploadDialog, uploadPhase) : null}
        </div>
      </div>
    )}
    {resumeRecord && (() => {
      const counts = uploadResultCounts(resumeRecord.results)
      return <>
        <div className="air-resume-record-backdrop" onClick={closeUploadRecord} />
        <aside className="air-resume-drawer" role="dialog" aria-modal="true" aria-labelledby="air-resume-records-title" tabIndex={-1} ref={resumeRecordCard}>
          <div className="air-resume-drawer-head">
            <h3 id="air-resume-records-title">入库记录</h3>
            <button type="button" className="air-resume-dialog-close" aria-label="关闭入库记录" onClick={closeUploadRecord}><Cross2Icon aria-hidden="true" /></button>
          </div>
          <div className="air-resume-drawer-meta">任务 {resumeRecord.id} · {resumeRecord.time}<br />{resumeRecord.jobName} · 新简历 · 未处理</div>
          <div className="air-resume-drawer-summary">
            <span className="air-resume-badge is-success">新增 {counts.succeeded}</span>
            <span className="air-resume-badge">跳过 {counts.skipped}</span>
            {counts.failed > 0 && <span className="air-resume-badge is-danger">失败 {counts.failed}</span>}
            {resumeRecord.pendingLeft > 0 && <span className="air-resume-badge is-warning">未处理 {resumeRecord.pendingLeft}</span>}
          </div>
          <div className="air-resume-drawer-files">
            {resumeRecord.results.length ? resumeRecord.results.map((file, index) => {
              const stage = UPLOAD_STAGE[file.stage] ?? UPLOAD_STAGE.sending
              return <div className="air-resume-drawer-file" key={file.key || `${file.name}:${index}`}>
                <FileTextIcon aria-hidden="true" />
                <div className="air-resume-drawer-file-main">
                  <div className="air-resume-drawer-file-name">{file.name || '未命名附件'}</div>
                  <div className="air-resume-drawer-file-note">{file.detail || ''}</div>
                </div>
                <span className={`air-resume-badge is-${stage.tone}`}>{stage.label}</span>
              </div>
            }) : <div className="air-resume-drawer-empty">本次任务暂无已处理记录</div>}
          </div>
        </aside>
      </>
    })()}
  </section>
}

function SettingsPanel({ compact, title, onClose, children }: { compact: boolean; title: string; onClose: () => void; children: React.ReactNode }) {
  return compact ? <section className="air-compact-settings" aria-label={title}><header><button type="button" className="air-text-button" onClick={onClose}><ArrowLeftIcon aria-hidden="true" />返回人才列表</button><h2>{title}</h2></header>{children}</section>
    : <SidePanel title={title} onClose={onClose} className="air-sourcing-settings-panel">{children}</SidePanel>
}
