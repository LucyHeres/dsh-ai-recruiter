import { setTimeout as delay } from 'node:timers/promises'
import { randomInt } from 'node:crypto'
import type { LiepinFeed } from '../../../shared/sourcing.js'
import { belongsToResumeDialog } from '../../resume-detail-identity.js'
import { platformIdentityKey } from '../../candidate-identity.js'
import { liepinCandidateIdentity } from './candidate-identity.js'
import { LIEPIN_FEED_ORDER, isLiepinFeedActiveNode, liepinFeedControls, liepinFeedDebugCandidates, liepinFeedRelatedRefs, selectedLiepinFeed } from './feeds.js'
import { LiepinSearchEvidence } from './search-evidence.js'
import { SourcingBrowser, SourcingHandoff, requireSingle } from '../../sourcing/browser.js'
import type { ResumeLocator, SearchConfirmation, SourcingCard, SourcingDriver, SourcingDriverContext } from '../../sourcing/types.js'
import { hash } from '../../store.js'
import { verifyPositionEvidence } from '../../position-evidence.js'
import { positionChoices, positionNameMatches } from '../../position-controls.js'
import { assertCandidateQuote } from '../../candidate-evidence.js'
import { normalized, statesOf } from '../../page-actions.js'
import { matchesExperienceOption, sourcingEducationLevels, sourcingExperienceRange, verifySourcingSearchFilters } from '../../sourcing-search.js'
import { greetingLabels, completedGreetingLabels } from '../../recruitment-controls.js'
import { sourcingMode, isSourcingEntry } from '../../sourcing/source.js'
import { liepinDefinition } from './definition.js'
import { recommendationFilterDialog, recommendationFilterLabel } from './recommendation-controls.js'
import { dismissLiepinPromotion } from './promotion-overlay.js'
import { assertPlatformPageLogin } from '../../platform-login.js'

const readable = (item: any) => item.ref && !statesOf(item).some(s => ['hidden', 'invisible', 'blocked_by_dialog'].includes(s))
const inViewport = (item: any, page: any) => {
  if (!readable(item)) return false
  const b = item.bounds, v = page.viewport
  if (!b || !v || ![b.x, b.y, b.width, b.height, v.width, v.height].every(Number.isFinite)) return true
  return b.width > 0 && b.height > 0 && b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width && b.y + b.height <= v.height
}
const hasClass = (node: any, name: string) => String(node?.attributes?.class ?? '').split(/\s+/).some(token => token === name || token.startsWith(`${name}--`))
const nameOf = (text: string) => /(?:^|\s)([\u4e00-\u9fffA-Za-z·*＊]{1,16})\s*(?=\d{2}\s*岁)/.exec(text)?.[1]
const endLabel = /^(?:没有更多|无更多|暂无更多|暂无.*(?:数据|记录|推荐|人才|简历|结果)|没有.*(?:数据|记录|推荐|人才|简历|结果)|没有符合|已经?到底|到底了|已到.*(?:末尾|底部|最后)|已.*最后一页|已加载全部|已全部加载|已展示全部)/

/** Known Liepin component semantics, paths and navigation live together here.
 * Decisions are re-derived from each current snapshot; no cached coordinates,
 * persisted refs, guessed candidate links or direct site API calls. */
export class LiepinSourcingDriver implements SourcingDriver {
  private readonly browser: SourcingBrowser
  private readonly evidence: LiepinSearchEvidence
  private readonly names: string[]
  private listDocument?: string
  private stalledAdvances = 0
  private stalledSignature?: string
  private openedSource?: string
  private openedTab?: LiepinFeed
  private feed?: LiepinFeed
  private feedsInitialized = false
  private feedsDiscovered = false
  private remainingFeeds: LiepinFeed[] = []
  private cardView?: { page: any; cards: SourcingCard[] }
  private readonly recommendation: boolean
  private readonly entry: string
  constructor(private readonly context: SourcingDriverContext) {
    this.browser = new SourcingBrowser(context.broker, context.signal)
    this.evidence = new LiepinSearchEvidence(context.broker)
    this.names = (context.job.platformJobs?.liepin?.length ? context.job.platformJobs.liepin.map(j => j.name) : [context.job.jobName || '']).map(normalized)
    this.recommendation = sourcingMode(context.job) === 'recommend'
    this.entry = this.recommendation ? liepinDefinition.sourcingEntry : liepinDefinition.sourcingSearchEntry ?? liepinDefinition.sourcingEntry
  }
  private page() {
    const page = this.browser.page()
    assertPlatformPageLogin(page, 'liepin')
    if (!isSourcingEntry(page.url, this.entry) || page.isLoginPage) throw new SourcingHandoff('unsupported_source_page')
    return page
  }
  async recognizes() {
    if (!this.context.broker.tools.some(t => t.name === 'browser_inspect_element')) return false
    const page = this.context.broker.currentPage()
    // Routing recognises the entry, not just currently visible header controls.
    // prepareSearch still requires observed components before any selection.
    return isSourcingEntry(page?.url, this.entry) && !page?.isLoginPage
  }
  private async controls() {
    const page = this.page()
    await this.evidence.scan(page, this.names, this.context.job.searchFilters ?? {}, this.context.signal)
    const controls = page.items.flatMap((item: any) => {
      const control = this.evidence.control(page, item.ref)
      return control ? [{ ...control, ref: item.ref, name: normalized(control.kind === 'filter' ? item.value || item.name : item.name) }] : []
    }) as { ref: string; name: string; kind: string; field?: string; active: boolean; selected: boolean; expanded: boolean }[]
    // DOM exposes both the dropdown trigger and its nested title. They are
    // one component, whereas two unrelated matching selectors remain ambiguous.
    return controls.filter(control => control.kind !== 'position' || !controls.some(parent => {
      if (parent === control || parent.kind !== 'position' || parent.name !== control.name) return false
      const seen = new Set<string>()
      for (let ref = page.items.find((i: any) => i.ref === control.ref)?.parentRef; ref && !seen.has(ref);) {
        if (ref === parent.ref) return true
        seen.add(ref); ref = page.items.find((i: any) => i.ref === ref)?.parentRef
      }
      return false
    }))
  }
  private async positionProof(controls: Awaited<ReturnType<LiepinSourcingDriver['controls']>>) {
    const page = this.page()
    const top = requireSingle(controls.filter(c => c.kind === 'position' && c.selected && (this.recommendation
      ? this.evidence.position(page, { jobId: this.context.job.jobId, jobName: this.context.job.jobName, platformJobs: this.context.job.platformJobs?.liepin }, { ref: c.ref })?.ok
      : this.names.includes(c.name))), 'position_not_selected')
    const position = this.evidence.position(page, { jobId: this.context.job.jobId, jobName: this.context.job.jobName, platformJobs: this.context.job.platformJobs?.liepin }, { ref: top.ref })
    if (!position?.ok) throw new SourcingHandoff('position_unverified')
    return { tabId: page.tabId, snapshotId: page.snapshotId, mode: 'position' as const, ref: top.ref, quote: top.name }
  }
  private async searchProof(): Promise<SearchConfirmation> {
    const page = this.page(), controls = await this.controls()
    const position = await this.positionProof(controls)
    const filters: SearchConfirmation['filters'] = controls.filter(c => c.kind === 'filter' && c.selected && c.field && c.field !== 'current_city')
      .map(c => ({ field: c.field as 'city' | 'experience' | 'education', ref: c.ref, quote: c.name, state: 'applied' }))
    if (!this.recommendation) verifySourcingSearchFilters(this.evidence.filterPage(page, filters), this.context.job.searchFilters ?? {}, filters)
    return { ...position, filters }
  }
  private async revealSearchHeader() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if ((await this.controls()).some(c => (c.kind === 'position' || this.recommendation && c.kind === 'job_option') && (c.selected || c.active))) return
      const page = this.page(), scrollY = Number(page.viewport?.scrollY)
      if (!Number.isFinite(scrollY) || scrollY <= 0) throw new SourcingHandoff('search_header_not_visible')
      // Returning from a resume retains the list's scroll position. Restore the
      // observed top-level offset, then re-observe; no coordinates or key focus.
      await this.browser.execute('browser_scroll', { tabId: page.tabId, deltaY: -Math.ceil(scrollY), purpose: 'navigation' })
    }
    throw new SourcingHandoff('search_header_no_progress')
  }
  async prepareSearch(): Promise<SearchConfirmation> {
    this.page()
    await dismissLiepinPromotion(this.browser, this.context.progress)
    if (this.recommendation) return this.prepareRecommendation()
    if (this.page().dialogs?.length) {
      if (this.page().dialogs.some((dialog: any) => /工作经历|项目经历|项目经验/.test(dialog.text ?? ''))) await this.returnToList()
      else throw new SourcingHandoff('search_dialog_requires_interpretation')
    }
    await this.revealSearchHeader()
    let positionReady = false
    for (let step = 0; step < 6; step++) {
      const controls = await this.controls()
      const selected = controls.filter(c => c.kind === 'position' && c.selected && this.names.includes(c.name))
      if (selected.length === 1) { positionReady = true; break }
      const choices = controls.filter(c => c.kind === 'job_option' && c.active && this.names.includes(c.name))
      if (choices.length) {
        const choice = requireSingle(choices, 'job_choices_ambiguous')
        if (!choice.selected) await this.browser.click(choice.ref)
        // This is a two-phase selector: choosing an option updates its draft,
        // then the panel's own confirm commits it and dismisses the overlay.
        // Never toggle an already selected draft or use another filter's 确定.
        const afterChoice = await this.controls()
        if (afterChoice.some(c => c.kind === 'position' && c.selected && this.names.includes(c.name))) continue
        requireSingle(afterChoice.filter(c => c.kind === 'job_option' && c.active && c.selected && this.names.includes(c.name)), 'job_draft_unverified')
        await this.browser.click(requireSingle(afterChoice.filter(c => c.kind === 'position_confirm' && c.active), 'job_confirmation_missing').ref)
        continue
      }
      const trigger = requireSingle(controls.filter(c => c.kind === 'position' && c.active && !c.expanded), 'job_trigger_unknown')
      await this.browser.click(trigger.ref)
    }
    if (!positionReady) throw new SourcingHandoff('job_selection_did_not_converge')
    const expected = this.context.job.searchFilters ?? {}
    for (const field of ['city', 'experience', 'education'] as const) {
      const value = expected[field]
      if (!value) continue
      // A fresh snapshot after every click is required even for additive labels.
      for (let step = 0; step < 10; step++) {
        const controls = (await this.controls()).filter(c => c.kind === 'filter' && c.field === field && c.active)
        let wanted: typeof controls
        if (field === 'education') {
          const degrees = sourcingEducationLevels(value)
          wanted = controls.filter(c => degrees.some(degree => c.name.includes(degree)))
          if (!degrees.length || degrees.some(degree => !wanted.some(c => c.name.includes(degree)))) throw new SourcingHandoff('education_options_missing')
        } else if (field === 'city') {
          const city = value.split(/[\/／]/).pop()!.replace(/市$/, '')
          wanted = [requireSingle(controls.filter(c => c.name === city), 'city_option_missing')]
        } else {
          const range = sourcingExperienceRange(value)
          if (!range) throw new SourcingHandoff('experience_range_unknown')
          wanted = controls.filter(c => matchesExperienceOption(range, c.name))
          if (!wanted.length) throw new SourcingHandoff('experience_options_missing')
        }
        const missing = wanted.find(c => !c.selected)
        const extra = controls.find(c => c.selected && !/不限/.test(c.name) && !wanted.some(w => w.ref === c.ref))
        if (!missing && !extra) break
        await this.context.pacer?.beforeFilterClick(this.context.signal)
        await this.browser.click((extra ?? missing)!.ref)
        if (step === 9) throw new SourcingHandoff('filter_did_not_converge')
      }
    }
    // Verify actual controls before submitting; do not search using guessed filters.
    await this.searchProof()
    const search = requireSingle((await this.controls()).filter(c => c.kind === 'search' && c.active), 'active_search_missing')
    await this.context.pacer?.beforeFilterClick(this.context.signal)
    await this.browser.click(search.ref)
    const proof = await this.searchProof()
    this.listDocument = this.page().documentId
    this.stalledAdvances = 0
    return proof
  }
  private async applyRecommendationFilters(dialog?: any) {
    const expected = this.context.job.searchFilters ?? {}
    const missing = (await this.controls())
    const fields = (['education', 'experience'] as const).filter(field => {
      if (!expected[field]) return false
      const proofs = missing.filter(c => c.kind === 'filter' && c.field === field && c.selected).map(c => ({ field, ref: c.ref, quote: c.name, state: 'applied' as const }))
      try { verifySourcingSearchFilters(this.evidence.filterPage(this.page(), proofs), { [field]: expected[field] }, proofs); return false } catch { return true }
    })
    if (fields.length || dialog) {
      const triggers = this.page().items.filter((item: any) => readable(item) && item.role === 'button' && recommendationFilterLabel(item.name))
      if (dialog || triggers.length === 1) {
        if (!dialog) await this.browser.click(triggers[0].ref)
        if (!recommendationFilterDialog(this.page())) throw new SourcingHandoff('recommendation_filter_dialog_changed')
        for (const field of fields) for (let step = 0; step < 10; step++) {
          const options = (await this.controls()).filter(c => c.kind === 'filter' && c.field === field && c.active)
          const levels = field === 'education' ? sourcingEducationLevels(expected.education!) : []
          const range = field === 'experience' ? sourcingExperienceRange(expected.experience!) : undefined
          const wanted = options.filter(option => field === 'education'
            ? levels.some(level => option.name.includes(level)) || levels.includes('硕士') && /MBA|EMBA/.test(option.name)
            : matchesExperienceOption(range, option.name))
          if (!wanted.length) break // Unsupported page narrowing is checked per candidate instead.
          const change = options.find(c => c.selected && !/不限/.test(c.name) && !wanted.some(w => w.ref === c.ref)) ?? wanted.find(c => !c.selected)
          if (!change) break
          await this.context.pacer?.beforeFilterClick(this.context.signal)
          await this.browser.click(change.ref)
          if (step === 9) throw new SourcingHandoff('recommendation_filter_no_progress')
        }
        const confirms = (await this.controls()).filter(c => c.kind === 'confirm' && c.active && this.page().items.find((item: any) => item.ref === c.ref)?.role === 'button')
        await this.context.pacer?.beforeFilterClick(this.context.signal)
        await this.browser.click(requireSingle(confirms, 'recommendation_filter_confirmation_ambiguous').ref)
        if (this.page().dialogs?.length) throw new SourcingHandoff('recommendation_filter_commit_unconfirmed')
      }
    }
  }
  private async prepareRecommendation(): Promise<SearchConfirmation> {
    this.feedsInitialized = false
    this.feedsDiscovered = false
    this.feed = undefined
    this.remainingFeeds = []
    const dialog = recommendationFilterDialog(this.page())
    if (dialog) {
      const targets = this.context.job.platformJobs?.liepin?.length ? this.context.job.platformJobs.liepin : [{ id: '', name: this.context.job.jobName || '' }]
      // A filter drawer covers the header; its snapshot's selected-tab metadata
      // retains context. Verify a single named selection without parsing DOM IDs.
      const tabs = (this.page().selectedTabs ?? []).map((tab: any, index: number) => ({ ...tab, ref: `selected-position-${index}`, role: 'tab', states: ['selected'] }))
      const contextPage = { ...this.page(), items: tabs, selectedTabs: [] }
      const matching = tabs.filter((tab: any) => targets.some(target => positionNameMatches(contextPage, tab, target.name, liepinDefinition.positionAlias)))
      if (matching.length !== 1 || !verifyPositionEvidence(contextPage, { platform: 'liepin', jobId: this.context.job.jobId, jobName: this.context.job.jobName, platformJobs: this.context.job.platformJobs?.liepin }, { ref: matching[0].ref }).ok) {
        throw new SourcingHandoff('filter_position_context_unverified')
      }
    } else if (this.page().dialogs?.length) throw new SourcingHandoff('recommendation_dialog_requires_interpretation')
    if (!dialog) await this.revealSearchHeader()
    let ready = !!dialog
    for (let step = 0; step < 3; step++) {
      if (ready) break
      const controls = await this.controls()
      try { await this.positionProof(controls); ready = true; break } catch { /* Select one observed target tab below. */ }
      const page = this.page(), targets = this.context.job.platformJobs?.liepin?.length ? this.context.job.platformJobs.liepin : [{ id: '', name: this.context.job.jobName || '' }]
      const options = controls.filter(control => control.kind === 'job_option' && control.active)
        .map(control => page.items.find((item: any) => item.ref === control.ref))
      await this.browser.click(requireSingle<any>(positionChoices(page, options, targets, undefined, liepinDefinition.positionAlias), 'recommendation_job_choices_ambiguous').ref)
    }
    if (!ready) throw new SourcingHandoff('recommendation_position_unverified')
    await this.applyRecommendationFilters(dialog)
    const proof = await this.searchProof()
    this.listDocument = this.page().documentId; this.stalledAdvances = 0
    return proof
  }
  private async activeFeed(page: any): Promise<LiepinFeed | undefined> {
    const selected = selectedLiepinFeed(page)
    if (selected) return selected
    const controls = [...liepinFeedControls(page)]
    if (!controls.length) return
    const broker = this.context.broker
    const groups = controls.map(([feed, item]) => ({ feed, item, refs: liepinFeedRelatedRefs(page, feed, item) }))
    const allRefs = [...new Set(groups.flatMap(group => group.refs))]
    await broker.inspectRefs(page, allRefs, this.context.signal, true, true)
    const direct = groups.filter(group => group.refs.some(ref => isLiepinFeedActiveNode(broker.getInspection(page, ref)?.element)))
    if (direct.length === 1) return direct[0]!.feed
    const ancestorRefSets = groups.map(group => new Set(
      group.refs.flatMap(ref => (broker.getInspection(page, ref)?.ancestors ?? []).slice(0, 2).map((n: any) => n?.ref).filter(Boolean)),
    ))
    const byAncestor = groups.filter((group, index) =>
      group.refs.some(ref => (broker.getInspection(page, ref)?.ancestors ?? []).slice(0, 2).some((node: any) =>
        isLiepinFeedActiveNode(node) && (!node?.ref || !ancestorRefSets.some((set, other) => other !== index && set.has(node.ref))),
      )),
    )
    return byAncestor.length === 1 ? byAncestor[0]!.feed : undefined
  }
  private feedSignature(page: any) {
    const labels = new Set([...greetingLabels('liepin'), ...completedGreetingLabels])
    return hash((page.items ?? []).filter((item: any) => inViewport(item, page) && (labels.has(normalized(item.name)) || endLabel.test(normalized(item.name))))
      .map((item: any) => item.context?.text ?? item.name))
  }
  private hasCardsOrEnd(page: any) {
    const labels = new Set([...greetingLabels('liepin'), ...completedGreetingLabels])
    return (page.items ?? []).some((item: any) => inViewport(item, page)
      && (labels.has(normalized(item.name)) && item.context?.text || endLabel.test(normalized(item.name))))
  }
  private async revealRecommendationFeeds(target: LiepinFeed) {
    const hasVisibleTarget = (page: any) => {
      const control = liepinFeedControls(page).get(target)
      return !!control && inViewport(control, page)
    }
    if (hasVisibleTarget(this.page())) return
    for (let attempt = 0; attempt < 3; attempt++) {
      const page = this.page(), scrollY = Number(page.viewport?.scrollY)
      if (!Number.isFinite(scrollY) || scrollY <= 0) break
      await this.browser.execute('browser_scroll', { tabId: page.tabId, deltaY: -Math.ceil(scrollY), purpose: 'navigation' })
      await this.browser.snapshot('dom', true)
      await dismissLiepinPromotion(this.browser, this.context.progress)
      if (hasVisibleTarget(this.page())) return
    }
    if (hasVisibleTarget(this.page())) return
    await this.browser.snapshot('dom', false)
    const full = this.page()
    const control = liepinFeedControls(full).get(target)
    const y = Number(control?.bounds?.y), height = Number(full.viewport?.height)
    if (control && Number.isFinite(y) && height > 0 && (y < 0 || y >= height)) {
      await this.browser.execute('browser_scroll', { tabId: full.tabId, deltaY: Math.round(y - height / 3), purpose: 'navigation' })
      await this.browser.snapshot('dom', true)
      await dismissLiepinPromotion(this.browser, this.context.progress)
    } else {
      await this.browser.snapshot('dom', true)
    }
  }
  private async switchFeed(target: LiepinFeed): Promise<SearchConfirmation> {
    await this.revealRecommendationFeeds(target)
    const page = this.page()
    const control = liepinFeedControls(page).get(target)
    if (!control || page.dialogs?.length) throw new SourcingHandoff('liepin_feed_missing')
    const before = this.feedSignature(page)
    await this.context.pacer?.beforeFilterClick(this.context.signal)
    await this.browser.click(control.ref)
    this.cardView = undefined
    this.stalledAdvances = 0
    this.stalledSignature = undefined
    this.feed = undefined
    for (let attempt = 0; attempt < 12; attempt++) {
      await delay(250, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
      await dismissLiepinPromotion(this.browser, this.context.progress)
      const current = this.page()
      if (current.dialogs?.length) throw new SourcingHandoff('liepin_feed_dialog')
      const selected = selectedLiepinFeed(current) ?? (attempt >= 2 ? await this.activeFeed(current) : undefined)
      if (selected && selected !== target) continue
      const changed = this.feedSignature(current) !== before
      if (!changed && (!selected && attempt < 6 || selected && attempt < 3)) continue
      if (!this.hasCardsOrEnd(current)) continue
      await this.revealSearchHeader()
      await this.applyRecommendationFilters()
      const proof = await this.searchProof()
      this.feed = target
      this.listDocument = this.page().documentId
      return proof
    }
    throw new SourcingHandoff('liepin_feed_unconfirmed')
  }
  // Stay on the current feed without pre-switching tabs; advance() moves to the
  // next available feed in order only after the current list reaches the bottom.
  async prepareBatch(): Promise<SearchConfirmation | undefined> {
    if (!this.recommendation) return undefined
    const page = this.page()
    if (this.feedsDiscovered) {
      const current = selectedLiepinFeed(page) ?? (this.stalledAdvances >= 2 ? await this.activeFeed(page) : undefined)
      if (current && current !== this.feed && this.remainingFeeds.includes(current)) {
        this.remainingFeeds = this.remainingFeeds.filter(tab => tab !== this.feed)
        this.feed = current
        this.cardView = undefined
        this.stalledAdvances = 0
        this.stalledSignature = undefined
        await this.revealSearchHeader()
        await this.applyRecommendationFilters()
        const proof = await this.searchProof()
        this.listDocument = this.page().documentId
        return proof
      }
      return undefined
    }
    const controls = liepinFeedControls(page)
    if (this.feedsInitialized && controls.size < 2) return undefined
    this.feedsInitialized = true
    this.feed = await this.activeFeed(page)
    const inspectedClasses = [...controls].map(([feed, item]) => ({
      feed, ref: item.ref,
      cls: this.context.broker.getInspection(page, item.ref)?.element?.attributes?.class ?? null,
    }))
    this.context.log?.('liepin_feeds_detected', {
      feeds: [...controls.keys()],
      activeFeed: this.feed ?? null,
      inspectedClasses,
      ...(controls.size < 2 ? { feedCandidates: liepinFeedDebugCandidates(page) } : {}),
    })
    if (controls.size >= 2) {
      this.feedsDiscovered = true
      this.remainingFeeds = [...LIEPIN_FEED_ORDER]
        .filter(tab => controls.has(tab))
        .sort((a, b) => Number(b === this.feed) - Number(a === this.feed))
    }
    return undefined
  }
  async cards(options: { refresh?: boolean } = {}): Promise<SourcingCard[]> {
    await dismissLiepinPromotion(this.browser, this.context.progress)
    const current = this.page()
    if (options.refresh === false) {
      if (this.cardView && this.cardView.page === current) return this.cardView.cards
      // Known inputs already return a fresh DOM viewport. Resolve its fixed
      // name/greeting/card structure directly instead of reading it again.
      if (current.format === 'dom') {
        const cards = await this.visibleCards(current)
        if (cards.length || this.hasEnd(current)) { this.cardView = { page: current, cards }; return cards }
      }
    }
    // Infinite lists append below the DOM budget. Always read the current
    // viewport first, otherwise every scroll can return the same old prefix.
    await this.browser.snapshot('dom', true)
    await dismissLiepinPromotion(this.browser, this.context.progress)
    // Search submission can precede asynchronous results. Wait only while no
    // result/end component exists, with bounded cancellable observation.
    for (const ms of [200, 400, 800, 1600, 2400]) {
      const page = this.page()
      if (page.dialogs?.length || page.items.some((i: any) => readable(i) &&
        ([...greetingLabels('liepin'), ...completedGreetingLabels].includes(normalized(i.name)) || endLabel.test(normalized(i.name))))) break
      await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
    }
    const cards = await this.visibleCards(this.page())
    if (cards.length || this.hasEnd(this.page())) { this.cardView = { page: this.page(), cards }; return cards }
    // Some hosts omit a card's name/parents from viewport trees. The full tree
    // may supply that ownership, but offscreen name entries are never selected.
    await this.browser.snapshot('dom', false)
    const full = await this.visibleCards(this.page())
    this.cardView = { page: this.page(), cards: full }
    return full
  }
  private hasEnd(page: any) { return page.items.some((i: any) => inViewport(i, page) && endLabel.test(normalized(i.name))) }
  private async visibleCards(page: any): Promise<SourcingCard[]> {
    if (page.dialogs?.length) throw new SourcingHandoff('list_has_dialog')
    if (this.listDocument && page.documentId !== this.listDocument) throw new SourcingHandoff('list_document_changed')
    const observedTab = this.recommendation ? selectedLiepinFeed(page) : undefined
    const sourceTab = this.recommendation ? (observedTab ?? this.feed) : undefined
    if (this.recommendation && this.feed && observedTab && observedTab !== this.feed) throw new SourcingHandoff('liepin_feed_changed')
    const result: SourcingCard[] = []
    const labels = new Set([...greetingLabels('liepin'), ...completedGreetingLabels])
    for (const item of page.items.filter((i: any) => inViewport(i, page) && labels.has(normalized(i.name)))) {
      const text = normalized(item.context?.text), name = nameOf(text)
      if (!name || text.length < 40 || [...text.matchAll(/\d{2}\s*岁/g)].length !== 1) continue
      // Only a name inside the exact same single-person context can be opened.
      const parentHas = (child: any, ancestor: any) => {
        const seen = new Set<string>()
        for (let node = child; node && !seen.has(node.ref); node = page.items.find((i: any) => i.ref === node.parentRef)) {
          if (node.ref === ancestor.ref) return true
          seen.add(node.ref)
        }
        return false
      }
      const roots: any[] = [], visited = new Set<string>()
      for (let ref = item.parentRef; ref && !visited.has(ref);) {
        visited.add(ref)
        const root = page.items.find((i: any) => i.ref === ref)
        if (!root) break
        if (normalized(root.name).includes(name) && [...normalized(root.name).matchAll(/\d{2}\s*岁/g)].length === 1) { roots.push(root); break }
        ref = root.parentRef
      }
      const named = page.items.filter((i: any) => readable(i) && normalized(i.name) === name
        && (normalized(i.context?.text) === text || roots.some(root => parentHas(i, root))))
      // DOM duplicates the same name on a div and its nested em. Keep one
      // outer name node within this card, never merge masked names across cards.
      const anchors = named.filter((i: any) => !named.some((other: any) => other.ref !== i.ref && parentHas(i, other)))
      if (anchors.length !== 1) continue
      const anchor = anchors[0]
      if (!inViewport(anchor, page)) continue
      // The read-only identity anchor carries the whole single-person context.
      // The click target is a distinct name node. A masked name alone is not a
      // stable dedupe identity, and a greeting button must never open details.
      const ref = item.ref
      const evidenceRefs = [anchor.ref]
      assertCandidateQuote(page, { ref, name, evidenceRefs })
      // Activity/contact hints can change after a scroll. Resolve the exact
      // observed card ID before using text as the legacy fallback identity.
      await this.context.broker.inspectRefs(page, [ref], this.context.signal, true, true)
      const identity = liepinCandidateIdentity(page, [ref], this.context.broker)
      const sourceId = identity ? platformIdentityKey('liepin', identity) : hash({ name, text })
      if (result.some(r => r.sourceId === sourceId)) continue
      result.push({ ...(sourceTab ? { sourceTab } : {}), sourceId, name, text, ref, openRef: anchor.ref, evidenceRefs })
      if (result.length >= 30) break
    }
    return result
  }
  async open(card: SourcingCard) {
    const page = this.page()
    assertCandidateQuote(page, { ref: card.ref, name: card.name, evidenceRefs: card.evidenceRefs })
    this.openedSource = card.sourceId
    this.openedTab = card.sourceTab as LiepinFeed | undefined
    const anchor = page.items.find((i: any) => i.ref === card.openRef)
    const y = Number(anchor?.bounds?.y), height = Number(page.viewport?.height)
    if (Number.isFinite(y) && height > 0 && (y < 0 || y >= height)) {
      const labels = new Set([...greetingLabels('liepin'), ...completedGreetingLabels])
      const scrollAnchor = page.items.find((item: any) => readable(item) && labels.has(normalized(item.name))
        && nameOf(normalized(item.context?.text)) && Number.isFinite(item.bounds?.y) && item.bounds.y >= 0
        && item.bounds.height > 0 && item.bounds.width > 0 && item.bounds.y + item.bounds.height <= height)
      if (!scrollAnchor) throw new SourcingHandoff('candidate_scroll_anchor_unverified')
      await this.browser.execute('browser_scroll', { ...this.browser.locator(scrollAnchor.ref), deltaY: Math.round(y - height / 3), purpose: 'navigation' })
      const fresh = requireSingle((await this.cards()).filter(c => c.sourceId === card.sourceId), 'candidate_after_scroll_ambiguous')
      await this.browser.click(fresh.openRef)
    } else await this.browser.click(card.openRef)
    return this.resume(card.name)
  }
  async resume(name: string): Promise<ResumeLocator> {
    // The click receipt may still contain the list or a loading shell. Read
    // the whole foreground container and wait for actual experience content.
    for (const ms of [0, 200, 400, 800, 1600, 2400]) {
      if (ms) await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', false)
      const page = this.page()
      const dialogs = (page.dialogs ?? []).filter((d: any) => normalized(d.text).includes(normalized(name)) && /工作经历|项目经历|项目经验/.test(d.text))
      if (!dialogs.length) continue
      const dialog = requireSingle<any>(dialogs, 'candidate_detail_ambiguous')
      const root = page.items.find((i: any) => i.ref === dialog.ref && readable(i))
      // A long resume can put the name beyond the truncated DOM node name;
      // identity is established by this same dialog's authoritative full text.
      if (!root) throw new SourcingHandoff('detail_identity_unverified')
      return { tabId: page.tabId, snapshotId: page.snapshotId, identityRef: root.ref, resumeRefs: [root.ref] }
    }
    throw new SourcingHandoff('candidate_detail_unknown')
  }
  async returnToList() {
    const page = this.page()
    if (!(page.dialogs ?? []).length) return this.confirmReturnedList()
    // Distinguish the resume close button from tooltip/tag closes using the
    // observed component ancestry. Never click an arbitrary same-name close.
    const closes = page.items.filter((i: any) => readable(i) && /^close$|^关闭$|^×$/i.test(normalized(i.name)) && i.dialogRef)
    await this.context.broker.inspectRefs(page, closes.map((i: any) => i.ref), this.context.signal, true, true)
    const targets = closes.filter((i: any) => {
      const d = this.context.broker.getInspection(page, i.ref)
      return [d?.element, ...(d?.ancestors ?? [])].some(node => hasClass(node, 'closeBtn'))
        && (page.dialogs ?? []).some((dialog: any) => dialog.ref === i.dialogRef && /工作经历|项目经历|项目经验/.test(dialog.text))
    })
    await this.browser.click(requireSingle<any>(targets, 'resume_close_ambiguous').ref)
    // The click receipt can precede the drawer's exit animation or carry the
    // covered list. Confirm with fresh read-only views; never click close again.
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.browser.snapshot('dom', true)
      const dialogs = this.page().dialogs ?? []
      if (!dialogs.length) return this.confirmReturnedList()
      if (dialogs.some((dialog: any) => !/工作经历|项目经历|项目经验/.test(dialog.text))) break
      if (attempt < 4) await delay(40 * 2 ** attempt, undefined, { signal: this.context.signal })
    }
    throw new SourcingHandoff('resume_close_unconfirmed')
  }
  private async confirmReturnedList() {
    if (!this.listDocument) return
    // 同文档下关闭简历抽屉，列表筛选与职位上下文并未改变。直接留在当前滚动位置
    // 继续浏览，避免每看完一份简历就瞬间滚回页面顶部触发反爬/行为风控。
    if (this.page().documentId && this.page().documentId === this.listDocument) return
    // Opening/closing the SPA resume can renew the browser document identity.
    // Rebind only after independently re-reading position and active filters;
    // the session must also confirm this proof before reading the next card.
    await this.revealSearchHeader()
    let proof: SearchConfirmation
    try { proof = await this.searchProof() }
    catch (error) {
      // A viewport DOM may omit the filter row's text ancestry. One semantic
      // observation can supply it; the same constraints still must pass.
      if (!/SEARCH_CONDITIONS_UNVERIFIED/.test(String(error))) throw error
      await this.browser.snapshot('semantic')
      proof = await this.searchProof()
    }
    this.listDocument = this.page().documentId
    return proof
  }
  async advance() {
    const cards = await this.cards({ refresh: false })
    const page = this.page()
    const ends = page.items.filter((i: any) => inViewport(i, page) && endLabel.test(normalized(i.name)))
    if (ends.length > 0 && this.recommendation && this.feed) {
      const currentFeed = this.feed
      this.remainingFeeds = this.remainingFeeds.filter(tab => tab !== currentFeed)
      if (this.remainingFeeds.length > 0) {
        const nextFeed = this.remainingFeeds[0]!
        await this.context.progress?.(`「${currentFeed}」已滑到底，正在切换至「${nextFeed}」列表`)
        const confirmation = await this.switchFeed(nextFeed)
        return { confirmation }
      }
    }
    if (ends.length > 0) return { exhaustion: { tabId: page.tabId, snapshotId: page.snapshotId, ref: ends[0]!.ref, quote: normalized(ends[0]!.name).slice(0, 300) } }
    // Timers, online hints, item counts and document scroll coordinates cannot
    // prove that the candidate list advanced. Only the visible identities do.
    const signature = hash(cards.map(card => card.sourceId).sort())
    if (signature !== this.stalledSignature) this.stalledAdvances = 0
    if (this.stalledAdvances >= 2) throw new SourcingHandoff('list_no_progress')
    const next = page.items.filter((i: any) => inViewport(i, page) && normalized(i.name) === '下一页' && !statesOf(i).includes('disabled'))
    if (next.length === 1) await this.browser.click(next[0].ref)
    else {
      // The lowest verified card avoids sticky headers and floating controls
      // over the first card. Never use a business-write button as the wheel anchor.
      const anchor = [...cards].reverse().map(card => page.items.find((item: any) => item.ref === card.openRef))
        .find(item => item && inViewport(item, page))
      if (!anchor) throw new SourcingHandoff('candidate_scroll_anchor_unverified')
      const scrollRatio = this.stalledAdvances ? randomInt(72, 89) / 100 : randomInt(45, 66) / 100
      await this.browser.execute('browser_scroll', { ...this.browser.locator(anchor.ref),
        deltaY: Math.min(900, Math.max(120, Math.floor(Number(page.viewport?.height ?? 600) * scrollRatio))), purpose: 'navigation' })
    }
    // A wheel receipt can precede smooth scrolling and infinite-list loading.
    // Re-observe before another wheel or a model handoff; refs, timers and raw
    // scroll coordinates alone never count as candidate-list progress.
    for (const ms of [0, 80, 160, 320]) {
      if (ms) await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
      const fresh = await this.cards({ refresh: false })
      if (this.hasEnd(this.page()) || hash(fresh.map(card => card.sourceId).sort()) !== signature) {
        this.stalledAdvances = 0
        this.stalledSignature = undefined
        return {}
      }
    }
    this.stalledAdvances++
    this.stalledSignature = signature
    return {}
  }
  async greeting(name: string, candidateKey: string) {
    const detail = this.page()
    if (detail.dialogs?.length === 1) {
      const dialog = detail.dialogs[0]
      const targets = detail.items.filter((item: any) => readable(item) && greetingLabels('liepin').has(normalized(item.name))
        && belongsToResumeDialog(detail, item.ref, dialog.ref))
      const position = this.evidence.position(detail, { jobId: this.context.job.jobId, jobName: this.context.job.jobName, platformJobs: this.context.job.platformJobs?.liepin }, { ref: dialog.ref })
      if (targets.length === 1 && position?.ok && normalized(dialog.text).includes(normalized(name))) {
        return { tabId: detail.tabId, snapshotId: detail.snapshotId, candidateKey, ref: targets[0].ref, identityRef: dialog.ref, evidenceRefs: [], position: { ref: dialog.ref } }
      }
    }
    // Return to the same verified card so text dedupe identity and position
    // evidence have the same shape as preflight, then use the sole write hook.
    await this.returnToList()
    const cards = await this.cards()
    const card = requireSingle(cards.filter(c => c.sourceId === this.openedSource
      && (!this.openedTab || c.sourceTab === this.openedTab)
      && (c.name === name || normalized(c.text).includes(normalized(name)))), 'greeting_card_ambiguous')
    const page = this.page()
    const target = requireSingle<any>(page.items.filter((i: any) => i.ref === card.ref), 'greeting_target_missing')
    // returnToList already revalidated all search filters. The DOM card tree
    // may omit filter-row ancestors; greeting needs the current position and
    // candidate in this same fresh snapshot, not a second full search proof.
    const position = await this.positionProof(await this.controls())
    return { tabId: page.tabId, snapshotId: page.snapshotId, candidateKey, ref: target.ref, identityRef: card.ref, evidenceRefs: card.evidenceRefs, position: { ref: position.ref, quote: position.quote } }
  }
}
