import { screeningWriter } from '../screening-review.js'
import { SourcingGreeting, sourcingGreetingSpec } from '../sourcing-greeting.js'
import type { GreetingPolicy } from '../greeting-policy.js'
import { z } from 'zod'
import { candidateListProfile } from '../candidate-list-profile.js'
import { pageSpec, rubricRequirementsSpec, selectionSpec, readResumeSpec, recordSpec } from './contracts.js'
import { sourcingSystem } from './prompts.js'
import { AgentBrowserTools } from '../agent-browser-tools.js'
import type { BrowserAgentTool, BrowserAgentResult } from '../browser-agent.js'
import type { BrowserAgentRunner } from '../host-browser-agent.js'
import type { McpToolInfo } from '../browser-client.js'
import type { DeveloperLog } from '../developer-log.js'
import { Store, hash } from '../store.js'
import { assertCandidateQuote } from '../candidate-evidence.js'
import { candidateProfile } from '../candidate-profile.js'
import { platformIdentityKey } from '../candidate-identity.js'
import type { PlatformCandidateIdentity } from '../../shared/workbench.js'
import { itemText, normalized, readableIdentityRef, safePageUrl, statesOf } from '../page-actions.js'
import { safeError } from '../task-error.js'
import { assessCandidate, assertSourcingNavigation, inspectedSourcingClose, assertSourcingResumeDetail, mergeSourcingResumeParts, sourcingResumeDialog, sourcingResumeParts, SourcingSearchTracker } from '../sourcing-policy.js'
import { PLATFORMS } from '../../shared/workbench.js'
import type { BossFeed, SourcingJob, SourcingListAssessment } from '../../shared/sourcing.js'
import { formatStars, minimumScoreToStars, scoreToStars, sourcingMinimumScore, sourcingTotalTarget, sourcingQualifiedCount } from '../../shared/sourcing-score.js'
import { supplementParts } from './matching-skill.js'
import { deriveSourcingSearchFilters, hasSourcingPositionSelector, isSourcingFilterControl, sourcingSearchConfirmationSpec, verifySourcingExhaustion, verifySourcingSearchFilters, verifySourcingSearchPosition } from '../sourcing-search.js'
import { browserFailureCode, browserFailureReason } from '../browser-errors.js'
import { sourcingAssessmentDiagnostic, sourcingTargetDiagnostic } from '../sourcing-diagnostics.js'
import { recruitmentPlatform } from '../platforms/registry.js'
import { isPageBridgeUnavailable, recoverableSourcingPageFailure } from './page-recovery.js'
import { SourcingHandoff } from './browser.js'
import { runSourcingWorkflow } from './fast-runner.js'
import { AssessmentRetryFailed, evaluateSources, FAST_CUTOFF_REASON, judgementAnalysis } from './evaluator.js'
import { sourcingMode, sourcingEntry, isSourcingDocument, assertRecommendationPage, assertRecommendationNavigation, bootstrapSourcing, waitForSourcingEntry } from './source.js'
import { assessCandidateFilters, candidateFilterFailure } from './candidate-filters.js'
import { defineRubric } from './rubric.js'
import { assessListCandidate, listAssessmentFailure } from './list-screening.js'
import { resolveSalaryAssessment } from './salary.js'
import { visualResumeReader } from './visual-resume.js'
import { readCapturedFile } from '../file-transfer.js'
import { assertPlatformPageLogin, isPlatformLoginRequired, isPlatformRiskControl } from '../platform-login.js'
import { SourcingPacer, isSourcingSafetyLimit } from './safety-pacing.js'


const now = () => new Date().toISOString()
type SessionOptions = {
  job: SourcingJob; channel: SourcingJob['channels'][number]; quota: number; before: number; previous: Set<string>
  store: Store; signal: AbortSignal; agent: BrowserAgentRunner; logger?: DeveloperLog
  call: (tool: string, args?: Record<string, unknown>, signal?: AbortSignal) => Promise<any>
  listTools: (signal?: AbortSignal) => Promise<McpToolInfo[]>
  greetingPolicy?: Partial<GreetingPolicy>
  save(job: SourcingJob): Promise<void>
  progress(job: SourcingJob, phase: string, message: string): Promise<void>
}
/** One channel owns policy and business hooks. The agent and its optional
 * collection tool share this state and the same durable write protections. */
export async function createSourcingSession(ctx: SessionOptions) {
  // A new document needs fresh refs, filters, driver and position proofs. Only
  // channel-level accounting, pacing and completed decisions survive the reload.
  const label = PLATFORMS[ctx.channel.platform].label + (sourcingMode(ctx.job) === 'recommend' ? '推荐页' : '搜索页')
  const pacer = new SourcingPacer(ctx.channel.platform, ctx.quota)
  const rejected = new Set<string>(), scanned = new Set<string>()
  const deadline = Date.now() + Math.max(60 * 60 * 1000, ctx.quota * 4 * 60 * 1000)
  const start = (tabId?: number) => createAttempt(ctx, pacer, rejected, scanned, deadline, tabId)
  let attempt = await start()
  return {
    complete: () => attempt.complete(),
    failureDetail: () => attempt.failureDetail(),
    finish: () => attempt.finish(),
    run: async () => {
      for (let retry = 0; ; retry++) {
        let result: BrowserAgentResult | undefined, failure: unknown
        try { result = await attempt.run() } catch (error) { failure = error }
        ctx.signal.throwIfAborted()
        const reason = failure ?? (attempt.stopReason() || result?.message)
        if (!attempt.complete() && recoverableSourcingPageFailure(reason)) {
          if (ctx.channel.platform === 'boss' && isPageBridgeUnavailable(reason) && sourcingMode(ctx.job) === 'recommend') {
            const detail = 'BOSS 推荐列表通信中断，未自动刷新。请检查薪招扩展和推荐页后重试，已有结果已保留'
            ctx.channel.status = 'stopped'
            ctx.channel.detail = detail
            await ctx.progress(ctx.job, 'searching', detail)
            return { status: 'stopped' as const, message: detail, turns: result?.turns ?? 0, modelMs: result?.modelMs ?? 0, toolMs: result?.toolMs ?? 0 }
          }
          if (retry === 0 && Date.now() < deadline) {
            const tabId = await attempt.reload()
            if (tabId !== undefined) {
              attempt = await start(tabId)
              continue
            }
          } else if (retry > 0) {
            const detail = isPageBridgeUnavailable(reason)
              ? `浏览器扩展与${PLATFORMS[ctx.channel.platform].label}页面通信中断，自动重试后仍无法恢复，请确认扩展已启用并刷新页面后重试。已有结果已保留`
              : `自动刷新并重试后仍无法继续，请检查${label}和当前职位。已有结果已保留`
            ctx.channel.status = 'stopped'
            ctx.channel.detail = detail
            await ctx.progress(ctx.job, 'searching', detail)
            return { status: 'stopped' as const, message: detail, turns: result?.turns ?? 0, modelMs: result?.modelMs ?? 0, toolMs: result?.toolMs ?? 0 }
          }
        }
        attempt.publishStop()
        if (!result) throw failure
        return result
      }
    },
  }
}

async function createAttempt(ctx: SessionOptions, pacer: SourcingPacer, rejected: Set<string>, scanned: Set<string>, deadline: number, retryTab?: number) {
  const { job, channel, quota, before, previous, agent } = ctx
  let stopReason = ''
  const pause = new AbortController()
  const signal = AbortSignal.any([ctx.signal, pause.signal])
  const checkPage = (page: unknown) => {
    try { assertPlatformPageLogin(page, channel.platform) }
    catch (error) {
      if (isPlatformRiskControl(error) || isPlatformLoginRequired(error)) pause.abort(error)
      throw error
    }
  }
  const saveReview = screeningWriter(ctx.store, job)
  const minimumScore = sourcingMinimumScore(job), totalTarget = sourcingTotalTarget(job)
  const qualifiedCount = () => sourcingQualifiedCount(job)
  let done = false, searchReady = false, positionSelectorSeen = false
  let preparedSearch: { tabId: number; documentId?: string } | undefined
  let phase: 'preparing' | 'searching' | 'reading' | 'evaluating' | 'greeting' = job.requirements ? 'searching' : 'preparing'
  let lastIssue = ''
  let previewEvidence: { tabId: number; snapshotId: string; name: string; refs: string[]; text: string } | undefined
  const searchTracker = new SourcingSearchTracker(() => job.requirements?.keyword ?? '')
  const platformPositions = job.platformJobs?.[channel.platform]
  const platform = recruitmentPlatform(channel.platform)
  const sourceMode = sourcingMode(job), entryUrl = sourcingEntry(platform, job)
  const entryAliases = platform.sourcingEntryAliases ?? []
  const recommendation = sourceMode === 'recommend'
  const candidateFilters = recommendation ? job.searchFilters ?? {} : {}
  let appliedUiFilters = new Set<'city' | 'education' | 'experience'>()
  let cityFilterPolicy: import('./types.js').CityFilterPolicy = 'expected_only'
  const activeCandidateFilters = () => Object.fromEntries(Object.entries(candidateFilters).filter(([field]) => !appliedUiFilters.has(field as 'city' | 'education' | 'experience'))) as typeof candidateFilters
  const activeListCriteria = () => (job.requirements?.listCriteria ?? []).filter(criterion => !appliedUiFilters.has(criterion.field as 'city' | 'education' | 'experience'))
  const positionRoute = platform.createPositionRoute((platformPositions?.length ? platformPositions.map(row => row.name) : [job.position?.name || job.jobName || '']).map(normalized), sourceMode)
  const cardFeeds = new Map<string, BossFeed>()
  let pending: { sourceTab?: BossFeed; name: string; key: string; identityAliases: string[]; profileUrl: string; platformIdentity?: PlatformCandidateIdentity; selectionSnapshot: string; selectionPage: { tabId: number; url: string; documentId?: string }; listText: string; listAssessments: SourcingListAssessment[]; parts: string[]; detailSeen: boolean; identity: string; refs: string[] } | undefined
  const diagnose = (level: 'info' | 'warn', event: string, fields: Record<string, unknown>) => {
    try { ctx.logger?.write(level, `sourcing.${event}`, { taskId: job.id, platform: channel.platform, phase, ...fields }) } catch { /* Diagnostics never change execution. */ }
  }
  const origins = PLATFORMS[channel.platform].origins
  const broker = new AgentBrowserTools(await ctx.listTools(signal), ctx.call, { origins, signal, confirmationId: `sourcing-${job.id}`,
    observationFormat: platform.observationFormat ?? 'semantic', observationViewportOnly: true, logger: ctx.logger,
    allow: info => !/acquire_file|capture_content|close_tab|network/i.test(info._meta?.browserAgent?.capability ?? info.name) })
  const searchEvidence = platform.createSearchEvidence(broker)
  const greeter = new SourcingGreeting(ctx.store, job, broker, channel.platform, () => ctx.save(job), (phase, message) => ctx.progress(job, phase, message), ctx.greetingPolicy, pacer)
  const skipGreeting = async (candidateKey: string, error: unknown) => {
    signal.throwIfAborted()
    if (isPlatformLoginRequired(error) || isPlatformRiskControl(error) || isSourcingSafetyLimit(error)) return false
    const code = browserFailureCode(error)
    const cardFailure = error instanceof SourcingHandoff && ['boss_greeting_card_changed', 'boss_greeting_owner_missing',
      'greeting_card_ambiguous', 'greeting_target_missing'].includes(error.reason)
    const identityFailure = ['CANDIDATE_EVIDENCE_INVALID', 'CANDIDATE_IDENTITY_QUOTE_INVALID', 'CANDIDATE_EVIDENCE_UNREADABLE',
      'CANDIDATE_PROFILE_EVIDENCE_INVALID', 'CANDIDATE_PROFILE_URL_INVALID'].includes(code ?? '')
    const controlFailure = ['ELEMENT_NOT_FOUND', 'ELEMENT_NOT_IN_VIEWPORT', 'ELEMENT_OCCLUDED', 'ELEMENT_HIDDEN', 'ELEMENT_DISABLED',
      'TASK_GREETING_CONTROL_REQUIRED'].includes(code ?? '')
    if (!cardFailure && !identityFailure && !controlFailure) return false
    const reason = cardFailure ? '无法唯一定位原候选人卡片' : identityFailure ? '候选人身份核验未通过' : '打招呼按钮不可用'
    if (!await greeter.skipUnsent(candidateKey, reason)) return false
    phase = 'reading'
    lastIssue = ''
    diagnose('warn', 'greeting_skipped', { candidateKey, reason: error instanceof SourcingHandoff ? error.reason : code, inputDispatched: false })
    return true
  }
  const readVisual = visualResumeReader(broker, ctx.call, agent, message => ctx.progress(job, 'reading', pending ? `候选人[${pending.name}]：${message}` : message))
  const selectedCandidate = () => {
    if (pending) return { candidateKey: pending.key, name: pending.name, platformIdentity: pending.platformIdentity,
      verifiedListText: pending.listText.slice(0, 2400), listEvidenceHash: hash(pending.listText), resumeCharacters: pending.parts.join('\n').length,
      stage: pending.parts.length ? 'reading' as const : 'selected' as const }
    const saved = job.candidates.find(row => row.key === greeter.awaiting)
    if (saved) return { candidateKey: saved.key, name: saved.name, platformIdentity: saved.platformIdentity,
      resumeCharacters: saved.resumeText.length, stage: 'greeting' as const }
  }
  const duplicateAttempts = new Map<string, number>()
  const observedCardIdentities = new Map<string, PlatformCandidateIdentity>()
  let observedDetailIdentity: PlatformCandidateIdentity | undefined
  broker.setBeforeCall(async call => {
    const page = call.args.tabId ? (() => { try { return broker.getPage(call.args.tabId, call.args.snapshotId) } catch { return undefined } })() : undefined
    let validationStage = 'navigation_policy'
    try {
      signal.throwIfAborted()
      checkPage(page ?? broker.currentPage())
      if (!call.readOnly && call.name !== 'browser_scroll') await pacer.waitForDetail(call.signal)
      if (recommendation) assertRecommendationNavigation(call, page, entryUrl, entryAliases)
      if (greeter.allows(call)) return
      const searchControl = page && call.args.ref ? searchEvidence.control(page, String(call.args.ref)) : undefined
      positionSelectorSeen ||= hasSourcingPositionSelector(page)
      positionSelectorSeen ||= searchControl?.kind === 'position'
      if (call.name === 'browser_type' && positionSelectorSeen) {
        const target = readableIdentityRef(page, String(call.args.ref || ''))
        if (['textbox', 'searchbox'].includes(target.role) && /关键词|关键字|搜索人才|搜人才|人才搜索/i.test(normalized(target.name))) throw new Error('SOURCING_POSITION_SELECTION_REQUIRED: 页面有职位选择器，请选择对应职位，不在关键词框输入职位名')
      }
      const positionControl = positionRoute.allowsChoice(call, page) || !!searchControl
      validationStage = 'navigation_policy'
      assertSourcingNavigation(call, page, pending?.name, searchTracker.hasFocusedSearch(call, page),
        positionControl, !!(call.args.ref && (platform.allowsNavigation?.(page, call.args.ref, broker)
          || inspectedSourcingClose(page, String(call.args.ref), broker.getInspection(page, String(call.args.ref))))))
      const selectedCandidate = pending ?? job.candidates.find(person => person.key === greeter.awaiting)
      if (!call.readOnly && ['browser_click', 'browser_hover'].includes(call.name)) {
        const target = readableIdentityRef(page, String(call.args.ref || ''))
        // A known profile URL remains candidate-bound. Custom close icons,
        // labels and dropdown surfaces are left to the browser's real hit-test.
        const candidateEntry = target.href && /\/(?:resume|geek|candidate|talent|profile)(?:\/|\?|$)/i.test(target.href)
          || /^(?:查看|打开)(?:在线)?(?:简历|候选人|人选)(?:详情)?$/.test(normalized(target.name))
        if (channel.platform === 'job51' && call.name === 'browser_click' && pending && isSourcingDocument(page.url, entryUrl, entryAliases)) {
          throw new Error('BACKGROUND_DETAIL_REQUIRED: 前程无忧简历仅允许后台打开，无法定位时请跳过当前候选人')
        }
        if (candidateEntry && !selectedCandidate) throw new Error('SOURCING_PREFLIGHT_REQUIRED: 先完成当前候选人的列表初筛，再打开简历详情')
        if (candidateEntry && selectedCandidate) {
          validationStage = 'candidate_ownership'
          await broker.inspectRefs(page, [target.ref], call.signal, true)
          broker.candidateContext(page, [target.ref], selectedCandidate.name)
          assertCandidateQuote(page, { ref: target.ref, name: selectedCandidate.name, evidenceRefs: pending && pending.selectionSnapshot === page.snapshotId ? pending.refs : [] })
        }
      }
      if (call.name === 'browser_open_tab' || call.name === 'browser_navigate') {
        validationStage = 'navigation_url'
        const url = String(call.args.url ?? '')
        const isEntry = isSourcingDocument(url, entryUrl, entryAliases)
        if (!isEntry && !pending && !greeter.awaiting) throw new Error('SOURCING_PREFLIGHT_REQUIRED: 评分达标前不能导航至个人详情')
        if (!isEntry && !page?.items?.some((item: any) => item.href === url)) throw new Error('SOURCING_URL_UNOBSERVED: 只能进入平台入口或当前已观察的链接')
        if (!isEntry && selectedCandidate) {
          const link = page.items.find((item: any) => item.href === url)
          broker.candidateContext(page, [link.ref], selectedCandidate.name)
          assertCandidateQuote(page, { ref: link.ref, name: selectedCandidate.name, evidenceRefs: pending && pending.selectionSnapshot === page.snapshotId ? pending.refs : [] })
        }
      }
      if (call.name === 'browser_type' || call.name === 'browser_select_option') searchReady = false
      if (call.name === 'browser_click' && (positionControl || isSourcingFilterControl(readableIdentityRef(page, String(call.args.ref || '')))
        || ['tab', 'option', 'checkbox', 'radio', 'combobox'].includes(readableIdentityRef(page, String(call.args.ref || '')).role))) searchReady = false
      if (call.name === 'browser_open_tab' || call.name === 'browser_navigate') searchReady = false
    } catch (error) {
      try { diagnose('warn', 'navigation_rejected', { tool: call.name, errorCode: browserFailureCode(error), validationStage,
        inputDispatched: false, tabId: call.args.tabId, purpose: call.purpose, searchReady,
        candidateKey: pending?.key ?? greeter.awaiting, candidatePending: !!pending,
        capturedCharacters: pending?.parts.join('\n').length ?? 0, detailSeen: pending?.detailSeen ?? false,
        target: sourcingTargetDiagnostic(page, call.args.ref, pending?.name ?? job.candidates.find(row => row.key === greeter.awaiting)?.name) }) } catch { /* Retain the original rejection. */ }
      throw error
    }
  })
  broker.setAroundCall(async (call, dispatch) => {
    const page = call.args.tabId ? (() => { try { return broker.getPage(call.args.tabId) } catch { return undefined } })() : undefined
    const result = await positionRoute.dispatch(call, page, () => searchTracker.dispatch(call, page, dispatch, () => {
      try { return broker.getPage(call.args.tabId) } catch { return undefined }
    }), page && call.args.ref ? searchEvidence.control(page, String(call.args.ref))?.kind === 'position' : false)
    checkPage(result?.output ?? result)
    checkPage(result?.snapshot ?? result?.output?.snapshot)
    const current = broker.currentPage()
    checkPage(current)
    // Recovery can abandon a visible resume before the first read tool runs.
    const selected = pending
    if (selected && !selected.detailSeen && current?.dialogs?.some((dialog: any) =>
      /简历详情|工作经历|工作经验|项目经历|项目经验/.test(dialog?.text ?? '') && normalized(dialog.text).includes(normalized(selected.name)))) {
      pacer.beginDetail()
    }
    try { positionSelectorSeen ||= hasSourcingPositionSelector(broker.getPage(call.args.tabId)) } catch { /* list_tabs has no page */ }
    return result
  })
  const hook = <T extends z.ZodType>(name: string, description: string, schema: T, execute: (input: z.infer<T>, signal: AbortSignal) => Promise<unknown>): BrowserAgentTool => ({
    name, description, inputSchema: z.toJSONSchema(schema) as Record<string, unknown>, readOnly: false,
    contextSnapshot: (args, value) => broker.contextSnapshot(args, value),
    maxRecoverableFailures: ['sourcing_read_resume', 'sourcing_record_candidate'].includes(name) ? 5 : undefined,
    failureKey: args => {
      const candidate = `${name}:${pending?.key ?? greeter.awaiting ?? 'search'}`
      if (!['sourcing_read_resume', 'sourcing_record_candidate'].includes(name)) return candidate
      try {
        const page = broker.getPage(Number(args.tabId))
        const describe = (ref: unknown) => {
          const item = page.items?.find((row: any) => row.ref === ref)
          return item ? { role: item.role, text: itemText(item), states: statesOf(item) } : { missing: true }
        }
        // A changed identity/evidence choice gets a correction budget; merely
        // regenerating refs for identical content must not reset the counter.
        return `${candidate}:${hash({ document: page.documentId ?? page.url, identity: describe(args.identityRef),
          evidence: [...new Set((Array.isArray(args.resumeRefs) ? args.resumeRefs : []).map(ref => hash(describe(ref))))].sort() })}`
      } catch { return candidate }
    },
    recover: async (error, args, toolSignal) => {
      let correction: unknown
      const selected = pending ?? job.candidates.find(row => row.key === greeter.awaiting)
      const code = browserFailureCode(error)
      if (name === 'sourcing_greet_candidate' && typeof args.candidateKey === 'string' && await skipGreeting(args.candidateKey, error)) {
        return { skipped: true, next: '当前候选人已保留，未发送招呼。返回列表继续筛选，禁止重试该人。' }
      }
      if (selected && (name === 'sourcing_select_candidate' && code === 'TASK_RESULT_REQUIRED'
        || ['sourcing_read_resume', 'sourcing_record_candidate', 'sourcing_greet_candidate'].includes(name)
        && ['SNAPSHOT_EXPIRED', 'PAGE_CHANGED', 'ELEMENT_NOT_FOUND', 'CANDIDATE_EVIDENCE_INVALID', 'CANDIDATE_EVIDENCE_UNREADABLE'].includes(code ?? ''))) {
        try {
          const snapshot = broker.tools.find(tool => tool.name === 'browser_snapshot')!
          const supportsFormat = !!(snapshot.inputSchema.properties as any)?.format
          correction = { observation: await snapshot.execute({ tabId: Number(args.tabId), ...(supportsFormat ? { format: 'dom' } : {}) }, toolSignal),
            selectedCandidate: selectedCandidate(),
            reason: browserFailureReason(error),
            next: name === 'sourcing_greet_candidate'
              ? '当前人选已保存且招呼尚未派发。详情页无列表ID时，可引用同一前景简历及其内部招呼按钮，宿主会核对本轮已读全文和文档；也可返回同一列表卡片。不要重选人或操作其他候选人的按钮。'
              : '当前候选人仍待处理。请从新快照定位姓名及同一简历容器，必要时inspect；不要再次select覆盖当前人选。无法核验时调用sourcing_skip_candidate放弃后继续其他人。' }
        } catch (refreshError) {
          toolSignal.throwIfAborted()
          correction = { observationError: browserFailureCode(refreshError), next: name === 'sourcing_greet_candidate'
            ? '重新读取DOM快照或inspect核对当前已保存的人选、简历及其按钮；不能跳过或覆盖待核对的招呼。'
            : '可自行读取DOM快照或inspect定位同一候选人；无法核验时用sourcing_skip_candidate放弃后继续。' }
        }
      }
      return { phase, lastIssue, requirements: job.requirements, searchFilters: job.searchFilters, positionSelectorSeen,
      selectedCandidate: selectedCandidate(),
      ...(correction ? { correction } : {}),
      ...(name === 'sourcing_select_candidate' && previewEvidence && args.tabId === previewEvidence.tabId && args.snapshotId === previewEvidence.snapshotId && args.name === previewEvidence.name
        ? { candidateEvidence: previewEvidence, note: '这是本次评分实际校验的同一候选人列表原文。宿主会独立评估这份原文；只需提供当前同一候选人的引用，不要自行填写引用或评分。' } : {}),
      ...(name === 'sourcing_confirm_search' && args.tabId ? { observedSearch: (() => { try { return searchEvidence.summary(broker.getPage(Number(args.tabId)), job.searchFilters) } catch { return undefined } })() } : {}),
      ...(pending?.parts.length ? { capturedResume: { name: pending.name, characters: pending.parts.join('\n').length, scope: pending.detailSeen ? 'online' : 'summary' },
        note: '原文已由宿主保存和独立评估；继续处理同一候选人，只提供当前身份及简历引用，不必复制原文或重做评分。' } : {}) }
    },
    execute: async (args, toolSignal) => {
      signal.throwIfAborted()
      toolSignal.throwIfAborted()
      if (name === 'sourcing_select_candidate') previewEvidence = undefined
      try { const result = await execute(schema.parse(args), toolSignal); lastIssue = ''; return result }
      catch (error) {
        const message = safeError(error)
        lastIssue = message
        ctx.logger?.write('warn', 'sourcing.validation_failed', { phase, tool: name,
          errorReason: browserFailureReason(error),
          errorCode: /\b[A-Z][A-Z0-9_]{3,}\b/.exec(message)?.[0] ?? 'SOURCING_ARGUMENT_INVALID',
          errorMessage: message.slice(0, 300) })
        if (name === 'sourcing_select_candidate' || name === 'sourcing_record_candidate') {
          try { diagnose('warn', 'assessment_rejected', { tool: name, errorCode: browserFailureCode(error), candidateKey: pending?.key,
            tabId: args.tabId, snapshotId: args.snapshotId,
            evidenceCharacters: name === 'sourcing_select_candidate' ? previewEvidence?.text.length ?? 0 : pending?.parts.join('\n').length ?? 0,
            ...(name === 'sourcing_select_candidate'
              ? { listConditions: (job.requirements?.listCriteria ?? []).map(criterion => ({ field: criterion.field })) }
              : { criteria: sourcingAssessmentDiagnostic(job.requirements?.criteria ?? [], args.assessments, pending?.parts.join('\n') ?? '') }) }) } catch { /* Retain the original validation error. */ }
        }
        if (/\b[A-Z][A-Z0-9_]{3,}\b/.test(message)) throw error
        throw new Error(`SOURCING_ARGUMENT_INVALID: ${message}`)
      }
    },
  })
  const status = () => ({ recorded: qualifiedCount(), limit: totalTarget, channelCount: qualifiedCount() - before, channelLimit: quota, requirements: job.requirements, searchFilters: job.searchFilters, minimumScore, searchReady, phase, pending: pending?.name, scanned: job.scanned, skippedLowScore: job.skippedLowScore, needsGreeting: !!greeter.awaiting, candidateKey: greeter.awaiting ?? pending?.key, selectedCandidate: selectedCandidate() })
  const confirmSearch = async (input: z.infer<typeof sourcingSearchConfirmationSpec>, toolSignal: AbortSignal) => {
    if (!job.requirements) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 请先提炼职位要求')
    const page = broker.getPage(input.tabId, input.snapshotId), item = readableIdentityRef(page, input.ref)
    if (recommendation) {
      assertRecommendationPage(page, entryUrl, entryAliases)
      if (input.mode !== 'position') throw new Error('SOURCING_POSITION_SELECTION_REQUIRED: 推荐寻聘必须确认当前招聘职位，不能使用关键词搜索代替')
    }
    await broker.inspectRefs(page, [input.ref, ...input.filters.map(row => row.ref)], toolSignal, true)
    await searchEvidence.inspect(page, [input.ref, ...input.filters.map(row => row.ref)], toolSignal)
    await searchEvidence.scan(page, platformPositions?.map(row => row.name) ?? [job.jobName || ''], job.searchFilters ?? {}, toolSignal)
    positionSelectorSeen ||= hasSourcingPositionSelector(page)
    let positionLevel: string | undefined
    if (input.mode === 'position') {
      const observed = searchEvidence.position(page, { jobId: job.jobId, jobName: job.position?.name || job.jobName, platformJobs: job.platformJobs?.[channel.platform] }, input)
      if (observed && !observed.ok) throw new Error(`SOURCING_POSITION_SELECTION_REQUIRED: ${observed.error}`)
      positionLevel = observed?.ok ? observed.verification.level : verifySourcingSearchPosition(page, job, channel.platform, input,
        positionRoute.isSelectedTrigger(input.tabId, page, input.ref)).level
    }
    else {
      if (positionSelectorSeen) throw new Error('SOURCING_POSITION_SELECTION_REQUIRED: 请先选择平台对应职位，并以mode=position确认')
      searchTracker.assertSubmitted(input.tabId)
      if (!['textbox', 'searchbox', 'combobox'].includes(item.role) || normalized(item.value).toLowerCase() !== normalized(job.requirements.keyword).toLowerCase()) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 缺少已生效搜索关键词的输入值')
    }
    const proofs = searchEvidence.completeFilterProofs(page, input.filters)
    if (recommendation && page.dialogs?.length) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 请先完成并关闭当前筛选面板，再确认推荐职位')
    const expected = job.searchFilters ?? deriveSourcingSearchFilters(job.position!, job.supplement)
    // Recommendation UI filters are an optional accelerator. A missing city
    // control never proves eligibility: every candidate is checked below.
    const pageExpected = recommendation ? Object.fromEntries(Object.entries(expected).filter(([field]) => proofs.some(proof => proof.field === field))) : expected
    const filters = verifySourcingSearchFilters(searchEvidence.filterPage(page, proofs), pageExpected, proofs)
    diagnose('info', 'search_prepared', { mode: input.mode, positionLevel, filters, tabId: input.tabId, snapshotId: input.snapshotId })
    searchReady = true; phase = 'reading'
    preparedSearch = { tabId: input.tabId, documentId: page.documentId }
    const unapplied = recommendation ? Object.keys(expected).filter(field => !appliedUiFilters.has(field as 'city' | 'education' | 'experience') && !filters.some(row => row.field === field && row.state === 'applied')) : []
    const appliedLabels = recommendation ? [...appliedUiFilters].filter(field => Object.hasOwn(expected, field)) : []
    const labels: Record<string, string> = { city: '城市', experience: '经验', education: '学历' }
    await ctx.progress(job, 'reading', recommendation ? `推荐职位已确认${appliedLabels.length ? `（页面已筛选${appliedLabels.map(field => labels[field]).join('、')}）` : ''}${unapplied.length ? `；页面未应用${unapplied.map(field => labels[field]).join('、')}筛选，将按候选人原文逐项初筛` : '，正在按本轮要求初筛'}` : `职位与搜索筛选已确认${filters.some(row => row.state === 'unsupported') ? '，部分平台限制条件将逐人核对' : ''}，正在识别候选人`)
    return status()
  }
  const collectResume = async (input: z.infer<typeof readResumeSpec>, toolSignal: AbortSignal) => {
    if (!pending) throw new Error('先选择当前候选人')
    const selected = pending
    const page = broker.getPage(input.tabId, input.snapshotId)
    checkPage(page)
    if (!selected.detailSeen) pacer.beginDetail()
    const platformCapture = await platform.readResume?.({ broker, page, candidate: selected, input, signal: toolSignal, readVisual })
    if (platformCapture) {
      if (platformCapture.truncated) throw new Error('RESUME_TEXT_INCOMPLETE: 简历正文被截断，未进行评分')
      if (normalized(selected.listText).includes(normalized(platformCapture.resumeText))) throw new Error('SOURCING_RESUME_DETAIL_REQUIRED: 详情正文仍是列表摘要')
      selected.parts = mergeSourcingResumeParts([...selected.parts, platformCapture.resumeText])
      selected.detailSeen = true
      return platformCapture
    }
    await broker.inspectRefs(page, [input.identityRef, ...input.resumeRefs], toolSignal, true)
    broker.candidateContext(page, [input.identityRef, ...input.resumeRefs], selected.name)
    let parts: string[]
    try {
      parts = sourcingResumeParts(page, selected.name, input.identityRef, input.resumeRefs)
      assertSourcingResumeDetail(page, input.identityRef, selected.selectionPage)
    }
    catch (error) {
      diagnose('warn', 'resume_evidence_rejected', { candidateKey: selected.key, errorCode: browserFailureCode(error), errorReason: browserFailureReason(error),
        anchor: sourcingTargetDiagnostic(page, input.identityRef, selected.name),
        fragments: input.resumeRefs.map(ref => sourcingTargetDiagnostic(page, ref, selected.name)) })
      throw error
    }
    toolSignal.throwIfAborted()
    const dialog = sourcingResumeDialog(page, input.identityRef)
    // The bridge caps dialog summaries at 4000 UTF-16 units. Its scoped
    // snapshot returns the actual element text separately from that summary.
    if (dialog?.text.length === 4000) {
      const snapshot = broker.tools.find(tool => tool.name === 'browser_snapshot')!
      if (!(snapshot.inputSchema.properties as any)?.within) throw new Error('RESUME_TEXT_INCOMPLETE: 当前浏览器网关不支持长简历补读，请更新网关')
      await snapshot.execute({ tabId: page.tabId, format: 'dom', includeText: true, viewportOnly: false,
        within: { snapshotId: page.snapshotId, ref: dialog.ref } }, toolSignal)
      const scoped = broker.getPage(page.tabId)
      checkPage(scoped)
      const body = scoped.text
      if (scoped.scope?.ref !== dialog.ref || scoped.documentId !== page.documentId || scoped.url !== page.url
        || (scoped.frameId ?? 0) !== (page.frameId ?? 0) || typeof body !== 'string'
        || scoped.scope.textLength !== body.length || body.length >= 30000
        || !body.trimStart().startsWith(dialog.text) || !normalized(body).includes(normalized(selected.name))) {
        throw new Error('RESUME_TEXT_INCOMPLETE: 无法确认长简历正文完整且属于当前候选人，未进行评分')
      }
      parts = [body.trim()]
      diagnose('info', 'resume_scope_verified', { candidateKey: selected.key, dialogCharacters: dialog.text.length,
        capturedCharacters: parts[0]!.length })
    }
    const combined = mergeSourcingResumeParts([...selected.parts, ...parts])
    const merged = combined.join('\n')
    if (merged.length > 30000) throw new Error('RESUME_TEXT_INCOMPLETE: 简历超过评分容量，未进行评分')
    selected.parts = combined
    selected.detailSeen ||= /(?:工作经历|工作经验|工作履历|项目经历|项目经验)[\s\S]{12,}/.test(merged)
      && !normalized(selected.listText).includes(normalized(merged))
    return { page, resumeText: merged, truncated: false,
      foregroundSource: dialog?.text, evidence: undefined }
  }
  const readCard = async (input: Pick<z.infer<typeof selectionSpec>, 'tabId' | 'snapshotId' | 'ref' | 'name' | 'evidenceRefs' | 'profileRef'>, toolSignal: AbortSignal) => {
    const page = broker.getPage(input.tabId, input.snapshotId)
    if (recommendation) assertRecommendationPage(page, entryUrl, entryAliases)
    if (input.tabId !== preparedSearch?.tabId || preparedSearch.documentId && page.documentId !== preparedSearch.documentId) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 列表页面已改变，请重新确认当前职位和筛选条件')
    await broker.inspectRefs(page, [input.ref, ...input.evidenceRefs, ...(input.profileRef ? [input.profileRef] : [])], toolSignal, true, !!platform.candidateIdentity)
    broker.candidateContext(page, [input.ref, ...input.evidenceRefs], input.name)
    const quote = assertCandidateQuote(page, input), profile = candidateProfile(page, input, origins)
    // Identity quotes can be just the name. Score against all verified,
    // related card sources, never arbitrary text elsewhere on the page.
    const evidenceRefs = [...new Set([input.ref, ...input.evidenceRefs])]
    const evidenceText = sourcingResumeParts(page, input.name, input.ref, evidenceRefs).join('\n').slice(0, 30000)
    previewEvidence = { tabId: input.tabId, snapshotId: input.snapshotId, name: input.name, refs: evidenceRefs, text: evidenceText }
    const platformIdentity = platform.candidateIdentity?.(page, evidenceRefs, broker) ?? observedCardIdentities.get(`${page.snapshotId}:${input.ref}`)
    const textIdentity = platform.candidateTextIdentity?.(evidenceText)
    const key = platformIdentity ? platformIdentityKey(channel.platform, platformIdentity) : hash({ platform: channel.platform, identity: profile.url || textIdentity?.canonical || normalized(evidenceText) })
    const legacyKey = hash({ platform: channel.platform, identity: profile.url || normalized(quote) })
    const identityAliases = !profile.url && textIdentity
      ? [...new Set(textIdentity.aliases.map(identity => hash({ platform: channel.platform, identity })))].filter(alias => alias !== key) : []
    const keys = [key, legacyKey, ...identityAliases]
    // Persist reads before deciding eligibility, including cards rejected by
    // the list screen and all candidates read for a batched AI assessment.
    const viewed = job.viewedCandidates ??= []
    if (!viewed.some(row => row.platform === channel.platform && [row.key, ...(row.identityAliases ?? [])].some(alias => keys.includes(alias)))) {
      viewed.push({ key, platform: channel.platform, identityAliases, platformIdentity })
      await ctx.save(job)
    }
    const duplicate = keys.some(alias => rejected.has(alias) || previous.has(alias)) || job.candidates.some(row => {
      if (row.platform !== channel.platform) return false
      if (platformIdentity && row.platformIdentity) return platformIdentityKey(channel.platform, platformIdentity) === platformIdentityKey(channel.platform, row.platformIdentity)
      return [row.key, ...(row.identityAliases ?? [])].some(alias => keys.includes(alias))
    })
    return { page, key, identityAliases, quote, profile, platformIdentity, evidenceText, duplicate }
  }
  const selectCandidate = async (input: z.infer<typeof selectionSpec>, toolSignal: AbortSignal, evidence?: Awaited<ReturnType<typeof readCard>>) => {
    if (greeter.awaiting) throw new Error('TASK_RESULT_REQUIRED: 先完成当前候选人的招呼')
    if (!searchReady || !job.requirements) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 先确认实际搜索条件')
    const { page, key, identityAliases, quote, profile, platformIdentity, evidenceText, duplicate } = evidence ?? await readCard(input, toolSignal)
    if (pending) {
      if (key !== pending.key) throw new Error('TASK_RESULT_REQUIRED: 先完成已选候选人的评估，不能覆盖为其他人')
      return { ...status(), alreadySelected: true, qualified: true, duplicate: false,
        next: '当前候选人已完成列表初筛，沿用本次选择打开并读取同一人的在线简历；不要重复选择。无法定位时显式跳过。' }
    }
    if (duplicate) {
      const attempts = (duplicateAttempts.get(key) ?? 0) + 1
      duplicateAttempts.set(key, attempts)
      diagnose('info', 'candidate_preflight', { candidateKey: key, decision: 'duplicate', tabId: input.tabId, snapshotId: input.snapshotId })
      if (attempts > 1) throw new Error('SOURCING_DUPLICATE_REPEAT: 同一已处理人选被重复选择；请滚动候选列表找到新人，不要再次选择或调用skip')
      pending = undefined; return { duplicate: true, candidateKey: key,
        next: '此人已处理，无需调用skip；直接处理下一个当前可见候选人。当前屏都是旧人时，滚动候选列表或调用sourcing_collect继续。' }
    }
    const currentListCriteria = activeListCriteria()
    assessListCandidate(currentListCriteria, input.listAssessments, evidenceText)
    input = { ...input, listAssessments: input.listAssessments.map(row => resolveSalaryAssessment(currentListCriteria.find(criterion => criterion.field === row.field)!, row, evidenceText)) }
    const preview = assessListCandidate(currentListCriteria, input.listAssessments, evidenceText)
    diagnose('info', 'candidate_preflight', { candidateKey: key, decision: preview.qualified ? 'qualified' : preview.mismatch ? 'skip_conditions' : 'skip_unverified',
      conditionStates: input.listAssessments.map(row => ({ field: row.field, state: row.state })),
      score: preview.score, matchedCount: preview.matchedCount, requiredCount: preview.requiredCount, evidenceCharacters: evidenceText.length,
      tabId: input.tabId, snapshotId: input.snapshotId })
    const sourceTab = cardFeeds.get(`${input.snapshotId}:${input.ref}`)
    await saveReview({ sourceTab, key, name: input.name, platform: channel.platform, listAssessments: input.listAssessments,
      outcome: preview.qualified ? 'pending' : preview.mismatch ? 'list_mismatch' : 'list_unknown' })
    channel.screeningStarted = true
    if (!scanned.has(key)) job.scanned = (job.scanned ?? 0) + 1
    scanned.add(key)
    if (!preview.qualified) {
      job.listRejectedCount = (job.listRejectedCount ?? 0) + 1
      rejected.add(key)
      if (preview.mismatch) job.skippedByFilters = (job.skippedByFilters ?? 0) + 1
      else job.skippedUnverified = (job.skippedUnverified ?? 0) + 1
      await ctx.progress(job, 'reading', `候选人[${input.name}]列表初筛 ${preview.matchedCount}/${preview.requiredCount} 项符合；${listAssessmentFailure(currentListCriteria, input.listAssessments)}；已跳过并继续寻聘`)
      return { skipped: true, qualified: false, score: preview.score, matchedCount: preview.matchedCount, requiredCount: preview.requiredCount, next: '列表初筛要求必须全部符合，不打开详情' }
    }
    pending = { sourceTab, refs: [input.ref, ...input.evidenceRefs], identity: quote, name: input.name, key, identityAliases, profileUrl: profile.url, platformIdentity, selectionSnapshot: input.snapshotId,
      selectionPage: { tabId: page.tabId, url: page.url, documentId: page.documentId }, listText: evidenceText, listAssessments: input.listAssessments, parts: [], detailSeen: false }
    observedDetailIdentity = undefined
    phase = 'reading'
    await ctx.progress(job, 'reading', `候选人[${input.name}]列表初筛通过，准备打开简历详情`)
    return { duplicate: false, qualified: true, score: preview.score, matchedCount: preview.matchedCount, requiredCount: preview.requiredCount, name: input.name, next: '读取当前候选人简历后逐项分析' }
  }
  const recordCandidate = async (input: z.infer<typeof recordSpec>, toolSignal: AbortSignal, captured?: Awaited<ReturnType<typeof collectResume>>) => {
    if (!pending || !job.requirements) throw new Error('先选择当前候选人')
    if (qualifiedCount() >= totalTarget || qualifiedCount() - before >= quota) throw new Error('TASK_LIMIT_REACHED: 本渠道或本轮已达到人数上限')
    const capture = captured ?? await collectResume(input, toolSignal)
    await pacer.waitForDetail(toolSignal, message => ctx.progress(job, phase, message))
    const { page, resumeText, truncated, foregroundSource } = capture
    const resolvedName = input.candidateName && normalized(resumeText).includes(normalized(input.candidateName))
      ? normalized(input.candidateName)
      : pending.name
    const candidateLabel = `候选人[${resolvedName}]`
    if (!resumeText) throw new Error('未读取到可归属当前候选人的简历')
    assertResumeContent(resumeText)
    for (const field of input.fields) if (!normalized(resumeText).includes(normalized(field.value))) throw new Error(`SOURCING_FIELD_EVIDENCE_MISSING: ${field.label}无法在已读原文定位，请逐字摘录；原文没有则省略该字段`)
    const assessment = assessCandidate(job.requirements.criteria, input.assessments, resumeText, job.requirements.rubricVersion)
    const currentCandidateFilters = activeCandidateFilters()
    const eligibility = assessCandidateFilters(currentCandidateFilters, input.filterAssessments, resumeText)
    toolSignal.throwIfAborted()
    const hardConflict = !!assessment.scoring && assessment.verdict === 'unqualified'
    const fastCutoff = input.assessments.some(row => row.reason === FAST_CUTOFF_REASON)
    const insufficientEvidence = !fastCutoff && !!assessment.scoring?.needsReview
    const rejection = !eligibility.matched ? eligibility.mismatch ? 'filter_mismatch' : 'filter_unknown'
      : hardConflict ? 'hard_conflict' : fastCutoff ? 'core_cutoff' : insufficientEvidence ? 'insufficient' : assessment.score < minimumScore ? 'low_score' : undefined
    if (rejection) {
      if (observedDetailIdentity) rejected.add(platformIdentityKey(channel.platform, observedDetailIdentity))
      await saveReview({ sourceTab: pending.sourceTab, key: pending.key, platform: channel.platform, name: resolvedName, outcome: rejection,
        score: assessment.score, coverage: assessment.coverage, scoring: assessment.scoring,
        listAssessments: pending.listAssessments, filterAssessments: input.filterAssessments, assessments: input.assessments })
    }
    job.evaluatedCount = (job.evaluatedCount ?? 0) + 1
    if (!eligibility.matched) {
      diagnose('info', 'candidate_discarded', { candidateKey: pending.key, reason: eligibility.mismatch ? 'final_conditions_mismatch' : 'final_conditions_unknown',
        conditionStates: input.filterAssessments.map(row => ({ field: row.field, state: row.state })) })
      rejected.add(pending.key); pending = undefined
      if (eligibility.mismatch) job.skippedByFilters = (job.skippedByFilters ?? 0) + 1
      else job.skippedUnverified = (job.skippedUnverified ?? 0) + 1
      await ctx.progress(job, 'reading', `${candidateLabel}：${candidateFilterFailure(currentCandidateFilters, input.filterAssessments)}；未保存本次人选`)
      return { skipped: true, qualified: false, score: assessment.score }
    }
    if (rejection) {
      diagnose('info', 'candidate_discarded', { candidateKey: pending.key, reason: hardConflict ? 'final_required_condition_mismatch' : fastCutoff ? 'final_core_cutoff' : insufficientEvidence ? 'final_evidence_insufficient' : 'final_score_below_minimum', score: assessment.score, coverage: assessment.coverage, minimumScore })
      rejected.add(pending.key); pending = undefined
      if (hardConflict) job.skippedHardConditions = (job.skippedHardConditions ?? 0) + 1
      else if (insufficientEvidence) job.skippedUnverified = (job.skippedUnverified ?? 0) + 1
      else job.skippedLowScore = (job.skippedLowScore ?? 0) + 1
      const starsText = formatStars(scoreToStars(assessment.score)), minStarsText = formatStars(minimumScoreToStars(minimumScore))
      await ctx.progress(job, 'reading', hardConflict ? `${candidateLabel}详细评估发现硬性条件明确不符，已跳过并继续寻聘` : fastCutoff ? `${candidateLabel}核心维度评为 ${starsText}，未达到 ${minStarsText}门槛，已快速跳过` : insufficientEvidence ? `${candidateLabel}详细评估的硬性条件或核心能力证据不足，未达标，已跳过并继续寻聘` : `${candidateLabel}评为 ${starsText}，未达到 ${minStarsText}门槛，已跳过`)
      return { skipped: true, qualified: false, score: assessment.score }
    }
    const scope = 'online' as const
    const candidateKey = pending.key
    const platformIdentity = pending.platformIdentity ?? observedDetailIdentity ?? platform.detailCandidateIdentity?.(page)
    observedDetailIdentity = undefined
    // A re-rendered card may have a new text key. Never turn a skipped
    // greeting into another attempt by saving the same verified resume twice.
    const duplicate = job.candidates.find(row => row.platform === channel.platform && (
      platformIdentity && row.platformIdentity
        ? platformIdentityKey(channel.platform, platformIdentity) === platformIdentityKey(channel.platform, row.platformIdentity)
        : row.name === resolvedName && !truncated && !row.resumeTruncated && row.resumeText === resumeText
          && job.greetings?.some(g => g.platform === channel.platform && g.candidateKey === row.key && g.stage === 'skipped')
    ))
    if (duplicate) {
      rejected.add(candidateKey)
      pending = undefined
      await saveReview.clearPending(channel.platform, candidateKey)
      phase = 'reading'
      await ctx.progress(job, 'reading', `${candidateLabel}已保存，跳过重复简历和招呼`)
      return { skipped: true, qualified: false }
    }
    const identitySource = platformIdentity?.source ?? (pending.profileUrl ? 'url' : 'text')
    job.candidates.push({ sourceTab: pending.sourceTab, name: resolvedName, key: pending.key, ...(pending.identityAliases.length ? { identityAliases: pending.identityAliases } : {}), profileUrl: pending.profileUrl, platformIdentity, platform: channel.platform, sourceUrl: safePageUrl(page.url), collectedAt: now(), scope, resumeTruncated: truncated,
      fields: input.fields, listProfile: candidateListProfile(resumeText, pending.listText, channel.platform), resumeText, ...(capture.evidence ? { resumeEvidence: capture.evidence } : {}), listAssessments: pending.listAssessments, assessments: input.assessments, filterAssessments: input.filterAssessments, analysis: input.analysis, ...assessment })
    channel.candidateCount = qualifiedCount() - before
    job.results.push({ key: pending.key, name: resolvedName, stage: 'succeeded', detail: `匹配 ${formatStars(scoreToStars(assessment.score))} · ${assessment.coverage < 100 ? '达标，部分材料未说明' : '已读原文评估'}`, updatedAt: now() })
    greeter.queue(job.candidates[job.candidates.length - 1], pending.identity, page, foregroundSource)
    previous.add(pending.key); pending = undefined
    phase = 'reading'
    await ctx.progress(job, 'reading', `${PLATFORMS[channel.platform].label}已保存 ${channel.candidateCount}/${quota} 位达标人选 · ${candidateLabel}`)
    diagnose('info', 'candidate_recorded', { candidateKey, identitySource, scope, score: assessment.score, coverage: assessment.coverage,
      capturedCharacters: resumeText.length, candidateCount: job.candidates.length, saved: true })
    return status()
  }
  const assertResumeContent = (text: string) => {
    if (!pending?.detailSeen || !/(?:工作经历|工作经验|工作履历|项目经历|项目经验)[\s\S]{12,}/.test(text)
      || normalized(pending.listText).includes(normalized(text))) {
      throw new Error('SOURCING_RESUME_DETAIL_REQUIRED: 尚未取得超出列表摘要的工作或项目经历；请继续读取当前简历详情，无法读取时跳过，不能按完成采集保存')
    }
  }
  // Keep back/forward available, but only the coordinator can refresh at startup or during recovery.
  const tools: BrowserAgentTool[] = [...broker.tools.map(tool => tool.name !== 'browser_history' ? tool : {
    ...tool, execute: async (args: Record<string, unknown>, toolSignal: AbortSignal) => {
      if (args.action === 'reload') throw new Error('SOURCING_RELOAD_MANAGED: 页面刷新由宿主自动处理')
      return tool.execute(args, toolSignal)
    },
  }),
    hook('sourcing_inspect_search', `${recommendation ? '只读核对推荐页当前招聘职位和已生效的筛选，不要求搜索按钮。' : '只读核对当前顶部招聘职位、筛选行的真实选中状态与活动搜索按钮。'}先调用本工具；已正确选择的条件不要重复点击。DOM页会返回新语义快照，请使用返回的新引用。`, z.object(pageSpec).strict(), async (input, toolSignal) => {
      let page = broker.getPage(input.tabId, input.snapshotId)
      let observation: unknown
      if (searchEvidence.enabled(page) && page.format !== 'semantic') {
        observation = await broker.tools.find(tool => tool.name === 'browser_snapshot')!.execute({ tabId: input.tabId, format: 'semantic' }, toolSignal)
        page = broker.getPage(input.tabId)
      }
      await searchEvidence.scan(page, platformPositions?.map(row => row.name) ?? [job.jobName || ''], job.searchFilters ?? {}, toolSignal)
      return { ...searchEvidence.summary(page, job.searchFilters), ...(observation ? { observation } : {}) }
    }),
    hook('sourcing_define_requirements', '按recruitment-matching技能提炼V5分层匹配标准（core和bonus逐项提供guide.full、half、zero）、补充要求覆盖关系及搜索关键词。已有标准不可修改。', rubricRequirementsSpec, async input => {
      if (job.requirements?.listCriteria) return job.requirements
      job.requirements = await defineRubric(ctx.store, job, input)
      phase = 'searching'
      await ctx.progress(job, 'searching', `已提炼 ${job.requirements.criteria.length} 个匹配维度`)
      return job.requirements
    }),
    hook('sourcing_search', '仅无职位选择器时使用主关键词输入框填写并提交搜索，随后必须sourcing_confirm_search核验已生效的固定筛选；有职位选择器时请先选职位。', z.object({ ...pageSpec, inputRef: z.string().min(1) }).strict(), async (input, toolSignal) => {
      if (recommendation) throw new Error('SOURCING_RECOMMENDATION_REQUIRED: 本轮从人才推荐寻聘，不能自动调用关键词搜索')
      if (searchReady) return { ...status(), note: '搜索已确认，不再重复提交，请继续读取候选人' }
      if (!job.requirements) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 请先提炼职位要求')
      const page = broker.getPage(input.tabId, input.snapshotId)
      positionSelectorSeen ||= hasSourcingPositionSelector(page)
      if (positionSelectorSeen) throw new Error('SOURCING_POSITION_SELECTION_REQUIRED: 页面有职位选择器，请先选择对应职位，不使用关键词搜索')
      await broker.inspectRefs(page, [input.inputRef], toolSignal, true)
      const field = readableIdentityRef(page, input.inputRef)
      if (!['textbox', 'searchbox'].includes(field.role)) throw new Error('SOURCING_MAIN_SEARCH_REQUIRED: 请选择主关键词输入框，不是高级职位筛选下拉框')
      const nativeType = broker.tools.find(tool => tool.name === 'browser_type')!
      const nativeKey = broker.tools.find(tool => tool.name === 'browser_press_key')
      if (!nativeKey) throw new Error('SOURCING_SEARCH_KEY_UNAVAILABLE: 当前扩展没有回车工具，请使用原生搜索按钮并核验')
      const snapshot = broker.tools.find(tool => tool.name === 'browser_snapshot')!
      await nativeType.execute({ tabId: input.tabId, snapshotId: input.snapshotId, ref: input.inputRef, text: job.requirements.keyword,
        ...((nativeType.inputSchema.properties as any)?.clear ? { clear: true } : {}) }, toolSignal)
      await snapshot.execute({ tabId: input.tabId, format: 'dom' }, toolSignal)
      await nativeKey.execute({ tabId: input.tabId, key: 'Enter' }, toolSignal)
      const observation = await snapshot.execute({ tabId: input.tabId, format: 'dom' }, toolSignal)
      const resultPage = broker.getPage(input.tabId)
      const inputs = resultPage.items.filter((item: any) => item.role === field.role
        && (field.elementId ? item.elementId === field.elementId : normalized(item.name) === normalized(field.name))
        && normalized(item.value).toLowerCase() === normalized(job.requirements!.keyword).toLowerCase())
      if (inputs.length !== 1) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 提交后未能唯一定位原关键词搜索框')
      return { ...status(), observation, inputRef: inputs[0].ref, next: '关键词已提交；请核对searchFilters各字段，调用sourcing_confirm_search后再读取候选人' }
    }),
    hook('sourcing_confirm_search', recommendation ? '关闭筛选面板后以mode=position核验当前招聘职位；filters仅提供可证实已应用的页面条件，可留空。所有城市/经验/学历要求仍由宿主按候选人原文逐项核验，不需要关键词搜索。' : '读取候选人前统一核验：有职位选择器用mode=position引用当前选中职位，否则mode=keyword引用已提交搜索框；filters必须逐项提供城市/经验/学历已生效证据。', sourcingSearchConfirmationSpec, confirmSearch),
    hook('sourcing_select_candidate', '从已搜索列表建立当前候选身份；duplicate为true时跳过，不重复读。', selectionSpec, selectCandidate),
    hook('sourcing_skip_candidate', '放弃当前已初筛但无法可靠读取的人选，丢弃未保存片段并允许继续选人。不是保存成功，不计入达标人数；不能撤销已发出或待核对的招呼。',
      z.object({ reason: z.string().trim().min(1).max(300), assessmentTimeout: z.boolean().optional(), assessmentFailed: z.boolean().optional(), listQuickReject: z.boolean().optional() }).strict(), async ({ reason, assessmentTimeout, assessmentFailed, listQuickReject }, toolSignal) => {
        if (greeter.awaiting) throw new Error('TASK_RESULT_REQUIRED: 当前招呼尚未完成或待核对，不能通过跳过解除保护')
        if (!pending) return { skipped: false, next: '当前没有待处理人选，无需skip；只选择当前可见且未处理的新人，或滚动候选列表继续。' }
        await pacer.waitForDetail(toolSignal, message => ctx.progress(job, phase, message))
        const key = pending.key, name = pending.name, discardedCharacters = pending.parts.join('\n').length
        await saveReview({ sourceTab: pending.sourceTab, key, name, platform: channel.platform, outcome: listQuickReject ? 'list_mismatch' : assessmentTimeout ? 'assessment_timeout' : assessmentFailed ? 'assessment_failed' : 'unreadable', note: safeError(reason), listAssessments: pending.listAssessments })
        rejected.add(key); pending = undefined; previewEvidence = undefined; lastIssue = ''; phase = 'reading'
        if (listQuickReject) {
          job.listRejectedCount = (job.listRejectedCount ?? 0) + 1
          job.skippedByFilters = (job.skippedByFilters ?? 0) + 1
        } else {
          job.skippedUnverified = (job.skippedUnverified ?? 0) + 1
        }
        diagnose('info', listQuickReject ? 'candidate_quick_rejected' : 'candidate_abandoned', { candidateKey: key, discardedCharacters, saved: false })
        await ctx.progress(job, 'reading', listQuickReject ? `候选人[${name}]列表快速初筛未通过：${reason}，已跳过并继续寻聘` : (assessmentTimeout || assessmentFailed) ? `候选人[${name}]${reason}，继续寻聘` : `已放弃候选人[${name}]，未保存，可返回列表继续寻聘`)
        return { skipped: true, saved: false, discardedCharacters, next: '返回原推荐或搜索列表，核对筛选后选择下一人；不重复选择已放弃的人选' }
      }),
    hook('sourcing_read_resume', '滚动前保存当前候选人的已读简历片段，随后可继续滚动；宿主核验身份并累积真实原文。', readResumeSpec, async (input, toolSignal) => {
      const captured = await collectResume(input, toolSignal)
      diagnose('info', 'resume_read', { candidateKey: pending?.key, tabId: input.tabId, snapshotId: input.snapshotId,
        anchorRef: input.identityRef, resumeRefs: input.resumeRefs, capturedCharacters: captured.resumeText.length,
        truncated: captured.truncated, scope: pending?.detailSeen ? 'online' : 'summary',
        sourceKind: captured.evidence?.kind ?? 'dom', imagePages: captured.evidence?.pages, imageHashes: captured.evidence?.imageHashes, saved: false })
      phase = 'evaluating'
      if (!pending?.detailSeen) throw new Error('SOURCING_RESUME_DETAIL_REQUIRED: 尚未取得超出列表摘要的简历详情正文')
      await ctx.progress(job, 'evaluating', `候选人[${pending!.name}]已读取简历详情 ${captured.resumeText.length} 字${captured.evidence ? '（图片识别）' : ''}，${job.deepThinking ? '正在深度思考分析匹配度（预计较慢）' : '正在分析匹配度'}`)
      return { capturedCharacters: captured.resumeText.length, truncated: captured.truncated, scope: pending?.detailSeen ? 'online' : 'summary' }
    }),
    hook('sourcing_record_candidate', '保存当前候选人已读取原文、基本信息和带证据的逐项分析，宿主计算得分。', recordSpec, recordCandidate),
    hook('sourcing_greet_candidate', '仅在autoGreet开启且当前人选评分达标并保存后，核验身份与职位，点击平台默认单人招呼；由宿主记录实际结果，未知结果停止且不重发。', sourcingGreetingSpec, async (input, toolSignal) => {
      phase = 'greeting'
      const result = await greeter.execute(input, toolSignal)
      phase = 'reading'
      return result
    }),
    hook('sourcing_finish', '本平台达到channelLimit后才完成；不足人数必须引用平台明确的末尾或无结果提示exhaustion。操作受阻用stopped，本轮将停止并保留已有结果。', z.object({ status: z.enum(['completed', 'stopped']), reason: z.string().min(1).max(500), exhaustion: z.object({ ...pageSpec, ref: z.string().min(1), quote: z.string().min(1).max(300) }).strict().optional() }).strict(), async input => {
      if (input.status === 'completed' && !searchReady) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 尚未完成实际搜索，只能停止')
      if (input.status === 'completed' && (greeter.awaiting || pending)) throw new Error('TASK_RESULT_REQUIRED: 请先完成当前候选人的评估和招呼或停止并说明')
      if (input.status === 'completed' && qualifiedCount() - before < quota) {
        if (!input.exhaustion) throw new Error('SOURCING_QUOTA_NOT_REACHED: 本平台未达到目标人数，请继续翻页；确无更多结果需引用exhaustion证据，操作受阻请停止')
        const page = broker.getPage(input.exhaustion.tabId, input.exhaustion.snapshotId)
        if (input.exhaustion.tabId !== preparedSearch?.tabId || preparedSearch.documentId && page.documentId !== preparedSearch.documentId) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 请先重新确认当前列表职位和筛选，再核对末尾提示')
        if (recommendation) assertRecommendationPage(page, entryUrl, entryAliases)
        verifySourcingExhaustion(page, input.exhaustion)
        diagnose('info', 'channel_exhausted', { channelCount: qualifiedCount() - before, channelLimit: quota, tabId: input.exhaustion.tabId, snapshotId: input.exhaustion.snapshotId, ref: input.exhaustion.ref })
      }
      if (input.status === 'stopped') {
        stopReason = input.reason
        done = true
        return status()
      }
      done = true; channel.status = input.status; channel.detail = safeError(input.status === 'completed' && qualifiedCount() - before < quota ? `已找到 ${qualifiedCount() - before}/${quota} 人，${recommendation ? '人才推荐已无更多结果，本渠道结束，未转人才搜索' : '平台已无更多结果'}；${input.reason}` : input.reason); await ctx.save(job); return status()
    }),
  ]

  // Recovery changes navigation ownership only. The model supplies locators;
  // immutable, ownership-checked text goes through the same isolated evaluator.
  // Commit consumes that captured evidence without re-reading expiring refs
  // after the model call. Subsequent browser inputs still require fresh refs.
  const recoveryTools = (evaluator: BrowserAgentRunner) => tools.map(tool => {
    if (tool.name === 'sourcing_select_candidate') return hook(tool.name,
      '引用同一卡片的候选身份和证据节点；宿主读取原文、独立初筛并计算分数。无需填写assessments。只有qualified=true才能打开详情。',
      selectionSpec.omit({ listAssessments: true }).strip(), async (input, s) => {
        if (greeter.awaiting) throw new Error('TASK_RESULT_REQUIRED: 先完成当前候选人的招呼')
        if (!searchReady || !job.requirements) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 先确认实际搜索条件')
        const evidence = await readCard(input, s)
        if (pending) return selectCandidate({ ...input, listAssessments: [] }, s, evidence)
        if (evidence.duplicate) return selectCandidate({ ...input, listAssessments: [] }, s, evidence)
        const [row] = await evaluateSources(evaluator, { ...job.requirements, listCriteria: activeListCriteria() }, [{ sourceId: evidence.key, name: input.name, text: evidence.evidenceText }], s, ctx.logger, 'preview', activeCandidateFilters(), undefined, cityFilterPolicy)
        return selectCandidate({ ...input, name: row!.candidateName || input.name, listAssessments: row!.listAssessments }, s, evidence)
      })
    if (tool.name === 'sourcing_record_candidate') return hook(tool.name,
      '引用当前候选人的已读简历节点；宿主读取原文、独立评估并保存。无需填写fields、assessments、analysis。',
      recordSpec.omit({ candidateName: true, fields: true, assessments: true, analysis: true, filterAssessments: true }).strip(), async (input, s) => {
        if (!pending || !job.requirements) throw new Error('先选择当前候选人')
        if (qualifiedCount() >= totalTarget || qualifiedCount() - before >= quota) throw new Error('TASK_LIMIT_REACHED: 本渠道或本轮已达到人数上限')
        const captured = await collectResume(input, s)
        if (!captured.resumeText) throw new Error('未读取到可归属当前候选人的简历')
        assertResumeContent(captured.resumeText)
        const { name, key } = pending
        phase = 'evaluating'
        await ctx.progress(job, phase, job.deepThinking ? `候选人[${name}]正在深度思考分析匹配度（预计较慢）` : `候选人[${name}]正在分析匹配度`)
        let row
        try {
          const assessmentRunner: BrowserAgentRunner = options => evaluator({ ...options, reasoningMode: options.reasoningMode ?? (job.deepThinking ? 'deep' : 'fast') })
          const results = await evaluateSources(assessmentRunner, job.requirements, [{ sourceId: hash({ candidate: key, text: captured.resumeText }), name, text: captured.resumeText }],
            s, ctx.logger, 'detail', activeCandidateFilters(), undefined, cityFilterPolicy,
            () => ctx.progress(job, 'evaluating', `候选人[${name}]评分超时，正在重试一次`), minimumScore, { jobId: job.id, candidateKey: key }, false)
          row = results[0]
        } catch (error) {
          if (!(error instanceof AssessmentRetryFailed)) throw error
          return tools.find(item => item.name === 'sourcing_skip_candidate')!.execute(
            error.kind === 'validation' ? { reason: error.message, assessmentFailed: true } : { reason: error.message, assessmentTimeout: true }, s)
        }
        return recordCandidate({ ...input, ...(row!.candidateName ? { candidateName: row!.candidateName } : {}), fields: row!.fields, assessments: row!.assessments, filterAssessments: row!.filterAssessments, analysis: judgementAnalysis(row!, job.requirements) }, s, captured)
      })
    return tool
  })

  let lastRecoveryImageId: string | undefined
  let entryTabId: number | undefined
  const seedPage = async () => {
    if (retryTab === undefined) {
      const started = Date.now()
      await ctx.progress(job, 'searching', `正在加载${PLATFORMS[channel.platform].label}${recommendation ? '推荐页' : '搜索页'}`)
      // 51job only records list responses after monitoring starts.
      const monitor = channel.platform === 'job51' ? async (tabId: number) => {
        await ctx.call('browser_network_requests', { tabId, policy: { allowedOrigins: [...origins], riskLevel: 'read' } }, signal)
          .catch(() => signal.throwIfAborted())
      } : undefined
      const seeds = await bootstrapSourcing(broker, entryUrl, recommendation, signal, entryAliases, channel.platform, monitor)
      diagnose('info', 'entry_loaded', { durationMs: Date.now() - started, sourceMode })
      const entry = broker.currentPage()
      if (isSourcingDocument(entry?.url, entryUrl, entryAliases)) entryTabId = entry.tabId
      positionSelectorSeen = hasSourcingPositionSelector(entry)
      return seeds
    }
    const snapshot = broker.tools.find(tool => tool.name === 'browser_snapshot')!
    const args = { tabId: retryTab }
    const value = await snapshot.execute(args, signal)
    const ready = await waitForSourcingEntry(broker, retryTab, entryUrl, recommendation, signal, entryAliases, channel.platform)
    const page = broker.getPage(retryTab)
    checkPage(page)
    if (!isSourcingDocument(page.url, entryUrl, entryAliases)) throw new Error('SEARCH_CONDITIONS_UNVERIFIED: 刷新后寻聘入口发生变化')
    return [ready ?? { name: snapshot.name, args, value }]
  }
  const runWorkflow = async () => runSourcingWorkflow(platform, { broker, job, signal, pacer,
      capturePageImage: async (page, captureSignal) => {
        const timeout = AbortSignal.timeout(3000)
        const combined = AbortSignal.any([signal, ...(captureSignal ? [captureSignal] : []), timeout])
        try {
          const policy = { allowedOrigins: [...origins], riskLevel: 'read' }
          const makeBase = (frameId?: number) => ({
            tabId: page.tabId, ...(frameId ? { frameId } : {}),
            format: 'image',
            ...(lastRecoveryImageId ? { replaceImageId: lastRecoveryImageId } : {}),
            policy,
          })
          const current = (() => {
            try { return broker.getPage(page.tabId) } catch { return broker.currentPage() }
          })()
          const fitsViewport = (item: any, viewport: any) => {
            const b = item?.bounds
            if (!b || !viewport) return false
            return b.x >= -2 && b.y >= -2 && b.width >= 120 && b.height >= 120
              && b.x + b.width <= viewport.width + 2 && b.y + b.height <= viewport.height + 2
          }
          // Every browser_capture_content call must satisfy SELECTOR_XOR_REF (never omit both).
          const attempts: Record<string, unknown>[] = []
          const currentMatchesFrame = current?.tabId === page.tabId && (current.frameId ?? 0) === (page.frameId ?? 0)
            && current.snapshotId && current.documentId
          if (currentMatchesFrame) {
            const dialogRef = current.dialogs?.[0]?.ref
            const dialogItem = dialogRef ? current.items?.find((item: any) => item.ref === dialogRef) : undefined
            if (dialogRef && (!dialogItem?.bounds || fitsViewport(dialogItem, current.viewport))) {
              attempts.push({ ...makeBase(page.frameId), snapshotId: current.snapshotId, documentId: current.documentId, ref: dialogRef })
            }
          }
          // When obstructed inside an iframe, the outer top shell (frameId=0) is typically viewport-sized
          // and visually shows both the outer popup/mask and the inner iframe.
          if (page.frameId) {
            attempts.push({ ...makeBase(0), selector: 'body' })
          }
          attempts.push({ ...makeBase(page.frameId), selector: 'body' })
          if (currentMatchesFrame && current.viewport && Array.isArray(current.items)) {
            const fitted = current.items
              .filter((item: any) => item.ref && fitsViewport(item, current.viewport))
              .sort((a: any, b: any) => (b.bounds.width * b.bounds.height) - (a.bounds.width * a.bounds.height))[0]
            if (fitted && !attempts.some(a => a.ref === fitted.ref)) {
              attempts.push({ ...makeBase(page.frameId), snapshotId: current.snapshotId, documentId: current.documentId, ref: fitted.ref })
            }
          }
          let captured: any
          for (const args of attempts) {
            try {
              captured = await ctx.call('browser_capture_content', args, combined)
              if (captured?.captureId && captured.mimeType === 'image/png') break
            } catch (error) {
              signal.throwIfAborted()
              if (!/CAPTURE_REGION_CLIPPED|ELEMENT_NOT_FOUND|ELEMENT_NOT_IN_VIEWPORT/.test(String(error))) break
            }
          }
          if (!captured?.captureId || captured.mimeType !== 'image/png') return undefined
          const file = await readCapturedFile(captured.captureId, args => ctx.call('artifact_read', { ...args, policy }, combined), combined)
          const data = new Uint8Array(await file.blob.arrayBuffer())
          lastRecoveryImageId = captured.captureId
          return data.byteLength ? { data, mediaType: 'image/png' as const, name: 'recovery-page.png' } : undefined
        } catch {
          signal.throwIfAborted()
          return undefined
        }
      },
      openBackgroundTab: async (url: string) => {
        const opened: any = await ctx.call('browser_open_tab', { url, policy: { allowedOrigins: [...origins], riskLevel: 'browser_mutation' } }, signal)
        checkPage(opened?.output ?? opened)
        checkPage(opened?.snapshot ?? opened?.output?.snapshot)
        const tabId = Number(opened?.tabId ?? opened?.id)
        return Number.isInteger(tabId) && tabId > 0 ? tabId : undefined
      },
      closeTab: async (tabId: number) => {
        signal.throwIfAborted()
        await pacer.waitForDetail(signal)
        await ctx.call('browser_close_tab', { tabId, policy: { allowedOrigins: [...origins], riskLevel: 'browser_mutation' } }, signal)
      },
      readNetworkJson: async (tabId: number, urlPattern: RegExp, fields?: string[]) => {
        const policy = { allowedOrigins: [...origins], riskLevel: 'read' }
        const listed: any = await ctx.call('browser_network_requests', { tabId, policy }, signal).catch(() => undefined)
        const rows = Array.isArray(listed?.requests) ? listed.requests : Array.isArray(listed?.items) ? listed.items : []
        const matches = rows.filter((r: any) => r?.status === 200 && r?.responseRef && /json/i.test(String(r.mimeType ?? '')) && urlPattern.test(String(r.url ?? '')))
        const results: { url: string; data: any }[] = []
        for (const row of matches.slice(-10)) {
          let resp: any = await ctx.call('browser_network_response', { tabId, responseRef: row.responseRef, ...(fields ? { fields, maxBytes: 2097152 } : { maxBytes: 1048576 }), policy }, signal).catch(() => undefined)
          // 旧版扩展可能尚未支持 fields 或 2MB 上限，失败时自动降级为标准 1MB 读取。
          if (resp?.data === undefined && fields) {
            resp = await ctx.call('browser_network_response', { tabId, responseRef: row.responseRef, maxBytes: 1048576, policy }, signal).catch(() => undefined)
          }
          if (resp?.data !== undefined) results.push({ url: String(row.url), data: resp.data })
        }
        return results
      } }, { tools, recoveryTools,
      preview: async (card, previewSignal) => {
        const page = broker.currentPage()
        if (card.sourceTab) cardFeeds.set(`${page.snapshotId}:${card.ref}`, card.sourceTab)
        if (card.platformIdentity) observedCardIdentities.set(`${page.snapshotId}:${card.ref}`, card.platformIdentity)
        const evidence = await readCard({ ...card, tabId: page.tabId, snapshotId: page.snapshotId }, previewSignal)
        return { text: evidence.evidenceText, duplicate: evidence.duplicate, candidateKey: evidence.key }
      },
      onScreeningStart: () => { channel.screeningStarted = true },
      setAppliedUiFilters: fields => { appliedUiFilters = new Set(fields) },
      setCityFilterPolicy: policy => { cityFilterPolicy = policy },
      skipGreeting,
      setDetailIdentity: identity => { observedDetailIdentity = identity },
      complete: () => done || !greeter.awaiting && qualifiedCount() - before >= quota,
      remaining: () => Math.max(0, quota - (qualifiedCount() - before)),
      progress: (message, stage) => ctx.progress(job, stage ?? 'reading', message),
      state: () => ({ searchReady, pending: pending?.name, needsGreeting: !!greeter.awaiting, candidateKey: greeter.awaiting ?? pending?.key, selectedCandidate: selectedCandidate() }),
      captured: () => pending && ({ name: pending.name, text: pending.parts.join('\n'), scope: pending.detailSeen ? 'online' : 'summary' }),
    }, agent, { system: sourcingSystem(sourceMode) + `\n${recommendation ? platform.sourcingHints : platform.sourcingSearchHints ?? ''}`, goal: { task: recommendation ? '从人才推荐寻聘并评估职位匹配度' : '搜索人才并评估职位匹配度', platform: channel.platform,
      entryUrl, sourceMode,
      position: job.position && { id: job.position.id, name: job.position.name, city: job.position.city, department: job.position.department, description: job.position.description }, supplement: job.supplement, supplementParts: supplementParts(job.supplement), requirements: job.requirements, autoGreet: !!job.autoGreet, minimumScore, platformJobs: job.platformJobs?.[channel.platform],
      searchFilters: job.searchFilters, searchOrder: ['select_platform_position', 'apply_city_experience_education', 'confirm_search', 'read_and_score_candidates'], channelLimit: quota, totalLimit: totalTarget, limitScope: job.limitScope, previousCount: previous.size }, tools, signal,
      initialToolResults: await seedPage(), maxTurns: 24 + quota * 14, maxDurationMs: Math.max(1, deadline - Date.now()),
      modelPurpose: 'navigation', maxOutputTokens: 8192,
      slowModelThresholdMs: 0,
      onSlowModel: info => info.reason === 'max-tokens-retry' ? ctx.progress(job, phase, 'AI 输出超出长度限制，正在重试一次') : undefined,
      logger: ctx.logger, isComplete: () => done || !greeter.awaiting && qualifiedCount() - before >= quota,
      isFatal: error => isPlatformLoginRequired(error) || isPlatformRiskControl(error) || isSourcingSafetyLimit(error) || /OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE/.test(String(error)),
      // Only host-verified milestones enter the persisted progress feed; rejected list identities stay transient.
      onProgress: async () => { signal.throwIfAborted() } })
  return {
    stopReason: () => stopReason,
    publishStop: () => {
      if (stopReason) { channel.status = 'stopped'; channel.detail = safeError(stopReason) }
    },
    reload: async () => {
      signal.throwIfAborted()
      const page = broker.currentPage()
      const history = broker.tools.find(tool => tool.name === 'browser_history')
      const list = broker.tools.find(tool => tool.name === 'browser_list_tabs')
      const snapshot = broker.tools.find(tool => tool.name === 'browser_snapshot')
      // A resume may be open in a separate tab. Only refresh the list used
      // to verify the search, never a detail tab or another matching window.
      const tabId: number | undefined = preparedSearch?.tabId ?? entryTabId ?? page?.tabId
      if (!history || !list || !snapshot || !tabId
        || job.greetings?.some(row => row.stage === 'unknown' || row.stage === 'sending' && row.attemptedAt)) return
      checkPage(page)
      await pacer.waitForDetail(signal)
      const listed: any = await list.execute({}, signal)
      const tabs = Array.isArray(listed) ? listed : listed?.tabs ?? []
      const tab = tabs.find((t: any) => (t.tabId ?? t.id) === tabId)
      if (!isSourcingDocument(tab?.url, entryUrl)) return
      // A verification dialog can appear while the navigation model is thinking.
      const supportsFrame = !!(snapshot.inputSchema.properties as any)?.frameId
      if (page?.tabId && page.tabId !== tabId && tabs.some((t: any) => (t.tabId ?? t.id) === page.tabId)) {
        await snapshot.execute({ tabId: page.tabId }, signal)
        checkPage(broker.getPage(page.tabId))
      }
      await snapshot.execute({ tabId, ...(supportsFrame ? { frameId: 0 } : {}) }, signal)
      const current = broker.getPage(tabId)
      checkPage(current)
      if (!isSourcingDocument(current.url, entryUrl, entryAliases) || Date.now() >= deadline) return
      if (greeter.awaiting && !await greeter.skipUnsent(greeter.awaiting, '页面异常，无法核验招呼')) return
      if (qualifiedCount() - before >= quota) { stopReason = ''; return }
      if (pending) {
        const abandonedKey = pending.key
        pending = undefined
        await saveReview.clearPending(channel.platform, abandonedKey)
      }
      diagnose('warn', 'page_reload_started', { tabId, saved: qualifiedCount() - before, quota })
      await ctx.progress(job, 'searching', `${PLATFORMS[channel.platform].label}${recommendation ? '推荐页' : '搜索页'}暂时无法继续，正在自动刷新并重试（1/1），已保留 ${qualifiedCount() - before} 位达标人选`)
      signal.throwIfAborted()
      await history.execute({ tabId, action: 'reload', purpose: 'navigation' }, signal)
      signal.throwIfAborted()
      await ctx.progress(job, 'searching', `${PLATFORMS[channel.platform].label}页面已刷新，正在重新核对职位和筛选条件，继续本轮寻聘`)
      return tabId
    },
    run: async () => {
      try { return await runWorkflow() } finally {
        // Preserve the original challenge even if a driver wraps it as a failed click.
        pause.signal.throwIfAborted()
      }
    },
    complete: () => (done && !stopReason) || (!greeter.awaiting && qualifiedCount() - before >= quota),
    failureDetail: () => `停止环节：${({ preparing: '提炼职位要求', searching: recommendation ? '核对推荐职位和筛选' : '提交和核对搜索', reading: '定位或读取候选人', evaluating: '匹配分析与保存', greeting: '核验职位并打招呼' })[phase]}${lastIssue ? `；最近问题：${lastIssue}` : ''}`,
    finish: () => diagnose('info', 'channel_finished', { status: channel.status, aborted: signal.aborted, scanned: job.scanned ?? 0, skippedLowScore: job.skippedLowScore ?? 0,
      candidateCount: job.candidates.length, channelCount: qualifiedCount() - before, channelLimit: quota, candidatePending: !!pending, candidateKey: pending?.key,
      pendingResumeCharacters: pending?.parts.join('\n').length ?? 0, detailSeen: pending?.detailSeen ?? false, greetingPending: !!greeter.awaiting }),
  }
}
