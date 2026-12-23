import { LiveList } from '../live-list.js'
import type { BrowserAgentOptions, BrowserAgentResult, BrowserAgentTool, BrowserAgentSeed } from '../browser-agent.js'
import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserAgentRunner } from '../host-browser-agent.js'
import type { RecruitmentPlatform } from '../platforms/types.js'
import type { ResumeLocator, SourcingCard, SourcingDriverContext, SourcingOperations } from './types.js'
import { AssessmentRetryFailed, evaluateSources, judgementAnalysis, screenListRelevance } from './evaluator.js'
import { hash } from '../store.js'
import { normalized, recoverablePageError } from '../page-actions.js'
import { SourcingHandoff } from './browser.js'
import { browserFailureCode } from '../browser-errors.js'
import { sourcingMode } from './source.js'
import { LIST_REQUIREMENTS_PROMPT } from './list-screening.js'
import { matchingInstructions, requirementsGoal } from './matching-skill.js'
import { assertPlatformPageLogin, isPlatformLoginRequired, isPlatformRiskControl } from '../platform-login.js'
import { sourcingMinimumScore } from '../../shared/sourcing-score.js'
import { isSourcingSafetyLimit, SourcingSafetyLimitError } from './safety-pacing.js'
import { tryDismissObstruction } from './obstruction.js'
import { SAFE_DISMISS_LABEL } from '../sourcing-policy.js'

/** Platform code runs first. Navigation inference starts only at an unexpected
 * state and yields back to the same driver after recovery. Assessment models
 * receive immutable business evidence, never browser tools. */
export async function runSourcingWorkflow(platform: RecruitmentPlatform, context: SourcingDriverContext,
  operations: SourcingOperations, agent: BrowserAgentRunner, fallback: BrowserAgentOptions): Promise<BrowserAgentResult> {
  const started = Date.now(), budget = fallback.maxDurationMs ?? Math.max(60 * 60 * 1000, (context.job.limit ?? 20) * 4 * 60 * 1000)
  const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(new Error('SOURCING_DURATION_BUDGET')), budget)
  const signal = AbortSignal.any([context.signal, deadline.signal])
  const onSlowModel = fallback.onSlowModel
  const baseCandidateFilters = sourcingMode(context.job) === 'recommend' ? context.job.searchFilters : undefined
  const activeUiFilters = () => new Set(driver?.appliedUiFilters?.() ?? [])
  const activeCandidateFilters = () => {
    if (!baseCandidateFilters) return undefined
    const applied = activeUiFilters()
    return Object.fromEntries(Object.entries(baseCandidateFilters).filter(([field]) => !applied.has(field as 'city' | 'education' | 'experience')))
  }
  const activeListRequirements = () => {
    const req = context.job.requirements!
    const applied = activeUiFilters()
    if (!applied.size || !req.listCriteria?.length) return req
    return { ...req, listCriteria: req.listCriteria.filter(c => !applied.has(c.field as 'city' | 'education' | 'experience')) }
  }
  let modelMs = 0, turns = 0
  let progressRevision = 0
  let confirmedSearch = false
  let failedState: string | undefined
  let lastHandoff: string | undefined
  let obstructionFrame: number | undefined
  let awaitingFilterHandoff = false
  let filterPanelSeenOpen = false
  let filterProgressVersion = 0
  let filterHandoffSteps = 0
  let filterStalledTurns = 0
  const filterVisitedStates = new Set<string>()
  const hasFilterDrawerOpen = (page: any) => {
    const items = (page?.items ?? []).filter((item: any) => item?.ref
      && !(Array.isArray(item.states) && item.states.some((s: string) => ['hidden', 'invisible', 'blocked_by_dialog', 'occluded'].includes(s))))
    const confirm = items.some((item: any) => /^(?:确定|完成|应用|查看)(?:\s*[·•(（]?\d+[)）]?)?$/.test(normalized(item.name)) && (!item.bounds || item.bounds.y > 100))
    const clear = items.some((item: any) => /^(?:清除|清空|重置)$/.test(normalized(item.name)) && (!item.bounds || item.bounds.y > 100))
    return confirm && clear
  }
  const filterStateSignature = () => {
    const page = context.broker.currentPage()
    return hash({
      url: page?.url,
      frameUrl: page?.frameUrl,
      items: (page?.items ?? []).map((item: any) => [item.role, item.name, item.value, item.states]),
    })
  }
  let unreadableResumes = 0
  let invalidAssessments = 0
  const work = new LiveList<SourcingCard>(card => card.sourceId)
  const log = (event: string, fields: Record<string, unknown>) => {
    try { fallback.logger?.write('info', `sourcing.fast_${event}`, fields) } catch {}
  }
  const driver = platform.createSourcingDriver?.({ ...context, signal, progress: operations.progress, log })
  let prepared = false
  const reasoningMode = context.job.deepThinking ? 'deep' as const : 'fast' as const
  const scopedAgent: BrowserAgentRunner = async options => {
    const result = await agent({ ...options, reasoningMode: options.reasoningMode ?? reasoningMode, signal: AbortSignal.any([signal, options.signal]),
      maxDurationMs: Math.min(options.maxDurationMs ?? budget, Math.max(1, budget - (Date.now() - started))) })
    modelMs += result.modelMs; turns += result.turns
    if (/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE/.test(result.message)) throw new Error(result.message)
    return result
  }
  const finish = (result: BrowserAgentResult) => {
    log('execution_finished', { durationMs: Date.now() - started, navigationTurns: result.turns - turns,
      assessmentTurns: turns, modelMs: result.modelMs, toolMs: result.toolMs, completed: operations.complete() })
    return result
  }
  const executeOperation = async (name: string, args: Record<string, unknown>, executionSignal: AbortSignal) => {
    executionSignal.throwIfAborted()
    const tool = operations.tools.find(t => t.name === name)
    if (!tool) throw new Error('SOURCING_OPERATION_MISSING')
    const value = await tool.execute(args, executionSignal)
    return value as any
  }
  const stateKey = () => {
    const page = context.broker.currentPage()
    return hash({ state: operations.state(), document: page?.documentId, url: page?.url,
      // Refreshing refs/online hints cannot restart a failed fixed route. A
      // real input or a host milestone can; the driver still checks its result.
      inputRevision: context.broker.inputRevision,
      ...(context.broker.inputRevision === undefined ? { items: page?.items?.map((item: any) => [item.role, item.name, item.value, item.states]) } : {}) })
  }
  const recoverable = (error: unknown) => !isPlatformLoginRequired(error) && !isPlatformRiskControl(error) && !isSourcingSafetyLimit(error)
    && !/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE|SOURCING_ASSESSMENT_INCOMPLETE|SOURCING_ASSESSMENT_REPEATED_INVALID|BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE|FAILED)/.test(String(error))
    && (error instanceof SourcingHandoff || recoverablePageError(error)
      || /^(?:SOURCING_|SEARCH_CONDITIONS_UNVERIFIED|SEMANTIC_DETAILS_UNAVAILABLE)/.test(error instanceof Error ? error.message : ''))
  const STARTUP_HEADER_BLOCKED_PATTERN = /recommendation_not_ready|job_selector_missing|search_header_not_visible|job_trigger_unknown|recommendation_position_not_found|boss_position_unverified/
  const isObstructionSignal = (error: unknown, page: any) =>
    /ELEMENT_OCCLUDED|PAGE_DIALOG_BLOCKED|(?:unexpected.*dialog|list_has_dialog|scroll_anchor_missing|dialog_requires_interpretation)/i.test(String(error))
    || STARTUP_HEADER_BLOCKED_PATTERN.test(String(error))
    || !!page?.dialogs?.length
    || (page?.items ?? []).some((item: any) => Array.isArray(item?.states) && item.states.includes('occluded'))
  const collection: BrowserAgentTool = {
    name: 'sourcing_collect',
    description: '恢复到已知页面后继续平台固定流程。宿主已先执行过，并会在你处理异常后自动接回；无需逐个选择、滚动或读取已知列表。尚未改变页面时不要重复调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }, readOnly: false,
    failureKey: () => 'platform-collection',
    contextSnapshot: (args, value) => context.broker.contextSnapshot(args, value),
    recover: async (error, _args, toolSignal) => {
      const page = context.broker.currentPage()
      const hostState = operations.state()
      const filterSetup = /boss_filters_not_applied/.test(String(error))
      const occludedItems = (page?.items ?? []).some((item: any) => Array.isArray(item?.states) && item.states.includes('occluded'))
      const obstruction = /ELEMENT_OCCLUDED|PAGE_DIALOG_BLOCKED|(?:unexpected.*dialog|list_has_dialog|scroll_anchor_missing|dialog_requires_interpretation)/.test(String(error))
        || (!filterSetup && STARTUP_HEADER_BLOCKED_PATTERN.test(String(error)) && (occludedItems || !!page?.frameId))
        || (!!page?.dialogs?.length && !filterSetup && !/filter_(?:dialog|position_context)/.test(String(error)))
      if (filterSetup) {
        awaitingFilterHandoff = true
        filterPanelSeenOpen = false
        filterHandoffSteps = 0
        filterStalledTurns = 0
        filterVisitedStates.clear()
      }
      let obstructionContext: Record<string, unknown> | undefined
      let observation: unknown
      if (page?.tabId) {
        const snapshot = context.broker.tools.find(tool => tool.name === 'browser_snapshot')!
        const supportsFormat = !!(snapshot.inputSchema?.properties as any)?.format
        const supportsFrameId = !!(snapshot.inputSchema?.properties as any)?.frameId
        const supportsViewportOnly = !!(snapshot.inputSchema?.properties as any)?.viewportOnly
        try {
          observation = await snapshot.execute({ tabId: page.tabId,
            ...(filterSetup && page.frameId && supportsFrameId ? { frameId: page.frameId } : {}),
            ...(filterSetup && supportsViewportOnly ? { viewportOnly: false } : {}),
            ...(supportsFormat && (obstruction || filterSetup || hostState.pending || hostState.needsGreeting) ? { format: 'dom' } : {}) }, toolSignal)
          if (filterSetup) {
            filterVisitedStates.add(filterStateSignature())
            filterPanelSeenOpen = hasFilterDrawerOpen(context.broker.currentPage())
          }
          if (obstruction) {
            const current = context.broker.currentPage()
            obstructionContext = { blockedFrameId: page.frameId ?? 0, activeFrameId: current?.frameId ?? 0,
              next: '先识别并处理遮挡，再继续人选。检查前景弹窗/遮罩层和关闭控件（如「×」「关闭」「我知道了」「暂不需要」「跳过」）；无文字的关闭图标先browser_inspect_element核对其关闭语义及弹窗归属再点击，或尝试browser_press_key(Escape)。若当前在iframe内且未见关闭控件，检查外层主帧frameId=0。不要点击被遮挡的姓名或招呼按钮，不要用确认/购买/发送代替关闭，也不要连续只调browser_snapshot。关闭后读取新快照确认弹窗消失，再恢复原列表帧和当前候选人。' }
            // An outer-page overlay can cover an otherwise readable iframe.
            // Keep only the latest observation actionable for this tab.
            const closeInFrame = current?.items?.some((item: any) =>
              (SAFE_DISMISS_LABEL.test(String(item.name ?? '').trim())
                || current?.dialogs?.some((dialog: any) => dialog.closeRef === item.ref))
              && !/(?:hidden|invisible|occluded|blocked_by_dialog)/.test(JSON.stringify(item.states ?? [])))
            if (page.frameId && !closeInFrame && (snapshot.inputSchema?.properties as any)?.frameId) {
              observation = await snapshot.execute({ tabId: page.tabId, frameId: 0, ...(supportsFormat ? { format: 'dom' } : {}) }, toolSignal)
              obstructionContext.activeFrameId = 0
              obstructionContext.returnFrameId = page.frameId
              obstructionFrame = page.frameId
            }
          }
        } catch (error) {
          toolSignal.throwIfAborted()
          observation = { error: browserFailureCode(error) ?? 'OBSERVATION_UNAVAILABLE' }
        }
      }
      if (obstruction) failedState = stateKey()
      const captured = operations.captured()
      return { hostState, requirements: context.job.requirements, ...(filterSetup ? { searchFilters: context.job.searchFilters } : {}), observation, ...(obstructionContext ? { obstruction: obstructionContext } : {}), processedCandidateKeys: work.recent(80),
        capturedResume: captured && { name: captured.name, characters: captured.text.length, scope: captured.scope },
        next: obstructionContext
          ? String(obstructionContext.next)
          : filterSetup
          ? '固定流程未能自动应用当前页面的基础筛选（见 searchFilters）。请观察当前页面快照，自主定位并打开筛选入口或筛选面板，按 searchFilters 勾选对应的工作经验（覆盖目标区间）和学历（最低学历及以上）等条件，点击确认/应用按钮使列表刷新。若页面确实无对应筛选项或受会员限制，关闭筛选面板即可。完成后调用 sourcing_confirm_search(mode=position)（filters 可引用已生效条件，也可留空）或调用 sourcing_collect 交回宿主继续列表初筛。'
          : hostState.pending
          ? '候选人已完成列表初筛并处于待处理状态。hostState.selectedCandidate 是当前人选的稳定身份和列表依据；按当前平台的简历入口（链接或明确的查看控件）打开同一人的详情，再读取、评估和保存。姓名文本本身不一定是入口，找不到可验证的入口时不要反复点击同一节点，按平台提示停止并说明。不要再次选择或替换候选人；确实无法定位时调用sourcing_skip_candidate后继续。'
          : hostState.needsGreeting ? '当前人选已保存，先核对并完成同一人的招呼；不能重选、跳过或重发结果未知的动作。'
          : '本轮已处理的候选标识在processedCandidateKeys中。只处理当前可见的新人；duplicate=true不需要再调用skip。当前屏都已处理时，滚动实际候选列表或准备好页面后调用sourcing_collect。不要反复选择旧人；不得重发结果未知的动作。' }
    },
    execute: async (args, executionSignal) => {
      const signal = AbortSignal.any([context.signal, deadline.signal, executionSignal])
      const execute = (name: string, input: Record<string, unknown>) => executeOperation(name, input, signal)
      if (Object.keys(args).length) throw new Error('SOURCING_ARGUMENT_INVALID: sourcing_collect 不接受额外参数')
      signal.throwIfAborted()
      assertPlatformPageLogin(context.broker.currentPage())
      if (failedState === stateKey()) throw new SourcingHandoff('collection_state_unchanged')
      awaitingFilterHandoff = false
      if (!driver) throw new SourcingHandoff('platform_driver_missing')
      try {
        if (!await driver.recognizes()) throw new SourcingHandoff('page_not_recognized')
        if (!context.job.requirements?.listCriteria) {
          let defined = false
          const define = operations.tools.find(t => t.name === 'sourcing_define_requirements')!
          const defineResult = await scopedAgent({ system: matchingInstructions() + '\n当前阶段：提炼要求。quote逐字引用职位或补充原文，关键词出自职位名或要求。已有criteria时原样保留。' + LIST_REQUIREMENTS_PROMPT + '只调用 sourcing_define_requirements 一次。',
            goal: requirementsGoal(context.job.position, context.job.supplement ?? '', context.job.requirements), signal, tools: [{ ...define, execute: async (args, s) => {
              const result = await define.execute(args, s); defined = true; return result
            } }], maxTurns: 3, modelPurpose: 'assessment', maxOutputTokens: 8192, slowModelThresholdMs: 0, onSlowModel, isComplete: () => defined, logger: fallback.logger })
          if (!defined) {
            if (/BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE|FAILED)/.test(defineResult.message)) throw new Error(defineResult.message)
            throw new SourcingHandoff('requirements_incomplete')
          }
          // Rubric extraction can take tens of seconds; refresh the page snapshot before driver inspection.
          const current = context.broker.currentPage()
          const snapshot = context.broker.tools.find(tool => tool.name === 'browser_snapshot')
          if (current?.tabId && snapshot) {
            try { await snapshot.execute({ tabId: current.tabId }, signal) } catch { /* Driver will handle page state. */ }
          }
        }
        const returnToList = async () => {
          if (operations.complete()) return
          await context.pacer?.waitForDetail(signal, operations.progress)
          const returned = await driver.returnToList()
          if (returned) await execute('sourcing_confirm_search', returned)
          await context.pacer?.afterCloseResume(signal)
        }
        const openDetail = async (card: SourcingCard) => {
          try { return await driver.open(card) }
          catch (error) {
            signal.throwIfAborted()
            if (error instanceof Error && error.message === 'JOB51_BACKGROUND_DETAIL_UNAVAILABLE') {
              await execute('sourcing_skip_candidate', { reason: '无法确认前程无忧简历后台打开地址或标签页，已跳过' })
              log('background_detail_unavailable', { skipped: true })
              return
            }
            // A canvas or background tab can open even when its locator never resolves.
            if (!signal.aborted && driver.hasOpenResume?.(card.name)) context.pacer?.beginDetail()
            throw error
          }
        }
        const finishSelected = async (name: string, candidateSource: string, locator: ResumeLocator) => {
          context.pacer?.beginDetail()
          const skipUnreadable = async (reason: string) => {
            await execute('sourcing_skip_candidate', { reason: reason + '，未保存，继续寻找下一位候选人' })
            await returnToList()
            unreadableResumes++
            log('resume_unreadable', { consecutive: unreadableResumes, skipped: true })
            if (unreadableResumes >= 3) throw new Error('RESUME_IMAGE_REPEATED_UNREADABLE: 连续 3 位候选人的简历未能完整读取或核验，已停止，已有结果保留')
            await operations.progress?.(`候选人[${name}]${reason}，已跳过，正在继续寻聘`)
          }
          const incompleteText = (error: unknown) => error instanceof Error && /^RESUME_TEXT_INCOMPLETE:/.test(error.message)
          const changed = (error: unknown) => error instanceof Error && /^CANDIDATE_EVIDENCE_CHANGED(?::|$)/.test(error.message)
          try { await execute('sourcing_read_resume', locator) }
          catch (error) {
            if (incompleteText(error)) return skipUnreadable('简历正文未能完整读取')
            if (!driver.hasOpenResume?.(name)) throw error
            if (changed(error)) return skipUnreadable('简历图片变化，复核未通过')
            if (!/^(?:RESUME_IMAGE_(?:UNREADABLE|TRANSCRIPTION_INVALID|INCOMPLETE)|CANVAS_UNREADABLE)(?::|\s|$)/.test(error instanceof Error ? error.message : '')) throw error
            return skipUnreadable('简历图片未完整识别')
          }
          const captured = operations.captured()
          if (!captured?.text || captured.scope !== 'online') throw new SourcingHandoff('resume_detail_incomplete')
          const sourceId = hash({ candidate: operations.state().selectedCandidate?.candidateKey ?? candidateSource, text: captured.text })
          const cityPolicy = driver.cityFilterPolicy?.() ?? 'expected_only'
          operations.setCityFilterPolicy?.(cityPolicy)
          let full
          const candidateKey = operations.state().selectedCandidate?.candidateKey
          try {
            const results = await evaluateSources(scopedAgent, context.job.requirements!, [{ sourceId, name, text: captured.text }],
              signal, fallback.logger, 'detail', activeCandidateFilters(), onSlowModel, cityPolicy,
              () => operations.progress?.(`候选人[${name}]评分超时，正在重试一次`, 'evaluating'),
              sourcingMinimumScore(context.job),
              candidateKey ? { jobId: context.job.id, candidateKey } : undefined)
            full = results[0]
          } catch (error) {
            if (!(error instanceof AssessmentRetryFailed)) throw error
            const validation = error.kind === 'validation'
            await execute('sourcing_skip_candidate', validation ? { reason: error.message, assessmentFailed: true } : { reason: error.message, assessmentTimeout: true })
            unreadableResumes = 0
            progressRevision++
            await returnToList()
            if (validation) {
              invalidAssessments++
              log('assessment_validation_skipped', { consecutive: invalidAssessments, skipped: true })
              if (invalidAssessments >= 3) throw new Error('SOURCING_ASSESSMENT_REPEATED_INVALID: 连续 3 位候选人的 AI 评分未通过核验，已停止，已有结果保留')
            } else invalidAssessments = 0
            return
          }
          // Re-observe after waiting so verification pages interrupt before saving or greeting.
          await context.pacer?.waitForDetail(signal, operations.progress)
          const fresh = await driver.resume(name)
          operations.setDetailIdentity?.(driver.detailIdentity?.(full!.candidateName || name, captured.text))
          let recorded
          try {
            recorded = await execute('sourcing_record_candidate', { ...fresh, scope: captured.scope, ...(full!.candidateName ? { candidateName: full!.candidateName } : {}), fields: full!.fields,
              assessments: full!.assessments, filterAssessments: full!.filterAssessments, analysis: judgementAnalysis(full!, context.job.requirements!) })
          } catch (error) {
            if (incompleteText(error)) return skipUnreadable('简历正文复核时未能完整读取')
            if (!changed(error) || !driver.hasOpenResume?.(name)) throw error
            return skipUnreadable('简历图片变化，复核未通过')
          }
          unreadableResumes = 0
          invalidAssessments = 0
          progressRevision++
          if (recorded.needsGreeting) await greetCandidate(full!.candidateName || name, recorded.candidateKey)
          await returnToList()
        }
        const greetCandidate = async (name: string, candidateKey: string) => {
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await execute('sourcing_greet_candidate', await driver.greeting(name, candidateKey))
              return
            } catch (error) {
              const code = browserFailureCode(error)
              signal.throwIfAborted()
              if (attempt < 2 && ['ELEMENT_NOT_FOUND', 'ELEMENT_NOT_IN_VIEWPORT', 'ELEMENT_OCCLUDED', 'ELEMENT_HIDDEN'].includes(code ?? '')) continue
              if (await operations.skipGreeting?.(candidateKey, error)) return
              throw error
            }
          }
        }
        const state = operations.state(), selected = state.selectedCandidate
        if (state.needsGreeting) {
          if (!selected) throw new SourcingHandoff('unfinished_candidate')
          await greetCandidate(selected.name, selected.candidateKey)
          await returnToList()
        } else if (state.pending) {
          if (!selected) throw new SourcingHandoff('unfinished_candidate')
          let locator: ResumeLocator | undefined
          if (driver.hasOpenResume?.() && !driver.hasOpenResume(selected.name)) await returnToList()
          if (context.broker.currentPage()?.dialogs?.length || driver.hasOpenResume?.(selected.name)) {
            try { locator = await driver.resume(selected.name) }
            catch (error) { if (!(error instanceof SourcingHandoff && error.reason === 'resume_closed')) throw error }
          }
          if (!locator) {
            const cards = await driver.cards()
            const matching: SourcingCard[] = []
            for (const card of cards.filter(card => card.name === selected.name || normalized(card.text).includes(normalized(selected.name)))) {
              // Driver text is a raw card view; selection uses verified source
              // parts and its own key. Compare those same sources on recovery.
              const preview = await operations.preview(card, signal)
              const sameEvidence = selected.listEvidenceHash ? hash(preview.text) === selected.listEvidenceHash
                : !!selected.verifiedListText && preview.text === selected.verifiedListText
              if (!preview.duplicate && sameEvidence && (preview.candidateKey === undefined || preview.candidateKey === selected.candidateKey)) matching.push(card)
            }
            if (matching.length === 1) locator = await openDetail(matching[0]!)
            else {
              await execute('sourcing_skip_candidate', { reason: '已选候选人的列表依据已变化或无法唯一定位，未保存，继续寻找下一位候选人' })
              log('selected_card_unavailable', { matchingCount: matching.length, skipped: true })
              await returnToList()
            }
          }
          if (locator) await finishSelected(selected.name, selected.candidateKey, locator)
        } else if (driver.hasOpenResume?.()) {
          // An explicit skip discards the selected source, not its UI modal.
          // Return through the owning driver before looking for the next card.
          await returnToList()
        }
        if (!prepared || !operations.state().searchReady) {
          if (operations.state().pending || operations.state().needsGreeting) throw new SourcingHandoff('unfinished_candidate')
          const confirmation = await driver.prepareSearch()
          operations.setAppliedUiFilters?.(driver.appliedUiFilters?.() ?? [])
          await execute('sourcing_confirm_search', confirmation)
          prepared = true
          log('search_ready', { durationMs: Date.now() - started, appliedUiFilters: [...activeUiFilters()] })
        }
        const maxSteps = Math.min(3000, Math.max(150, (context.job.limit ?? 20) * 12))
        for (let step = 0; step < maxSteps && !operations.complete(); step++) {
          signal.throwIfAborted()
          const state = operations.state()
          if (state.pending || state.needsGreeting) throw new SourcingHandoff('unfinished_candidate')
          const confirmation = await driver.prepareBatch?.()
          if (confirmation) {
            operations.setAppliedUiFilters?.(driver.appliedUiFilters?.() ?? [])
            await execute('sourcing_confirm_search', confirmation)
          }
          const cards: SourcingCard[] = []
          const batchKeys = new Set<string>()
          const visible = await driver.cards({ refresh: false })
          const unseen = work.observe(visible)
          const deferred = !!driver.shouldDeferCards?.(unseen)
          // Remaining quota limits accepted resumes, not screening throughput.
          // Even the final vacancy can require rejecting many visible cards.
          if (!deferred) {
            for (const card of unseen.slice(0, driver.batchLimit?.() ?? 3)) {
              const preview = await operations.preview(card, signal)
              if (preview.duplicate) work.done(card)
              else if (!preview.candidateKey || !batchKeys.has(preview.candidateKey)) {
                if (preview.candidateKey) batchKeys.add(preview.candidateKey)
                cards.push({ ...card, text: preview.text })
              }
            }
          }
          if (!cards.length) {
            // Duplicates may precede unseen cards on this same page; consume
            // those before advancing the browser or asking the model again.
            if (!deferred && visible.some(c => !work.handled(c))) continue
            try {
              await context.pacer?.beforeAdvance(signal, operations.progress)
            } catch (error) {
              if (error instanceof SourcingSafetyLimitError) {
                log('safety_limit_reached', { kind: error.kind, limit: error.limit, stats: context.pacer?.stats() })
                await execute('sourcing_finish', { status: 'stopped', reason: error.message.replace(/^SOURCING_SAFETY_LIMIT_REACHED:\s*/, '') })
                break
              }
              throw error
            }
            await operations.progress?.(deferred ? '当前可见人选与岗位关键词相关性较低，正在向下寻找更匹配的候选人' : '当前可见人选已处理，正在滚动查找下一批候选人')
            const next = await driver.advance()
            if (next.confirmation) {
              operations.setAppliedUiFilters?.(driver.appliedUiFilters?.() ?? [])
              await execute('sourcing_confirm_search', next.confirmation)
            }
            if (next.exhaustion) {
              await execute('sourcing_finish', { status: 'completed', reason: '平台已无更多结果', exhaustion: next.exhaustion })
              break
            }
            continue
          }
          operations.onScreeningStart?.()
          const listReq = activeListRequirements()
          if (listReq.listCriteria?.length) await operations.progress?.(`正在对当前可见的 ${cards.length} 位候选人进行列表初筛：${cards.map(card => `候选人[${card.name}]`).join('、')}`)
          log('preview_batch', { count: cards.length, remaining: operations.remaining(), skippedByUiFilters: !listReq.listCriteria?.length })
          const cityPolicy = driver.cityFilterPolicy?.() ?? 'expected_only'
          operations.setCityFilterPolicy?.(cityPolicy)
          const assessments = await evaluateSources(scopedAgent, listReq, cards, signal, fallback.logger, 'preview', activeCandidateFilters(), onSlowModel, cityPolicy)
          const lowRelevanceCards = !listReq.listCriteria?.length ? cards.filter(card => driver.isLowRelevanceCard?.(card)) : []
          const quickRejects = lowRelevanceCards.length
            ? await screenListRelevance(scopedAgent, listReq, lowRelevanceCards, signal, fallback.logger, onSlowModel)
            : new Map<string, string>()
          const prefetchedIds = new Set<string>()
          let safetyStopped = false
          try {
            // Paced sessions process one detail at a time, including background tabs.
            if (!context.pacer?.minimumDetailMs && driver.prefetchDetails && operations.remaining() >= 2 && cards.length >= 2) {
              const listCriteria = listReq.listCriteria ?? []
              const eligible = cards.filter(card => {
                if (quickRejects.has(card.sourceId)) return false
                const row = assessments.find(r => r.sourceId === card.sourceId)
                return !listCriteria.length || listCriteria.every(c => row?.listAssessments.find(a => a.field === c.field)?.state === 'match')
              }).slice(0, operations.remaining()).map(card => ({
                ...card,
                name: assessments.find(r => r.sourceId === card.sourceId)?.candidateName || card.name,
              }))
              if (eligible.length >= 2) {
                let prefetched: { sourceId: string; name: string; tabId: number; text: string }[] = []
                try {
                  prefetched = await driver.prefetchDetails(eligible, async () => {
                    await context.pacer?.beforeOpenResume(signal, operations.progress)
                  })
                } catch (error) {
                  if (error instanceof SourcingSafetyLimitError) {
                    log('safety_limit_reached', { kind: error.kind, limit: error.limit, stats: context.pacer?.stats() })
                    await execute('sourcing_finish', { status: 'stopped', reason: error.message.replace(/^SOURCING_SAFETY_LIMIT_REACHED:\s*/, '') })
                    safetyStopped = true
                  } else throw error
                }
                if (!safetyStopped && prefetched.length) {
                  for (const item of prefetched) prefetchedIds.add(item.sourceId)
                  if (prefetched.length >= 2) {
                    await operations.progress?.(`已预读 ${prefetched.length} 份简历，正在并发分析匹配度`, 'evaluating')
                    log('concurrent_eval_batch', { count: prefetched.length })
                  }
                  const settled = await Promise.allSettled(prefetched.map(item =>
                    evaluateSources(scopedAgent, context.job.requirements!, [{ sourceId: hash({ candidate: item.sourceId, text: item.text }), name: item.name, text: item.text }],
                      signal, fallback.logger, 'detail', activeCandidateFilters(), onSlowModel, cityPolicy, undefined, sourcingMinimumScore(context.job)),
                  ))
                  for (const outcome of settled) {
                    if (outcome.status === 'rejected') {
                      signal.throwIfAborted()
                      if (/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE/.test(String(outcome.reason))) throw outcome.reason
                    }
                  }
                }
              }
            }
            if (!safetyStopped) {
              while (!operations.complete() && cards.some(c => !work.handled(c))) {
                // Reuse batch scores, but take the next target from the live page.
                const current = await driver.cards()
                const next = work.observe(current)[0]
                const capturedCard = next && cards.find(c => c.sourceId === next.sourceId && c.sourceTab === next.sourceTab)
                if (!capturedCard) break
                let card: SourcingCard | undefined, ready = false, assessedText = capturedCard.text
                let judgement = assessments.find(row => row.sourceId === capturedCard.sourceId)!
                for (let refresh = 0; refresh < 3; refresh++) {
                  // Rebind by stable identity after inference or returning from a
                  // resume. A different visible window is left for the next batch.
                  let snapshot = refresh === 0 ? current : undefined
                  card = await work.rebind(capturedCard, async () => {
                    const rows = snapshot ?? await driver.cards()
                    snapshot = undefined
                    return rows.filter(c => c.sourceTab === capturedCard.sourceTab)
                  }, signal)
                  if (!card) break
                  const preview = await operations.preview(card, signal)
                  if (preview.duplicate) { work.done(card); card = undefined; break }
                  if (preview.text === assessedText) { ready = true; break }
                  // Text changes require a new source-bound assessment, not a
                  // browser navigation model. Renew refs again after that call.
                  if (refresh === 2) break
                  assessedText = preview.text
                  judgement = (await evaluateSources(scopedAgent, activeListRequirements(), [{ ...card, text: assessedText }], signal, fallback.logger, 'preview', activeCandidateFilters(), onSlowModel, driver.cityFilterPolicy?.() ?? 'expected_only'))[0]!
                  log('preview_reassessed', { refresh: refresh + 1, reason: 'source_text_changed' })
                }
                if (!card && work.handled(capturedCard)) continue
                if (!card) break
                if (!ready) throw new SourcingHandoff('candidate_evidence_unstable')
                const page = context.broker.currentPage()
                const resolvedName = judgement!.candidateName || card.name
                const selected = await execute('sourcing_select_candidate', { tabId: page.tabId, snapshotId: page.snapshotId,
                  name: resolvedName, ref: card.ref, evidenceRefs: card.evidenceRefs, ...(card.profileRef ? { profileRef: card.profileRef } : {}), listAssessments: judgement!.listAssessments })
                if (!selected.duplicate) progressRevision++
                work.done(card)
                if (!selected.qualified) continue
                const quickReason = quickRejects.get(capturedCard.sourceId)
                if (quickReason) {
                  await execute('sourcing_skip_candidate', { reason: quickReason, listQuickReject: true })
                  log('quick_screen_rejected', { count: 1 })
                  continue
                }
                if (!prefetchedIds.has(capturedCard.sourceId)) {
                  try {
                    await context.pacer?.beforeOpenResume(signal, operations.progress)
                  } catch (error) {
                    if (error instanceof SourcingSafetyLimitError) {
                      log('safety_limit_reached', { kind: error.kind, limit: error.limit, stats: context.pacer?.stats() })
                      await execute('sourcing_skip_candidate', { reason: error.message.replace(/^SOURCING_SAFETY_LIMIT_REACHED:\s*/, '') })
                      await execute('sourcing_finish', { status: 'stopped', reason: error.message.replace(/^SOURCING_SAFETY_LIMIT_REACHED:\s*/, '') })
                      break
                    }
                    throw error
                  }
                }
                const locator = await openDetail({ ...card, name: resolvedName })
                if (locator) await finishSelected(resolvedName, card.sourceId, locator)
              }
            }
          } finally {
            await driver.releasePrefetched?.()
          }
        }
        if (!operations.complete()) throw new SourcingHandoff('step_budget')
        log('completed', { durationMs: Date.now() - started, modelMs, modelTurns: turns })
        return { completed: operations.complete(), hostState: operations.state() }
      } catch (error) {
        signal.throwIfAborted()
        // Unknown dispatch/storage outcomes NEVER fall through to AI replay.
        if (/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE/.test(String(error))) throw error
        if (!recoverable(error)) throw error
        const state = operations.state()
        failedState = stateKey()
        lastHandoff = error instanceof SourcingHandoff ? error.reason
          : /^SOURCING_HANDOFF:\s*([A-Za-z0-9_]+)/.exec(error instanceof Error ? error.message : String(error))?.[1]
            ?? browserFailureCode(error)
        log('navigation_required', { reason: lastHandoff,
          durationMs: Date.now() - started, modelMs, modelTurns: turns, searchReady: state.searchReady,
          candidatePending: !!state.pending, needsGreeting: state.needsGreeting })
        throw error
      }
    },
  }
  try {
    let recoverySeeds: BrowserAgentSeed[] = []
    let recoveryImages: { data: Uint8Array; mediaType: 'image/png'; name?: string }[] | undefined
    let routineRecovery = false
    if (driver) {
      let autoDismissAttempts = 0
      for (;;) {
        try {
          await collection.execute({}, signal)
          if (operations.complete()) return finish({ status: 'completed', message: '平台固定流程已完成', turns, modelMs,
            toolMs: Math.max(0, Date.now() - started - modelMs) })
          break
        } catch (error) {
          signal.throwIfAborted()
          if (!recoverable(error)) throw error
          const mayBeObstruction = isObstructionSignal(error, context.broker.currentPage())
          if (mayBeObstruction && autoDismissAttempts < 2) {
            autoDismissAttempts++
            const dismissed = await tryDismissObstruction({
              broker: context.broker,
              signal,
              hasOpenResume: !!driver.hasOpenResume?.(),
              reason: lastHandoff ?? browserFailureCode(error),
              checkOuterFrame: true,
              allowEscape: /ELEMENT_OCCLUDED|PAGE_DIALOG_BLOCKED/.test(String(error)),
              log,
            })
            if (dismissed.dismissed) {
              failedState = undefined
              continue
            }
          }
          const value = await collection.recover!(error, {}, signal) as any
          const startupHeaderRecovery = !operations.state().searchReady && STARTUP_HEADER_BLOCKED_PATTERN.test(String(error))
          routineRecovery = !!(value?.obstruction || awaitingFilterHandoff || startupHeaderRecovery)
          recoverySeeds = [{ name: collection.name, args: {}, value: { error: { code: browserFailureCode(error),
            message: error instanceof Error ? error.message : String(error) }, recovery: value } }]
          const currentPage = context.broker.currentPage()
          if (currentPage?.tabId && context.capturePageImage) {
            const captured = await context.capturePageImage({ tabId: currentPage.tabId, frameId: currentPage.frameId, url: currentPage.url }, signal).catch(() => undefined)
            if (captured) {
              recoveryImages = [captured]
              log('recovery_screenshot_attached', { bytes: captured.data.byteLength, frameId: currentPage.frameId ?? 0 })
            }
          }
          break
        }
      }
    }
    const tools = operations.recoveryTools(scopedAgent)
    if (driver) tools.unshift(collection)
    // Routine obstruction/filter recovery stays fast; unfamiliar page structures escalate to deep reasoning.
    const result = await agent({ ...fallback, tools, signal,
      reasoningMode: routineRecovery ? 'fast' : 'deep',
      escalateReasoning: !routineRecovery,
      ...(recoveryImages ? { inputImages: recoveryImages, optionalInputImages: true } : {}),
      system: fallback.system + '\n平台固定流程已在模型之前直接执行。你只处理当前异常或未识别页面；宿主会在你改变页面后自动尝试接回固定流程，不必逐个选择已知列表的人选、反复读取或调用sourcing_collect。保留当前人选与结果；不要重新启动任务。若已附带当前页面截图，可结合截图的视觉布局、按钮颜色与选中态，对照 DOM 快照中的真实 ref 定位目标控件（点击必须使用快照中的真实 ref）。若recovery.obstruction存在或遇到ELEMENT_OCCLUDED，优先立即关闭前景弹窗/遮罩层：检查当前帧和外层frameId=0的「×」「关闭」「我知道了」「暂不需要」「跳过」按钮，无文字关闭图标先inspect核实再点击，或尝试Escape键；关闭后读取新快照确认弹窗消失再返回returnFrameId。不要反复点击被遮挡目标，不要连续只调browser_snapshot，也不要在遮挡未消除时反复调用sourcing_collect。',
      goal: { ...fallback.goal, requirements: context.job.requirements, hostState: operations.state() },
      initialToolResults: recoverySeeds.length ? [...(fallback.initialToolResults ?? []).filter(seed => seed.name === 'browser_list_tabs'), ...recoverySeeds] : fallback.initialToolResults,
      beforeTurn: driver ? async toolSignal => {
        const seeds = await fallback.beforeTurn?.(toolSignal) ?? []
        if (obstructionFrame !== undefined) {
          if (context.broker.currentPage()?.frameId !== obstructionFrame) return seeds
          obstructionFrame = undefined
        }
        if (awaitingFilterHandoff) {
          const currentFilterPage = context.broker.currentPage()
          const drawerOpenNow = hasFilterDrawerOpen(currentFilterPage)
          if (drawerOpenNow) filterPanelSeenOpen = true
          if (operations.state().searchReady || (filterPanelSeenOpen && !drawerOpenNow)) {
            // Once the AI confirms/closes the filter drawer, immediately hand back to the fast driver
            // instead of burning 1–2 extra LLM turns waiting for sourcing_confirm_search.
            awaitingFilterHandoff = false
            filterPanelSeenOpen = false
            failedState = undefined
          } else {
            const sig = filterStateSignature()
            filterHandoffSteps++
            if (!filterVisitedStates.has(sig)) {
              filterVisitedStates.add(sig)
              filterProgressVersion++
              filterStalledTurns = 0
            } else {
              filterStalledTurns++
            }
            if (filterStalledTurns < 5 && filterHandoffSteps < 20) return seeds
            awaitingFilterHandoff = false
            filterPanelSeenOpen = false
            failedState = undefined
            log('filter_handoff_degraded', { steps: filterHandoffSteps, uniqueStates: filterVisitedStates.size, stalledTurns: filterStalledTurns })
            await operations.progress?.('页面筛选未能自动应用，已自动改用逐人原文初筛继续寻聘')
          }
        }
        if (operations.complete() || failedState === stateKey()) return seeds
        try {
          const value = await collection.execute({}, toolSignal)
          return [...seeds, { name: collection.name, args: {}, value }]
        } catch (error) {
          toolSignal.throwIfAborted()
          if (!recoverable(error)) throw error
          // Stacked post-refresh popups: if AI closed popup #1 and popup #2 is a safe dismissible overlay,
          // clear it deterministically before spending another model turn.
          if (isObstructionSignal(error, context.broker.currentPage())) {
            const dismissed = await tryDismissObstruction({
              broker: context.broker,
              signal: toolSignal,
              hasOpenResume: !!driver.hasOpenResume?.(),
              reason: lastHandoff ?? browserFailureCode(error),
              checkOuterFrame: true,
              allowEscape: false,
              maxRounds: 1,
              log,
            })
            if (dismissed.dismissed) {
              failedState = undefined
              try {
                const retryValue = await collection.execute({}, toolSignal)
                return [...seeds, { name: collection.name, args: {}, value: retryValue }]
              } catch (retryError) {
                toolSignal.throwIfAborted()
                if (!recoverable(retryError)) throw retryError
                const retryRecovery = await collection.recover!(retryError, {}, toolSignal)
                return [...seeds, { name: collection.name, args: {}, value: { error: { code: browserFailureCode(retryError),
                  message: retryError instanceof Error ? retryError.message : String(retryError) }, recovery: retryRecovery } }]
              }
            }
          }
          const value = await collection.recover!(error, {}, toolSignal)
          return [...seeds, { name: collection.name, args: {}, value: { error: { code: browserFailureCode(error),
            message: error instanceof Error ? error.message : String(error) }, recovery: value } }]
        }
      } : fallback.beforeTurn,
      isComplete: operations.complete,
      maxTurns: fallback.maxTurns,
      ...(driver ? { progressKey: () => {
        // Credit initial verification once. Repeated page changes cannot extend recovery indefinitely.
        confirmedSearch ||= !!operations.state().searchReady
        return `${confirmedSearch}:${progressRevision}:${context.job.scanned ?? 0}:${context.job.candidates?.length ?? 0}:${filterProgressVersion}`
      }, maxTurnsWithoutProgress: 8 } : {}),
      maxDurationMs: Math.max(1, budget - (Date.now() - started)) })
    if (/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE/.test(result.message)) throw new Error(result.message)
    return finish({ ...result, ...(result.status === 'budget' && lastHandoff ? { message: `${result.message}；最近固定流程问题：${lastHandoff}` } : {}),
      turns: turns + result.turns, modelMs: modelMs + result.modelMs, toolMs: Math.max(0, Date.now() - started - result.modelMs - modelMs) })
  } finally { clearTimeout(timer) }
}
