import { isPageBridgeUnavailable } from '../../sourcing/page-recovery.js'
import { tryDismissObstruction } from '../../sourcing/obstruction.js'
import { browserFailureCode } from '../../browser-errors.js'
import type { BossFeed } from '../../../shared/sourcing.js'
import { platformIdentityKey } from '../../candidate-identity.js'
import { feedControls, feedDebugCandidates, feedPriority, selectedFeed } from './feeds.js'
import { setTimeout as delay } from 'node:timers/promises'
import { SourcingBrowser, SourcingHandoff, requireSingle } from '../../sourcing/browser.js'
import type { SourcingCard, SourcingDriver, SourcingDriverContext, ResumeLocator, SearchConfirmation } from '../../sourcing/types.js'
import { findPositionEvidence } from '../../position-evidence.js'
import { positionBusinessIds, positionChoices, positionControl, positionNameMatches } from '../../position-controls.js'
import { bossDocumentSelector, bossDocumentTitle, bossDocumentUrl, bossPositionMenu, bossPositionChoices, isBossRecommendationDocument, verifyBossDocumentPosition } from './search-evidence.js'
import { matchesExperienceOption, sourcingEducationLevels, sourcingExperienceRange } from '../../sourcing-search.js'
import { readCandidate } from '../../candidate-entry.js'
import { assertCandidateQuote } from '../../candidate-evidence.js'
import { frameUrl, normalized, statesOf } from '../../page-actions.js'
import { hash } from '../../store.js'
import { bossDefinition } from './definition.js'
import { isSourcingDocument, isSourcingEntry } from '../../sourcing/source.js'
import type { GreetingJob } from '../../../shared/workbench.js'
import { BossResumeDriver } from './resume-driver.js'
import { bossCandidateIdentity, bossProfileId, bossCandidateTextIdentity, extractBossNetworkCandidates, matchBossNetworkIdentity, type BossNetworkCandidate } from './candidate-identity.js'

const readable = (item: any) => item.ref && !statesOf(item).some(state => ['hidden', 'invisible', 'blocked_by_dialog'].includes(state))
const visible = (item: any, page: any) => readable(item) && (!item.bounds || !page.viewport
  || item.bounds.width > 0 && item.bounds.height > 0 && item.bounds.y < page.viewport.height && item.bounds.y + item.bounds.height > 0)
// Fast-path bottom/empty hints only; unrecognized copy falls back to AI via boss_list_no_progress / boss_card_structure_changed.
const endLabel = /^(?:没有更多|无更多|暂无.*(?:数据|记录|推荐|人才|牛人|简历|结果)|没有.*(?:数据|记录|推荐|人才|牛人|简历|结果)|没有符合|已经?到底|到底了|已到.*(?:末尾|底部|最后)|已.*最后一页)/
const labels = new Set([...bossDefinition.greetingLabels, '继续沟通', '已沟通'])
const positionTriggers = /^(?:切换职位|选择职位|全部职位|更多职位|招聘职位|职位)$/
const BOSS_EDUCATION_OPTIONS = new Set(['初中及以下', '中专/中技', '高中', '大专', '本科', '硕士', '博士'])
const BOSS_EXPERIENCE_OPTIONS = new Set(['在校/应届', '1年以内', '1-3年', '3-5年', '5-10年', '10年以上'])
const BOSS_FEED_ORDER: BossFeed[] = ['推荐', '精选', '最新']
const shortCity = (city: string) => normalized(city.split(/[\/／]/).pop()!.replace(/^.*(?:省|自治区|自治州)/, '').replace(/市$/, ''))
const clickable = (item: any, page: any) => visible(item, page) && !statesOf(item).includes('occluded')

/** BOSS recommendation's fixed route: job tab/selector -> card name -> resume
 * dialog -> its own close -> next card. No model locates normal steps,
 * no site API or injected write, and no coordinates/old refs are persisted. */
export class BossSourcingDriver implements SourcingDriver {
  private readonly browser: SourcingBrowser
  private readonly positionJob: GreetingJob
  private readonly resumes: BossResumeDriver
  private readonly entryAliases = bossDefinition.sourcingEntryAliases ?? []
  private view?: { page: any; cards: SourcingCard[] }
  private opened?: SourcingCard
  private previous?: string
  private stalled = 0
  private readonly positionAttempts = new Set<string>()
  private readonly uiAppliedFilters = new Set<'city' | 'education' | 'experience'>()
  private lastResponseCount = 0
  private readonly networkCandidates = new Map<string, BossNetworkCandidate>()
  private filtersPrepared = false
  private filterHandoffAttempted = false
  constructor(private readonly context: SourcingDriverContext) {
    this.browser = new SourcingBrowser(context.broker, context.signal)
    this.resumes = new BossResumeDriver(context)
    this.positionJob = { ...context.job, kind: 'greeting', platform: 'boss', platformJobs: context.job.platformJobs?.boss } as unknown as GreetingJob
  }
  private page() {
    const page = this.browser.page()
    if (!isSourcingDocument(page.url, bossDefinition.sourcingEntry, this.entryAliases) || page.isLoginPage) throw new SourcingHandoff('boss_source_page_changed')
    return page
  }
  async recognizes() {
    const page = this.context.broker.currentPage()
    return (isSourcingDocument(page?.url, bossDefinition.sourcingEntry, this.entryAliases) || this.resumes.ownsPage(page)) && !page?.isLoginPage
  }
  private targets() {
    return this.context.job.platformJobs?.boss?.length ? this.context.job.platformJobs.boss : [{ id: '', name: this.context.job.jobName || '' }]
  }
  private listReady(page: any) {
    if (!page?.snapshotId || !Array.isArray(page.items)) return false
    if (findPositionEvidence(page, this.positionJob)[0]) return true
    const items = page.items.filter((item: any) => visible(item, page))
    if (items.some((item: any) => ['tab', 'option', 'menuitem'].includes(item.role)
      && this.targets().some(target => positionNameMatches(page, item, target.name || '')))) return true
    if (items.some((item: any) => labels.has(normalized(item.name))
      && readCandidate(item.context?.text, 'button').candidate)) return true
    return items.some((item: any) => endLabel.test(normalized(item.name)))
  }
  /** 推荐文档依赖外层页面。只读取原页面内的帧，不能把它单独导航到顶层。 */
  private async prepareRecommendationList() {
    let page = this.page()
    if (this.onEntryDocument(page)) {
      this.requireFrameInteraction(page)
      return this.awaitRecommendationList()
    }
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) {
        await delay(450, undefined, { signal: this.context.signal })
        page = await this.browser.snapshot('dom', true)
      }
      if (this.listReady(page)) return
      if (await this.enterRecommendationFrame(page)) return this.awaitRecommendationList()
    }
    throw new SourcingHandoff('boss_recommendation_not_ready')
  }
  private onEntryDocument(page: any) {
    return isBossRecommendationDocument(page)
  }
  private async awaitRecommendationList() {
    if (this.listReady(this.browser.page())) return
    for (let settle = 0; settle < 14; settle++) {
      await delay(450, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
      if (this.listReady(this.browser.page())) return
      if (settle === 3 || settle === 9) {
        const dismissed = await tryDismissObstruction({
          broker: this.context.broker,
          signal: this.context.signal,
          reason: 'boss_recommendation_not_ready',
          checkOuterFrame: true,
          allowEscape: false,
          log: this.context.log,
        })
        if (dismissed.dismissed && this.listReady(this.browser.page())) return
      }
    }
    throw new SourcingHandoff('boss_recommendation_not_ready')
  }
  private requireFrameInteraction(page: any) {
    if (!page.frameId || page.frameInteraction !== 'same-origin') {
      throw new Error('BOSS_FRAME_INTERACTION_UNSUPPORTED: 请更新薪招扩展后重试，当前扩展不支持在原页面内操作推荐列表')
    }
  }
  private async enterRecommendationFrame(page: any) {
    const tool = this.browser.broker.tools.find(tool => tool.name === 'browser_list_frames')
    if (!tool) throw new SourcingHandoff('boss_frame_capability_missing')
    const value: any = await tool.execute({ tabId: page.tabId }, this.context.signal)
    const frames = ((Array.isArray(value) ? value : value?.frames ?? []) as any[])
      .filter(frame => Number.isInteger(frame.frameId) && frame.frameId > 0
        && this.entryAliases.some(alias => isSourcingEntry(frameUrl(frame), alias)))
    if (!frames.length) return false
    const id = this.targets().find(target => target.id)?.id
    const matching = id ? frames.filter(frame => positionBusinessIds({ url: frameUrl(frame) }).includes(id)) : []
    const frame = requireSingle(matching.length ? matching : frames, 'boss_recommendation_frame_ambiguous')
    await this.browser.execute('browser_snapshot', { tabId: page.tabId, frameId: frame.frameId, format: 'dom', viewportOnly: true })
    this.requireFrameInteraction(this.browser.page())
    return true
  }
  private position() { return findPositionEvidence(this.page(), this.positionJob)[0] }
  /** 独立推荐文档没有职位控件：URL jobid 与顶部职位标题共同构成证明。 */
  private documentProof(): SearchConfirmation | undefined {
    const page = this.page()
    const title = bossDocumentTitle(page, this.targets().map(target => target.name).filter(Boolean))
    if (!title) return undefined
    const outcome = verifyBossDocumentPosition(page, this.positionJob, { ref: title.ref })
    if (!outcome?.ok) return undefined
    const position = outcome.verification
    return { tabId: page.tabId, snapshotId: page.snapshotId, mode: 'position', ref: position.ref, quote: position.quote,
      ...(position.platformJobId ? { platformJobId: position.platformJobId } : {}), filters: [] }
  }
  private proof(): SearchConfirmation {
    const document = this.documentProof()
    if (document) return document
    const position = this.position()
    if (!position) throw new SourcingHandoff('boss_position_unverified')
    const page = this.page()
    // Unsupported UI narrowing stays in the isolated candidate assessment.
    return { tabId: page.tabId, snapshotId: page.snapshotId, mode: 'position', ref: position.ref, quote: position.quote, filters: [] }
  }
  appliedUiFilters(): readonly ('city' | 'education' | 'experience')[] {
    return [...this.uiAppliedFilters]
  }
  private filterPanelControls(page: any) {
    const items = (page.items ?? []).filter((item: any) => clickable(item, page))
    const confirm = items.find((item: any) => /^(?:确定|完成|应用|查看)(?:\s*[·•(（]?\d+[)）]?)?$/.test(normalized(item.name)) && (!item.bounds || item.bounds.y > 100))
    const clear = items.find((item: any) => /^(?:清除|清空|重置)$/.test(normalized(item.name)) && (!item.bounds || item.bounds.y > 100))
    return confirm && clear ? { confirm, clear, items } : undefined
  }
  private filterPanelHasOptions(panel: { items: any[] } | undefined, fields: readonly ('education' | 'experience')[]) {
    if (!panel) return false
    return fields.some(field => {
      const allowedNames = field === 'education' ? BOSS_EDUCATION_OPTIONS : BOSS_EXPERIENCE_OPTIONS
      return panel.items.some((item: any) => allowedNames.has(normalized(item.name)))
    })
  }
  private async applyRecommendationFilters() {
    const expected = this.context.job.searchFilters ?? {}
    const page = this.page()
    if (expected.city) {
      const targetCity = shortCity(expected.city)
      const headerCity = (page.items ?? []).find((item: any) => clickable(item, page)
        && (!item.bounds || item.bounds.y <= 120)
        && [targetCity, `${targetCity}市`].includes(normalized(item.name)))
      if (headerCity) this.uiAppliedFilters.add('city')
    }
    const fields = (['education', 'experience'] as const).filter(field => !!expected[field])
    if (this.filtersPrepared || !fields.length) return
    if (this.filterHandoffAttempted) {
      if (this.filterPanelControls(this.page())) {
        try {
          await this.browser.execute('browser_press_key', { tabId: this.page().tabId, key: 'Escape' })
          await delay(250, undefined, { signal: this.context.signal })
          await this.browser.snapshot('dom', true)
        } catch { /* Best-effort dismissal when degrading from filter handoff. */ }
      }
      this.filtersPrepared = true
      return
    }
    const handoffFilters = (stage: string, extra: Record<string, unknown> = {}): never => {
      const current = this.browser.page()
      const currentPanel = this.filterPanelControls(current)
      this.context.log?.('boss_filter_handoff', {
        stage,
        expectedFields: fields,
        panelFound: !!currentPanel,
        educationOptionCount: currentPanel ? currentPanel.items.filter((item: any) => BOSS_EDUCATION_OPTIONS.has(normalized(item.name))).length : 0,
        experienceOptionCount: currentPanel ? currentPanel.items.filter((item: any) => BOSS_EXPERIENCE_OPTIONS.has(normalized(item.name))).length : 0,
        ...extra,
      })
      this.filterHandoffAttempted = true
      throw new SourcingHandoff('boss_filters_not_applied')
    }
    let panel = this.filterPanelControls(page)
    if (!panel) {
      const trigger = (page.items ?? []).find((item: any) => clickable(item, page)
        && (!item.bounds || item.bounds.y <= 120)
        && /^筛选(?:\s*[·•\d]+)?$/.test(normalized(item.name)))
      if (!trigger) {
        const hasFilterEntry = (page.items ?? []).some((item: any) => clickable(item, page)
          && (!item.bounds || item.bounds.y <= 160)
          && normalized(item.name).length <= 16
          && !/\d+\s*年|\d{2}\s*岁/.test(normalized(item.name))
          && (/(?:筛选|过滤条件)/.test(normalized(item.name))
            || ['button', 'combobox', 'menuitem'].includes(item.role) && /^(?:工作)?经验$|^学历(?:要求)?$/.test(normalized(item.name))))
        if (hasFilterEntry) handoffFilters('trigger_missing')
        return
      }
      await this.context.pacer?.beforeFilterClick(this.context.signal)
      await this.browser.click(trigger.ref)
      panel = this.filterPanelControls(this.page())
      // Wait for BOTH panel footer (confirm/clear) AND filter options to finish rendering
      // (cold BOSS pages render the drawer shell before /recommend/filters populates options).
      for (let wait = 0; wait < 6 && !this.filterPanelHasOptions(panel, fields); wait++) {
        await delay(300, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', wait < 4)
        panel = this.filterPanelControls(this.page())
      }
      if (!panel) handoffFilters('panel_not_opened')
      if (!this.filterPanelHasOptions(panel, fields)) handoffFilters('panel_options_empty')
    }
    const appliedInPanel = new Set<'education' | 'experience'>()
    let exactExperience = false
    for (const field of fields) {
      const allowedNames = field === 'education' ? BOSS_EDUCATION_OPTIONS : BOSS_EXPERIENCE_OPTIONS
      const levels = field === 'education' ? sourcingEducationLevels(expected.education!) : []
      const range = field === 'experience' ? sourcingExperienceRange(expected.experience!) : undefined
      for (let step = 0; step < 8; step++) {
        const currentPanel = this.filterPanelControls(this.page())
        if (!currentPanel) break
        const options = currentPanel.items.filter((item: any) => allowedNames.has(normalized(item.name)))
        if (!options.length) break
        const wanted = options.filter((option: any) => {
          const name = normalized(option.name)
          if (field === 'education') return levels.includes(name)
          return matchesExperienceOption(range, name)
        })
        if (!wanted.length) break
        const extra = options.find((item: any) => statesOf(item).includes('selected') && !wanted.some((w: any) => w.ref === item.ref))
        const missing = wanted.find((item: any) => !statesOf(item).includes('selected'))
        if (!extra && !missing) {
          appliedInPanel.add(field)
          // A wider platform bucket still requires checking each candidate's actual years.
          if (range) {
            const buckets: [number, number][] = wanted.map((option: any) => sourcingExperienceRange(option.name)!)
            exactExperience = buckets.every(([min, max]) => min >= range[0] && max <= range[1])
          }
          break
        }
        await this.context.pacer?.beforeFilterClick(this.context.signal)
        await this.browser.click((extra ?? missing).ref)
      }
    }
    if (fields.some(field => !appliedInPanel.has(field))) handoffFilters('fields_incomplete', { appliedFields: [...appliedInPanel] })
    const recentPanel = this.filterPanelControls(this.page())
    const recentViewed = recentPanel?.items.find((item: any) => /^(?:过滤近14天查看|过滤近14天已看)$/.test(normalized(item.name)) && !statesOf(item).includes('selected'))
    if (recentViewed) {
      await this.context.pacer?.beforeFilterClick(this.context.signal)
      await this.browser.click(recentViewed.ref)
    }
    const finalPanel = this.filterPanelControls(this.page())
    if (finalPanel) {
      await this.context.pacer?.beforeFilterClick(this.context.signal)
      await this.browser.click(finalPanel.confirm.ref)
      for (let wait = 0; wait < 6; wait++) {
        if (!this.filterPanelControls(this.page())) break
        await delay(350, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', true)
      }
    }
    if (!this.filterPanelControls(this.page())) {
      for (const field of appliedInPanel) {
        if (field !== 'experience' || exactExperience) this.uiAppliedFilters.add(field)
      }
      this.filtersPrepared = true
      this.view = undefined
      await this.awaitRecommendationList()
      return
    }
    handoffFilters('panel_not_closed', { appliedFields: [...appliedInPanel] })
  }
  async prepareSearch() {
    const tabId = this.page().tabId
    try {
      return await this.prepareCurrentSearch()
    } catch (error) {
      this.context.signal.throwIfAborted()
      if (!isPageBridgeUnavailable(error)) throw error
    }
    // A replaced frame can disappear for several snapshots. Rediscover it from
    // the original tab every time, without replaying the interrupted click.
    this.view = undefined
    this.filtersPrepared = false
    this.uiAppliedFilters.clear()
    for (let attempt = 0; attempt < 8; attempt++) {
      await delay(450, undefined, { signal: this.context.signal })
      try {
        await this.browser.execute('browser_snapshot', { tabId, frameId: 0, format: 'dom', viewportOnly: true })
        const top = this.page()
        if (top.tabId !== tabId || !await this.enterRecommendationFrame(top)) continue
        if (!this.listReady(this.page())) continue
        return await this.prepareCurrentSearch()
      } catch (error) {
        this.context.signal.throwIfAborted()
        if (!isPageBridgeUnavailable(error)) throw error
      }
    }
    throw new Error('PAGE_BRIDGE_UNAVAILABLE: BOSS 推荐列表连接未恢复')
  }
  private async prepareCurrentSearch() {
    if (this.page().dialogs?.length) {
      await tryDismissObstruction({
        broker: this.context.broker,
        signal: this.context.signal,
        reason: 'boss_unexpected_startup_dialog',
        checkOuterFrame: false,
        allowEscape: false,
        log: this.context.log,
      })
      if (this.page().dialogs?.length) throw new SourcingHandoff('boss_unexpected_startup_dialog')
    }
    // Monitoring is forward-only. Start before position/filter actions load a new list.
    await this.syncNetworkCandidates(this.page().tabId)
    await this.prepareRecommendationList()
    if (await this.resumes.dismissExisting()) {
      this.view = undefined
      await this.browser.snapshot('dom', true)
    }
    if (this.page().dialogs?.length) {
      await tryDismissObstruction({
        broker: this.context.broker,
        signal: this.context.signal,
        reason: 'boss_unexpected_startup_dialog',
        checkOuterFrame: true,
        allowEscape: false,
        log: this.context.log,
      })
      if (this.page().dialogs?.length) throw new SourcingHandoff('boss_unexpected_startup_dialog')
    }
    const targets = this.targets()
    for (let step = 0; step < 3; step++) {
      if (this.documentProof() || this.position()) {
        await this.applyRecommendationFilters()
        return this.proof()
      }
      const page = this.page()
      const menu = bossPositionMenu(page)
      const positionCity = this.context.job.position?.city || this.context.job.position?.basicRequirements?.city || this.context.job.searchFilters?.city
      const positionSalary = this.context.job.position?.basicRequirements?.salary
      const menuChoices = bossPositionChoices(page, targets.map(target => target.name || ''), { city: positionCity, salary: positionSalary })
      const choices = page.items.filter((item: any) => visible(item, page) && !statesOf(item).some(state => ['selected', 'checked', 'current'].includes(state)) && ['tab', 'option', 'menuitem'].includes(item.role)
        && targets.some(target => normalized(item.name) === normalized(target.name)))
      const signature = hash({ url: bossDocumentUrl(page), title: bossDocumentSelector(page)?.name,
        options: (menu?.options ?? choices).map((item: any) => normalized(item.name)) })
      if (this.positionAttempts.has(signature)) throw new SourcingHandoff('boss_job_selection_stalled')
      this.positionAttempts.add(signature)
      const clickTarget = async (ref: string) => {
        try {
          await this.browser.click(ref)
        } catch (error) {
          this.context.signal.throwIfAborted()
          if (browserFailureCode(error) !== 'ELEMENT_OCCLUDED') throw error
          const dismissed = await tryDismissObstruction({
            broker: this.context.broker,
            signal: this.context.signal,
            reason: 'ELEMENT_OCCLUDED',
            checkOuterFrame: true,
            allowEscape: true,
            log: this.context.log,
          })
          if (!dismissed.dismissed) throw error
          this.positionAttempts.delete(signature)
          return false
        }
        return true
      }
      let clicked: boolean
      if (menu) clicked = await clickTarget(requireSingle<any>(menuChoices, menuChoices.length ? 'boss_job_choices_ambiguous' : 'boss_job_choice_missing').ref)
      else if (choices.length) clicked = await clickTarget(requireSingle<any>(positionChoices(page, choices, targets), 'boss_job_choices_ambiguous').ref)
      else {
        // 顶部「职位名 _ 城市 薪资」自身就是招聘职位下拉触发器（没有独立的
        // 「不限职位」控件）。URL jobid 没能切到目标职位时，点它打开职位列表。
        const title = bossDocumentSelector(page)
        const triggers = page.items.filter((item: any) => visible(item, page) && positionControl(page, item) && !statesOf(item).includes('expanded')
          && (item.ref === title?.ref || item.role === 'combobox' && !['input', 'textarea'].includes(item.tagName) || ['button', 'combobox'].includes(item.role) && positionTriggers.test(normalized(item.name))))
        clicked = await clickTarget(requireSingle<any>(triggers, 'boss_job_selector_missing').ref)
      }
      if (!clicked) continue
      if ((menu || choices.length) && page.frameId) {
        await delay(450, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', true)
        await this.awaitRecommendationList()
      }
    }
    await this.applyRecommendationFilters()
    return this.proof()
  }
  /** 快照会把长卡片根节点的文本截断，按钮原文则完整；卡片根的原文仍是按钮原文
   * （去掉末尾动作文案）的前缀。取最短的前缀匹配，避免把整列表容器当成单人卡片。 */
  private cardRoot(page: any, item: any, body: string, nameLength: number) {
    const matches: any[] = []
    const seen = new Set<string>()
    for (let ref = item.parentRef; ref && !seen.has(ref);) {
      seen.add(ref)
      const node = page.items.find((row: any) => row.ref === ref)
      if (!node) break
      if (['article', 'listitem', 'row', 'li', 'div'].includes(node.role) && readable(node)) {
        const text = normalized(node.name)
        if (text.length >= nameLength + 6 && body.startsWith(text)) matches.push(node)
      }
      ref = node.parentRef
    }
    return matches.sort((left, right) => normalized(left.name).length - normalized(right.name).length)[0]
  }
  private contains(page: any, child: any, parent: any) {
    const seen = new Set<string>()
    for (let node = child; node && !seen.has(node.ref); node = page.items.find((item: any) => item.ref === node.parentRef)) {
      if (node.ref === parent.ref) return true
      seen.add(node.ref)
    }
    return false
  }
  private resolveCards(page: any): SourcingCard[] {
    if (page.dialogs?.length) throw new SourcingHandoff('boss_list_has_dialog')
    const sourceTab = selectedFeed(page) ?? this.feed
    if (this.feed && sourceTab !== this.feed) throw new SourcingHandoff('boss_feed_changed')
    const cards: SourcingCard[] = []
    for (const button of page.items.filter((item: any) => visible(item, page) && labels.has(normalized(item.name)))) {
      const candidate = readCandidate(button.context?.text, 'button').candidate
      if (!candidate) continue
      const text = normalized(button.context.text)
      // 招呼按钮可能在卡片容器之外，按钮文本则包含整张卡片原文；
      // 从姓名节点向上找卡片根，再按祖先关系关联同一卡片内的资料链接。
      let body = text
      for (const label of labels) if (body.endsWith(` ${label}`)) { body = body.slice(0, -label.length - 1).trim(); break }
      const named = page.items.filter((item: any) => visible(item, page) && normalized(item.name) === candidate.name)
        .map((item: any) => ({ item, root: this.cardRoot(page, item, body, candidate.name.length) }))
        .filter((entry: any) => entry.root)
      const anchors = named.filter((entry: any) => !named.some((other: any) => other !== entry && this.contains(page, entry.item, other.item)))
      if (anchors.length !== 1) continue
      const root = anchors[0].root
      const related = (item: any) => normalized(item.context?.text) === text || this.contains(page, item, root)
      const links = page.items.filter((item: any) => readable(item) && item.href && related(item) && (() => {
        try { const url = new URL(item.href); return url.origin === 'https://www.zhipin.com' && /\/(?:geek|resume|candidate|profile)(?:\/|\?|$)/.test(url.pathname) } catch { return false }
      })())
      const profile = links.length === 1 ? links[0] : undefined
      const profileId = profile && bossProfileId(profile.href)
      const platformIdentity = profileId ? { kind: 'geek' as const, id: profileId, source: 'card_attr' as const }
        : matchBossNetworkIdentity(this.networkCandidates.values(), candidate.name, text)
      // A network ID can first appear after opening the detail. Do not change
      // the locator mid-greeting. Session dedup also checks verified IDs.
      const sourceId = profileId && platformIdentity ? platformIdentityKey('boss', platformIdentity)
        : hash({ platform: 'boss', identity: profile?.href ?? bossCandidateTextIdentity(text).canonical })
      if (cards.some(card => card.sourceId === sourceId)) continue
      const anchor = anchors[0].item
      assertCandidateQuote(page, { ref: button.ref, name: candidate.name, evidenceRefs: [anchor.ref] })
      cards.push({ sourceTab, sourceId, name: candidate.name, text, ref: button.ref, openRef: anchor.ref,
        evidenceRefs: [anchor.ref], ...(profile ? { profileRef: profile.ref } : {}), ...(platformIdentity ? { platformIdentity } : {}) })
    }
    return cards
  }
  private feed?: BossFeed
  private feedsInitialized = false
  private remainingFeeds: BossFeed[] = []
  private lowRelevanceSkips = 0

  private async activeFeed(page: any) {
    const selected = selectedFeed(page)
    if (selected) return selected
    const controls = [...feedControls(page)]
    if (!controls.length) return
    const broker = this.context.broker
    await broker.inspectRefs(page, controls.map(([, item]) => item.ref), this.context.signal, true, true)
    const isActiveNode = (node: any) => {
      const attrs = node?.attributes
      return attrs?.['aria-selected'] === 'true' || /(?:^|[ _-])(?:active|selected|current|curr|cur)(?:$|[ _-])/.test(attrs?.class ?? '')
    }
    const direct = controls.filter(([, item]) => isActiveNode(broker.getInspection(page, item.ref)?.element))
    if (direct.length === 1) return direct[0]![0]
    const ancestorRefs = controls.map(([, item]) => new Set(
      (broker.getInspection(page, item.ref)?.ancestors ?? []).slice(0, 2).map((n: any) => n?.ref).filter(Boolean)
    ))
    const byAncestor = controls.filter(([, item], index) =>
      (broker.getInspection(page, item.ref)?.ancestors ?? []).slice(0, 2).some((node: any) =>
        isActiveNode(node) && (!node?.ref || !ancestorRefs.some((set, other) => other !== index && set.has(node.ref)))
      )
    )
    return byAncestor.length === 1 ? byAncestor[0]![0] : undefined
  }

  private feedSignature(page: any) {
    return hash(page.items.filter((item: any) => visible(item, page) && (labels.has(normalized(item.name)) || endLabel.test(normalized(item.name))))
      .map((item: any) => item.context?.text ?? item.name))
  }

  private async switchFeed(target: BossFeed) {
    const page = this.page()
    const control = feedControls(page).get(target)
    if (!control || page.dialogs?.length) throw new SourcingHandoff('boss_feed_missing')
    const before = this.feedSignature(page)
    await this.context.pacer?.beforeFilterClick(this.context.signal)
    await this.browser.click(control.ref)
    this.view = undefined
    this.uiAppliedFilters.clear()
    this.filtersPrepared = false
    this.previous = undefined
    this.stalled = 0
    this.lowRelevanceSkips = 0
    this.feed = undefined
    for (let attempt = 0; attempt < 12; attempt++) {
      await delay(250, undefined, { signal: this.context.signal })
      const current = await this.browser.snapshot('dom', true)
      if (current.dialogs?.length) throw new SourcingHandoff('boss_feed_dialog')
      const selected = selectedFeed(current) ?? (attempt >= 3 ? await this.activeFeed(current) : undefined)
      if (selected && selected !== target) continue
      const changed = this.feedSignature(current) !== before
      if (!changed && (!selected && attempt < 6 || selected && attempt < 3)) continue
      if (!current.items.some((item: any) => visible(item, current) &&
        (labels.has(normalized(item.name)) && item.context?.text || endLabel.test(normalized(item.name))))) continue
      this.proof()
      this.feed = target
      await this.applyRecommendationFilters()
      this.proof()
      return
    }
    throw new SourcingHandoff('boss_feed_unconfirmed')
  }

  // Stay on the current feed without pre-switching tabs; advance() moves to the
  // next available feed in order only after the current list reaches the bottom.
  async prepareBatch() {
    if (this.feedsInitialized) {
      const page = this.page()
      const current = selectedFeed(page) ?? (this.stalled >= 2 ? await this.activeFeed(page) : undefined)
      if (current && current !== this.feed && this.remainingFeeds.includes(current)) {
        this.remainingFeeds = this.remainingFeeds.filter(tab => tab !== this.feed)
        this.feed = current
        this.view = undefined
        this.previous = undefined
        this.stalled = 0
        this.lowRelevanceSkips = 0
        return this.proof()
      }
      return undefined
    }
    this.feedsInitialized = true
    const page = this.page()
    const controls = feedControls(page)
    this.feed = await this.activeFeed(page)
    const inspectedClasses = [...controls].map(([feed, item]) => ({
      feed, ref: item.ref,
      cls: this.context.broker.getInspection(page, item.ref)?.element?.attributes?.class ?? null,
    }))
    this.context.log?.('boss_feeds_detected', {
      feeds: [...controls.keys()],
      activeFeed: this.feed ?? null,
      inspectedClasses,
      ...(controls.size < 2 ? { headerCandidates: feedDebugCandidates(page) } : {}),
    })
    if (controls.size >= 2) {
      this.remainingFeeds = BOSS_FEED_ORDER
        .filter(tab => controls.has(tab))
        .sort((a, b) => Number(b === this.feed) - Number(a === this.feed))
    }
    return undefined
  }
  shouldDeferCards(unseen: SourcingCard[]) {
    if (!unseen.length || this.lowRelevanceSkips >= 2) return false
    const req = this.context.job.requirements
    if (!req?.criteria?.length) return false
    const page = this.page()
    if (page.items.some((item: any) => visible(item, page) && endLabel.test(normalized(item.name)))) return false
    const hasRelevant = unseen.some(card => feedPriority(card.text, req) > 0)
    if (hasRelevant) {
      this.lowRelevanceSkips = 0
      return false
    }
    // Keep sparse cards eligible; only scroll past full cards with zero keyword relevance.
    if (!unseen.every(card => card.text.length >= 60)) return false
    this.lowRelevanceSkips++
    this.context.log?.('boss_low_relevance_deferred', { feed: this.feed ?? null, count: unseen.length, consecutiveSkips: this.lowRelevanceSkips })
    return true
  }
  isLowRelevanceCard(card: SourcingCard) {
    const req = this.context.job.requirements
    return card.text.length >= 80 && !!req?.criteria?.some(c => c.tier !== 'verify') && feedPriority(card.text, req) <= 0
  }
  private async syncNetworkCandidates(tabId: number) {
    if (!this.context.readNetworkJson) return
    const responses = await this.context.readNetworkJson(tabId, /zhipin\.com\/wapi\/.*(?:geek|recommend|resume)/i).catch(() => [])
    this.context.signal.throwIfAborted()
    this.lastResponseCount = responses.length
    for (const resp of responses) {
      for (const entry of extractBossNetworkCandidates(resp.data)) {
        const key = entry.geekId ?? entry.encryptGeekId
        if (!key) continue
        const existing = this.networkCandidates.get(key)
        this.networkCandidates.set(key, existing
          ? { ...existing, geekId: existing.geekId ?? entry.geekId, encryptGeekId: existing.encryptGeekId ?? entry.encryptGeekId, signals: [...new Set([...existing.signals, ...entry.signals])] }
          : entry)
      }
    }
  }
  async cards(options: { refresh?: boolean } = {}) {
    const current = this.page()
    if (options.refresh === false && this.view && this.view.page === current) return this.view.cards
    if (options.refresh !== false || current.format !== 'dom') await this.browser.snapshot('dom', true)
    await this.syncNetworkCandidates(this.page().tabId)
    let cards = this.resolveCards(this.page())
    if (!cards.length && !this.page().items.some((item: any) => visible(item, this.page()) && endLabel.test(normalized(item.name)))) {
      await this.browser.snapshot('dom', true)
      await this.syncNetworkCandidates(this.page().tabId)
      cards = this.resolveCards(this.page())
      if (!cards.length && !this.page().items.some((item: any) => visible(item, this.page()) && endLabel.test(normalized(item.name)))) throw new SourcingHandoff('boss_card_structure_changed')
    }
    const ranks = new Map(cards.map(card => [card.sourceId, feedPriority(card.text, this.context.job.requirements)]))
    cards.sort((a, b) => ranks.get(b.sourceId)! - ranks.get(a.sourceId)!)
    this.view = { page: this.page(), cards }
    return cards
  }
  async open(card: SourcingCard) {
    this.opened = card
    return this.resumes.open(card)
  }
  async resume(name: string): Promise<ResumeLocator> {
    const locator = await this.resumes.resume(name)
    await this.syncNetworkCandidates(locator.tabId)
    return locator
  }
  detailIdentity(name: string, resumeText: string) {
    const identity = matchBossNetworkIdentity(this.networkCandidates.values(), name, `${this.opened?.text ?? ''} ${resumeText}`)
    this.context.log?.('boss_identity_lookup', { responseCount: this.lastResponseCount, networkCandidates: this.networkCandidates.size,
      sameNameCount: [...this.networkCandidates.values()].filter(c => normalized(c.name) === normalized(name)).length,
      matched: !!identity, cardSource: this.opened?.platformIdentity?.source ?? 'none' })
    return identity
  }
  hasOpenResume(name?: string) { return this.resumes.hasOpen(name) }
  async returnToList() {
    await this.resumes.close()
    return this.proof()
  }
  async advance() {
    const cards = await this.cards({ refresh: false }), page = this.page()
    const ends = page.items.filter((item: any) => visible(item, page) && endLabel.test(normalized(item.name)))
    if (ends.length > 0 && this.feed) {
      const currentFeed = this.feed
      this.remainingFeeds = this.remainingFeeds.filter(tab => tab !== currentFeed)
      while (this.remainingFeeds.length) {
        const nextFeed = this.remainingFeeds[0]!
        if (!feedControls(this.page()).has(nextFeed)) {
          this.remainingFeeds.shift()
          continue
        }
        await this.context.progress?.(`「${currentFeed}」已滑到底，正在切换至「${nextFeed}」列表`)
        await this.switchFeed(nextFeed)
        return { confirmation: this.proof() }
      }
    }
    if (ends.length > 0) return { exhaustion: { tabId: page.tabId, snapshotId: page.snapshotId, ref: ends[0]!.ref, quote: normalized(ends[0]!.name).slice(0, 300) } }
    const signature = hash(cards.map(card => card.sourceId).sort())
    this.stalled = signature === this.previous ? this.stalled + 1 : 0
    if (this.stalled >= 2) throw new SourcingHandoff('boss_list_no_progress')
    this.previous = signature
    const next = page.items.filter((item: any) => visible(item, page) && normalized(item.name) === '下一页' && !statesOf(item).includes('disabled'))
    if (next.length === 1) await this.browser.click(next[0].ref)
    else {
      // The greeting controls can sit outside the card body and remain
      // occluded while the list is readable. Prefer a current card entry near
      // the viewport center, clear of the sticky header and clipped edges.
      const height = Number(page.viewport?.height ?? 700), width = Number(page.viewport?.width ?? Infinity)
      const pick = (refs: string[]) => page.items.filter((item: any) => refs.includes(item.ref)
        && !statesOf(item).some(state => ['hidden', 'invisible', 'occluded', 'blocked_by_dialog', 'disabled'].includes(state))
        && item.bounds?.width > 0 && item.bounds?.height > 0
        && item.bounds.x + item.bounds.width / 2 > 0 && item.bounds.x + item.bounds.width / 2 < width
        && item.bounds.y + item.bounds.height / 2 > 0 && item.bounds.y + item.bounds.height / 2 < height)
        .sort((a: any, b: any) => Math.abs(a.bounds.y + a.bounds.height / 2 - height / 2)
          - Math.abs(b.bounds.y + b.bounds.height / 2 - height / 2))[0]
      const anchor = pick(cards.map(card => card.openRef)) ?? pick(cards.flatMap(card => [card.ref, ...card.evidenceRefs]))
      if (!anchor) throw new SourcingHandoff('boss_scroll_anchor_missing')
      await this.browser.execute('browser_scroll', { ...this.browser.locator(anchor.ref), deltaY: Math.max(120, Math.floor(height * 0.65)), purpose: 'navigation' })
    }
    return {}
  }
  async greeting(name: string, candidateKey: string) {
    if (!this.opened) throw new SourcingHandoff('boss_greeting_owner_missing')
    const targetName = normalized(name)
    const sameName = this.opened.name === name || normalized(this.opened.name) === targetName
    // 详情评估可能将列表解析的称呼/噪声修正为真实姓名；若新姓名确实出现在当前已打开卡片原文中且已与本次 candidateKey 绑定，允许继续。
    const refinedFromOpened = !sameName && targetName.length >= 2 && normalized(this.opened.text).includes(targetName)
      && this.context.job.candidates.some(row => row.key === candidateKey && normalized(row.name) === targetName)
    if (!sameName && !refinedFromOpened) throw new SourcingHandoff('boss_greeting_owner_missing')
    await this.returnToList()
    const cards = (await this.cards()).filter(card => card.sourceTab === this.opened!.sourceTab)
    const page = this.page(), position = this.proof()
    const saved = this.context.job.candidates.find(row => row.platform === 'boss' && row.key === candidateKey)?.platformIdentity
    const matches = cards.filter(card => card.sourceId === this.opened!.sourceId)
    // Text and links can change on return. Only rebind a changed card with
    // direct ID evidence on this snapshot, never by name or model inference.
    if (saved && !matches.length) {
      for (const candidate of cards.filter(c => normalized(c.name) === targetName)) {
        const refs = [candidate.ref, ...candidate.evidenceRefs]
        await this.context.broker.inspectRefs(page, refs, this.context.signal, true, true)
        const current = bossCandidateIdentity(page, refs, this.context.broker)
        if (current && platformIdentityKey('boss', current) === platformIdentityKey('boss', saved)) matches.push(candidate)
      }
    }
    const card = requireSingle(matches, 'boss_greeting_card_changed')
    return { tabId: page.tabId, snapshotId: page.snapshotId, candidateKey, ref: card.ref, identityRef: card.ref,
      evidenceRefs: card.evidenceRefs, ...(card.profileRef ? { profileRef: card.profileRef } : {}), position: { ref: position.ref } }
  }
}
