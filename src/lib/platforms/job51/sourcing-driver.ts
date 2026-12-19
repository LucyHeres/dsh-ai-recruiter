import { setTimeout as delay } from 'node:timers/promises'
import { randomInt } from 'node:crypto'
import type { AgentBrowserTools } from '../../agent-browser-tools.js'
import type { ResumeCaptureContext } from '../types.js'
import type { CityFilterPolicy, ResumeLocator, SearchConfirmation, SourcingCard, SourcingDriver, SourcingDriverContext } from '../../sourcing/types.js'
import { SourcingBrowser, SourcingHandoff, requireSingle } from '../../sourcing/browser.js'
import { hash } from '../../store.js'
import { assertCandidateQuote } from '../../candidate-evidence.js'
import { normalized, statesOf } from '../../page-actions.js'
import { greetingLabels, completedGreetingLabels } from '../../recruitment-controls.js'
import { sourcingMode, isSourcingEntry } from '../../sourcing/source.js'
import { assertPlatformPageLogin } from '../../platform-login.js'
import { job51Definition } from './definition.js'
import { Job51SearchEvidence } from './search-evidence.js'
import { job51CandidateTextIdentity, job51ResumeIdFromUrl } from './candidate-identity.js'

const compact = (value: unknown) => normalized(value).replace(/\s+/g, '').toLowerCase()
const readable = (item: any) => item?.ref && !statesOf(item).some(s => ['hidden', 'invisible', 'blocked_by_dialog'].includes(s))
const inViewport = (item: any, page: any) => {
  if (!readable(item)) return false
  const b = item.bounds, v = page.viewport
  if (!b || !v || ![b.x, b.y, b.width, b.height, v.width, v.height].every(Number.isFinite)) return true
  return b.width > 0 && b.height > 0 && b.x >= 0 && b.y >= 0 && b.x + b.width <= v.width && b.y + b.height <= v.height
}
const hasClass = (node: any, name: string) => String(node?.attributes?.class ?? '').split(/\s+/).includes(name)

const JOB51_NON_NAME = /^(?:回复快|急切求职|来源于推荐|求职意向|电话沟通|拨打电话|立即Hi聊|立即HI聊|立即沟通|继续沟通|打招呼|已沟通|合适|不合适|本科|硕士|博士|大专|中专|高中|在职|离职|面议|不限|.*活跃)$/i

/** 从 51job 卡片文本中提取候选人姓名（支持全名及“辛女士/落先生”脱敏称呼）。 */
export function job51NameOf(text: string): string | undefined {
  const clean = normalized(text)
  const beforeActivity = /(?:^|\s)([\u4e00-\u9fffA-Za-z·*＊]{1,16})\s+(?:[\u4e00-\u9fff0-9]{0,8}活跃|电话沟通|拨打电话)/.exec(clean)?.[1]
  if (beforeActivity && !JOB51_NON_NAME.test(beforeActivity)) return beforeActivity
  const beforeAge = /(?:^|\s)([\u4e00-\u9fffA-Za-z·*＊]{1,16})\s*(?=\d{2}\s*岁)/.exec(clean)?.[1]
  if (beforeAge && !JOB51_NON_NAME.test(beforeAge)) return beforeAge
  return undefined
}

const isDetailPage = (page: any) => {
  try {
    const url = new URL(String(page?.url ?? ''))
    return url.origin === 'https://ehire.51job.com' && url.pathname.replace(/\/$/, '') === '/Revision/talent/resume/detail'
  } catch { return false }
}

/** 放行 51job 只读卡片点击和新手引导关闭（「知道了」）。 */
export function job51ReadOnlyControl(page: any, ref: string, broker: AgentBrowserTools) {
  const item = page?.items?.find((row: any) => row.ref === ref)
  if (!item) return false
  if (/^(?:知道了|我知道了)$/.test(normalized(item.name))) return true
  const detail = broker.getInspection(page, ref)
  return item.role === 'section' && [detail?.element, ...(detail?.ancestors ?? [])].some(node => hasClass(node, 'resume-card') || hasClass(node, 'card'))
}

const job51ResumeCache = new WeakMap<AgentBrowserTools, Map<string, { resumeText: string; truncated: boolean }>>()
function cacheJob51Resume(broker: AgentBrowserTools, page: any, name: string, resumeText: string, truncated: boolean) {
  const cacheKey = `${page.tabId ?? ''}:${job51ResumeIdFromUrl(page.url) ?? normalized(name)}`
  let perBroker = job51ResumeCache.get(broker)
  if (!perBroker) { perBroker = new Map(); job51ResumeCache.set(broker, perBroker) }
  perBroker.set(cacheKey, { resumeText, truncated })
  while (perBroker.size > 64) perBroker.delete(perBroker.keys().next().value!)
}

/** 裁掉 51job 详情页的顶部导航栏与底部水印噪声，只保留稳定简历正文。 */
export function extractJob51ResumeBody(rawText: string, name: string): string {
  let text = String(rawText ?? '').trim()
  const idIdx = text.indexOf('人才ID:')
  if (idIdx > 0 && idIdx < 200) text = text.slice(idIdx)
  else {
    const nameIdx = text.indexOf(name)
    if (nameIdx > 0 && nameIdx < 200) text = text.slice(nameIdx)
  }
  const reportIdx = text.lastIndexOf('\n举报')
  if (reportIdx > 100) text = text.slice(0, reportIdx)
  return text.trim()
}

/** 51job 独立标签页简历正文读取：核验 URL 路径、候选人姓名与经历段落，
 *  并对同一详情页（tabId + resumeId）缓存首次完整正文，避免页面异步组件变动导致二次核验重读。 */
export async function readJob51Resume(context: ResumeCaptureContext) {
  const { broker, page, candidate } = context
  if (!isDetailPage(page)) return undefined
  const text = String(page.text ?? '').trim()
  const normText = normalized(text)
  if (!normText.includes(normalized(candidate.name))) {
    throw new Error('CANDIDATE_EVIDENCE_INVALID: 详情页未包含当前已选候选人姓名')
  }
  if (!/(?:工作经历|工作经验|项目经历|项目经验|教育经历)[\s\S]{12,}/.test(text)) {
    throw new Error('SOURCING_RESUME_DETAIL_REQUIRED: 详情页尚未加载完整简历正文')
  }
  const cacheKey = `${page.tabId ?? ''}:${job51ResumeIdFromUrl(page.url) ?? normalized(candidate.name)}`
  let perBroker = job51ResumeCache.get(broker)
  if (!perBroker) { perBroker = new Map(); job51ResumeCache.set(broker, perBroker) }
  const cached = perBroker.get(cacheKey)
  if (cached) {
    return {
      page,
      resumeText: cached.resumeText,
      truncated: cached.truncated,
      foregroundSource: cached.resumeText,
      evidence: undefined,
    }
  }
  const body = extractJob51ResumeBody(text, candidate.name)
  const resumeText = body.slice(0, 30000)
  const truncated = body.length > 30000
  cacheJob51Resume(broker, page, candidate.name, resumeText, truncated)
  return {
    page,
    resumeText,
    truncated,
    foregroundSource: resumeText,
    evidence: undefined,
  }
}

type Job51ListEntry = { resumeId: string; requestId?: string; name: string; age?: string; company?: string; school?: string; expectCity?: string }

/** 判断 51job 卡片或详情文本中是否展示了「求职意向 / 期望城市」字段。 */
export function job51HasExpectedCityText(text: string): boolean {
  const clean = normalized(text)
  return /(?:求职意向|期望工作地|期望城市)\s*[:：]\s*[\u4e00-\u9fff]{2,12}/.test(clean)
}

/** 从 51job 推荐/搜索列表 API 的 JSON 响应中提取候选人 resumeId 与期望城市索引。 */
export function extractJob51ListEntries(payload: any): Job51ListEntry[] {
  const data = payload?.data ?? payload
  const list = Array.isArray(data?.list) ? data.list : Array.isArray(data?.items) ? data.items : []
  const requestId = typeof data?.requestid === 'string' ? data.requestid : typeof data?.requestId === 'string' ? data.requestId : undefined
  const entries: Job51ListEntry[] = []
  for (const row of list) {
    if (!row || typeof row !== 'object') continue
    const resumeId = String(row.userid ?? row.resumeId ?? row.resume_id ?? '').trim()
    const base = row.base_info ?? row.baseInfo ?? row
    const name = normalized(base?.resume_name ?? base?.resumeName ?? row.name ?? '')
    if (!resumeId || !/^[A-Za-z0-9_-]{4,64}$/.test(resumeId) || !name) continue
    const age = String(base?.age ?? row.age ?? '').replace(/[^\d]/g, '') || undefined
    const company = normalized(row.recent_work_info?.recent_company ?? row.work_list?.[0]?.company_name ?? '') || undefined
    const school = normalized(base?.top_school_name ?? row.edu_list?.[0]?.school_name ?? '') || undefined
    const expectCity = normalized(row.job_intention?.expect_job_area_value ?? '') || undefined
    entries.push({ resumeId, requestId, name, age, company, school, expectCity })
  }
  return entries
}

/** 自适应判定当前 51job 账号的城市筛选策略：
 *  - 付费套餐账号可看到期望城市 -> 严格按期望城市（expected_only）
 *  - 普通账号看不到期望城市 -> 降级按现居城市/居住地（fallback_current_city） */
export function resolveJob51CityFilterPolicy(cards: readonly { text: string }[], entries: readonly Job51ListEntry[]): CityFilterPolicy {
  if (entries.some(e => !!e.expectCity) || cards.some(c => job51HasExpectedCityText(c.text))) return 'expected_only'
  if (cards.length || entries.length) return 'fallback_current_city'
  return 'expected_only'
}

/** 根据卡片原文（姓名、年龄、最近公司/学校）唯一匹配对应的 resumeId。 */
export function matchJob51ResumeEntry(card: { name: string; text: string }, entries: readonly Job51ListEntry[]): Job51ListEntry | undefined {
  const targetName = compact(card.name)
  const age = /(\d{2})\s*岁/.exec(card.text)?.[1]
  const cardCompact = compact(card.text)
  let candidates = entries.filter(e => compact(e.name) === targetName && (!age || !e.age || e.age === age))
  if (candidates.length > 1) {
    const byCompany = candidates.filter(e => e.company && cardCompact.includes(compact(e.company)))
    if (byCompany.length) candidates = byCompany
  }
  if (candidates.length > 1) {
    const bySchool = candidates.filter(e => e.school && cardCompact.includes(compact(e.school)))
    if (bySchool.length) candidates = bySchool
  }
  const uniqueIds = new Map(candidates.map(c => [c.resumeId, c]))
  return uniqueIds.size === 1 ? [...uniqueIds.values()][0] : undefined
}

/** 前程无忧（51job）定制寻聘驱动：支持人才望远镜（推荐）与人才搜索双模式、
 *  新手引导清理、职位核验、卡片解析、后台静默标签页简历读取与自动回收、滚动加载推进。 */
export class Job51SourcingDriver implements SourcingDriver {
  private readonly browser: SourcingBrowser
  private readonly evidence: Job51SearchEvidence
  private readonly names: string[]
  private readonly recommendation: boolean
  private readonly entry: string
  private listTabId?: number
  private listDocument?: string
  private detailTabId?: number
  private readonly prefetchedTabs = new Map<string, number>()
  private openedName?: string
  private openedSource?: string
  private detailGreetingAttempts = 0
  private listGreetingAttempts = 0
  private stalledAdvances = 0
  private stalledSignature?: string
  private cardView?: { page: any; cards: SourcingCard[] }
  private readonly resumeIndex = new Map<string, Job51ListEntry>()
  private networkAttached = false

  /** 前程无忧部分账号或单份简历不展示独立期望城市，统一允许把当前居住地视作期望城市。 */
  cityFilterPolicy(): CityFilterPolicy {
    return 'fallback_current_city'
  }

  constructor(private readonly context: SourcingDriverContext) {
    this.browser = new SourcingBrowser(context.broker, context.signal)
    this.evidence = new Job51SearchEvidence(context.broker)
    this.names = (context.job.platformJobs?.job51?.length ? context.job.platformJobs.job51.map(j => j.name) : [context.job.jobName || '']).map(normalized)
    this.recommendation = sourcingMode(context.job) === 'recommend'
    this.entry = this.recommendation ? job51Definition.sourcingEntry : job51Definition.sourcingSearchEntry ?? job51Definition.sourcingEntry
  }

  private page() {
    const page = this.browser.page()
    assertPlatformPageLogin(page, 'job51')
    if (!isSourcingEntry(page.url, this.entry) || page.isLoginPage) throw new SourcingHandoff('unsupported_source_page')
    return page
  }

  async recognizes() {
    if (!this.context.broker.tools.some(t => t.name === 'browser_inspect_element')) return false
    const page = this.context.broker.currentPage()
    return (isSourcingEntry(page?.url, this.entry) || (this.hasOpenResume() && isDetailPage(page))) && !page?.isLoginPage
  }

  hasOpenResume(name?: string) {
    return this.detailTabId !== undefined && (!name || this.openedName === name)
  }

  private async dismissGuideOverlay() {
    const page = this.page()
    const guide = page.items.find((i: any) => readable(i) && /^(?:知道了|我知道了)$/.test(normalized(i.name)))
    if (guide) {
      await this.browser.click(guide.ref)
      await delay(400, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
    }
  }

  private async controls() {
    const page = this.page()
    await this.evidence.scan(page, this.names, this.context.job.searchFilters ?? {}, this.context.signal)
    return page.items.flatMap((item: any) => {
      const control = this.evidence.control(page, item.ref)
      return control ? [{ ...control, ref: item.ref, name: normalized(control.kind === 'filter' ? item.value || item.name : item.name) }] : []
    }) as { ref: string; name: string; kind: string; field?: string; active: boolean; selected: boolean; expanded: boolean }[]
  }

  private matchesPositionName(name: string) {
    const target = compact(name)
    return this.names.some(expected => compact(expected) === target)
  }

  private async positionProof(controls: Awaited<ReturnType<Job51SourcingDriver['controls']>>) {
    const page = this.page()
    const matched = controls.filter(c => c.kind === 'position' && c.selected && this.matchesPositionName(c.name))
    const top = requireSingle(matched, 'position_not_selected')
    const position = this.evidence.position(page, {
      jobId: this.context.job.jobId,
      jobName: this.context.job.jobName,
      platformJobs: this.context.job.platformJobs?.job51,
    }, { ref: top.ref })
    if (!position?.ok) throw new SourcingHandoff('position_unverified')
    return { tabId: page.tabId, snapshotId: page.snapshotId, mode: 'position' as const, ref: top.ref, quote: top.name }
  }

  private async syncResumeIndex(tabId: number) {
    if (!this.context.readNetworkJson) return
    const responses = await this.context.readNetworkJson(tabId, /ehirej\.51job\.com\/resume\/.*(?:recommend_resume_list|search.*list|resume_list)/i).catch(() => [])
    this.networkAttached = true
    for (const resp of responses) {
      for (const entry of extractJob51ListEntries(resp.data)) {
        this.resumeIndex.set(entry.resumeId, entry)
      }
    }
  }

  async prepareSearch(): Promise<SearchConfirmation> {
    const initial = this.page()
    if (!this.networkAttached && this.context.readNetworkJson) {
      await this.syncResumeIndex(initial.tabId)
      // 若复用的是任务启动前已加载的旧推荐页，刷新一次即可捕获列表接口的 resumeId，后续全程后台打开不切屏
      if (this.recommendation && !this.resumeIndex.size) {
        await this.browser.execute('browser_navigate', { tabId: initial.tabId, url: this.entry, purpose: 'navigation' }).catch(() => undefined)
        await delay(1200, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', true)
      }
    }
    // 51job SPA 冷加载时职位栏可能晚于顶层文档出现，有界等待职位控件渲染完成
    for (const ms of [0, 400, 800, 1400, 2000, 2600]) {
      if (ms) {
        await delay(ms, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', true)
      } else if (this.page().format !== 'dom') {
        await this.browser.snapshot('dom', true)
      }
      if ((await this.controls()).some(c => c.kind === 'position')) break
    }
    await this.dismissGuideOverlay()
    let positionReady = false
    for (let step = 0; step < 5; step++) {
      const controls = await this.controls()
      const selected = controls.filter(c => c.kind === 'position' && c.selected && this.matchesPositionName(c.name))
      if (selected.length === 1) { positionReady = true; break }

      if (this.recommendation) {
        const tabs = controls.filter(c => c.kind === 'position' && c.active && this.matchesPositionName(c.name))
        if (tabs.length === 1) {
          await this.browser.click(tabs[0]!.ref)
          await delay(800, undefined, { signal: this.context.signal })
          await this.browser.snapshot('dom', true)
          continue
        }
        throw new SourcingHandoff('recommendation_position_not_found')
      }

      // 搜索页：点击当前职位 tag 打开职位下拉，选择对应职位
      const options = controls.filter(c => c.kind === 'job_option' && c.active
        && this.names.some(n => compact(c.name) === compact(n) || compact(c.name).startsWith(compact(n))))
      if (options.length) {
        await this.browser.click(requireSingle(options, 'job_choices_ambiguous').ref)
        await delay(600, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', true)
        continue
      }
      const trigger = controls.find(c => c.kind === 'position' && c.active)
      if (!trigger) throw new SourcingHandoff('job_trigger_unknown')
      await this.browser.click(trigger.ref)
      await delay(600, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
    }
    if (!positionReady) throw new SourcingHandoff('job_selection_did_not_converge')

    // 搜索页需要点击「搜索」触发结果列表加载
    if (!this.recommendation) {
      const controls = await this.controls()
      const searchBtn = controls.find(c => c.kind === 'search' && c.active)
      if (searchBtn) {
        await this.browser.click(searchBtn.ref)
        await delay(1500, undefined, { signal: this.context.signal })
        await this.browser.snapshot('dom', true)
        await this.dismissGuideOverlay()
      }
    }

    const page = this.page()
    await this.syncResumeIndex(page.tabId)
    this.listTabId = page.tabId
    this.listDocument = page.documentId
    const proof = await this.positionProof(await this.controls())
    return { ...proof, filters: [] }
  }

  private async visibleCards(page: any): Promise<SourcingCard[]> {
    if (page.dialogs?.length) throw new SourcingHandoff('list_has_dialog')
    if (this.listDocument && page.documentId !== this.listDocument) throw new SourcingHandoff('list_document_changed')
    const result: SourcingCard[] = []
    const labels = new Set([...greetingLabels('job51'), ...completedGreetingLabels])
    const byRef = new Map<string, any>((page.items ?? []).map((i: any) => [i.ref, i]))

    for (const item of page.items.filter((i: any) => inViewport(i, page) && i.role === 'button' && labels.has(normalized(i.name)))) {
      // 向上查找卡片容器 section（51job 每张卡片为 section.e）
      let cardNode: any
      const visited = new Set<string>()
      for (let ref = item.parentRef; ref && !visited.has(ref);) {
        visited.add(ref)
        const node = byRef.get(ref)
        if (!node) break
        const nodeText = normalized(node.name)
        if (node.role === 'section' && nodeText.length >= 40 && nodeText.length <= 2400 && [...nodeText.matchAll(/\d{2}\s*岁/g)].length === 1) {
          cardNode = node
          break
        }
        ref = node.parentRef
      }
      if (!cardNode || !readable(cardNode)) continue
      const text = normalized(cardNode.name || item.context?.text)
      const name = job51NameOf(text)
      if (!name || text.length < 40 || [...text.matchAll(/\d{2}\s*岁/g)].length !== 1) continue

      const evidenceRefs = [cardNode.ref]
      assertCandidateQuote(page, { ref: item.ref, name, evidenceRefs })
      const canonical = job51CandidateTextIdentity(text).canonical
      const sourceId = hash({ platform: 'job51', identity: canonical || text })
      if (result.some(r => r.sourceId === sourceId)) continue
      result.push({ sourceId, name, text, ref: item.ref, openRef: cardNode.ref, evidenceRefs })
      if (result.length >= 30) break
    }
    return result
  }

  async cards(options?: { refresh?: boolean }) {
    if (options?.refresh === false) {
      const current = this.page()
      if (this.cardView && this.cardView.page === current) return this.cardView.cards
      if (current.format === 'dom') {
        const cards = await this.visibleCards(current)
        if (cards.length || this.hasEnd(current)) {
          this.cardView = { page: current, cards }
          return cards
        }
      }
    }
    await this.browser.snapshot('dom', true)
    await this.dismissGuideOverlay()
    const labels = new Set([...greetingLabels('job51'), ...completedGreetingLabels])
    for (const ms of [300, 600, 1000, 1600, 2400, 3000]) {
      const page = this.page()
      if (page.dialogs?.length || this.hasEnd(page)
        || page.items.some((i: any) => readable(i) && i.role === 'button' && labels.has(normalized(i.name)))) break
      await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
    }
    const page = this.page()
    await this.syncResumeIndex(page.tabId)
    const cards = await this.visibleCards(page)
    if (cards.length || this.hasEnd(page)) {
      this.cardView = { page, cards }
      return cards
    }
    await this.browser.snapshot('dom', false)
    const fullPage = this.page()
    const full = await this.visibleCards(fullPage)
    this.cardView = { page: fullPage, cards: full }
    return full
  }

  private async listTabs(): Promise<{ tabId: number; url: string; title?: string }[]> {
    const value: any = await this.browser.execute('browser_list_tabs', {})
    const tabs = Array.isArray(value) ? value : value?.tabs ?? []
    return tabs.map((t: any) => ({ tabId: Number(t.tabId ?? t.id), url: String(t.url ?? ''), title: t.title }))
  }

  private buildDetailUrl(matched: Job51ListEntry) {
    const params = new URLSearchParams({
      resumeId: matched.resumeId,
      fromModule: this.recommendation ? 'talentRecommend' : 'talentSearch',
    })
    if (matched.requestId) params.set('requestId', matched.requestId)
    const linkedJobs = this.context.job.platformJobs?.job51 ?? []
    if (linkedJobs.length === 1 && linkedJobs[0]?.id) params.set('jobId', linkedJobs[0].id)
    return `https://ehire.51job.com/Revision/talent/resume/detail?${params.toString()}`
  }

  private async readDetailSnapshot(tabId: number, name: string) {
    for (const ms of [0, 300, 600, 1200, 2000]) {
      if (ms) await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.execute('browser_snapshot', { tabId, format: 'dom', viewportOnly: false })
      const page = this.browser.page()
      assertPlatformPageLogin(page, 'job51')
      if (!isDetailPage(page)) continue
      const text = String(page.text ?? '')
      if (!normalized(text).includes(normalized(name))) continue
      if (!/(?:工作经历|工作经验|项目经历|项目经验|教育经历)[\s\S]{12,}/.test(text)) continue
      const body = extractJob51ResumeBody(text, name)
      const resumeText = body.slice(0, 30000)
      cacheJob51Resume(this.context.broker, page, name, resumeText, body.length > 30000)
      return { page, text: resumeText }
    }
    return undefined
  }

  /** 串行预读同批已过初筛的后台详情页正文并保留标签页，供并发评分后逐一复用，不重复打开网页。 */
  async prefetchDetails(cards: readonly SourcingCard[], beforeOpen: (card: SourcingCard) => Promise<void>) {
    if (!this.context.openBackgroundTab) return []
    const listTabId = this.listTabId ?? this.browser.page().tabId
    const results: { sourceId: string; name: string; tabId: number; text: string }[] = []
    try {
      await this.syncResumeIndex(listTabId)
      for (const card of cards) {
        this.context.signal.throwIfAborted()
        if (this.prefetchedTabs.has(card.sourceId)) continue
        const matched = matchJob51ResumeEntry(card, [...this.resumeIndex.values()])
        if (!matched) continue
        await beforeOpen(card)
        const tabId = await this.context.openBackgroundTab(this.buildDetailUrl(matched))
        if (!tabId) continue
        this.prefetchedTabs.set(card.sourceId, tabId)
        const loaded = await this.readDetailSnapshot(tabId, card.name)
        if (!loaded) {
          this.prefetchedTabs.delete(card.sourceId)
          await this.context.closeTab?.(tabId).catch(() => undefined)
          continue
        }
        results.push({ sourceId: card.sourceId, name: card.name, tabId, text: loaded.text })
      }
      return results
    } finally {
      if (listTabId !== undefined) {
        await this.browser.execute('browser_snapshot', { tabId: listTabId, format: 'dom', viewportOnly: true }).catch(() => undefined)
      }
    }
  }

  async releasePrefetched() {
    const tabIds = [...this.prefetchedTabs.values()]
    this.prefetchedTabs.clear()
    for (const tabId of tabIds) {
      if (tabId !== this.detailTabId && tabId !== this.listTabId) {
        await this.context.closeTab?.(tabId).catch(() => undefined)
      }
    }
  }

  async open(card: SourcingCard): Promise<ResumeLocator> {
    const prefetchedTabId = this.prefetchedTabs.get(card.sourceId)
    if (prefetchedTabId !== undefined) {
      this.prefetchedTabs.delete(card.sourceId)
      this.openedSource = card.sourceId
      this.openedName = card.name
      this.detailTabId = prefetchedTabId
      this.detailGreetingAttempts = 0
      this.listGreetingAttempts = 0
      return this.resume(card.name)
    }
    const page = this.page()
    assertCandidateQuote(page, { ref: card.ref, name: card.name, evidenceRefs: card.evidenceRefs })
    this.listTabId = page.tabId
    this.listDocument = page.documentId
    this.openedSource = card.sourceId
    this.openedName = card.name
    this.detailTabId = undefined
    this.detailGreetingAttempts = 0
    this.listGreetingAttempts = 0

    // 优先使用从列表接口捕获的 resumeId，通过宿主后台打开（active: false），彻底避免 window.open 抢焦点切屏
    await this.syncResumeIndex(page.tabId)
    const matched = matchJob51ResumeEntry(card, [...this.resumeIndex.values()])
    if (matched && this.context.openBackgroundTab) {
      const tabId = await this.context.openBackgroundTab(this.buildDetailUrl(matched))
      if (tabId) {
        this.detailTabId = tabId
        return this.resume(card.name)
      }
    }

    // 兜底：未捕获到 resumeId 时回退到点击卡片打开
    const beforeIds = new Set((await this.listTabs()).map(t => t.tabId))
    await this.context.broker.inspectRefs(page, [card.openRef], this.context.signal, true, true)
    await this.browser.click(card.openRef)

    for (const ms of [300, 500, 800, 1200, 1800]) {
      await delay(ms, undefined, { signal: this.context.signal })
      const tabs = await this.listTabs()
      const opened = tabs.find(t => !beforeIds.has(t.tabId) && isDetailPage(t))
      if (opened) {
        this.detailTabId = opened.tabId
        return this.resume(card.name)
      }
    }
    throw new SourcingHandoff('candidate_detail_tab_missing')
  }

  async resume(name: string): Promise<ResumeLocator> {
    if (this.detailTabId === undefined) throw new SourcingHandoff('candidate_detail_unknown')
    for (const ms of [0, 300, 600, 1200, 2000]) {
      if (ms) await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.execute('browser_snapshot', { tabId: this.detailTabId, format: 'dom', viewportOnly: false })
      const page = this.browser.page()
      assertPlatformPageLogin(page, 'job51')
      if (!isDetailPage(page)) continue
      const text = String(page.text ?? '')
      if (!normalized(text).includes(normalized(name))) continue
      if (!/(?:工作经历|工作经验|项目经历|项目经验|教育经历)[\s\S]{12,}/.test(text)) continue
      const root = page.items.find((i: any) => readable(i) && normalized(i.name).includes(normalized(name)))
        ?? page.items.find((i: any) => readable(i))
      if (!root) throw new SourcingHandoff('detail_identity_unverified')
      return { tabId: page.tabId, snapshotId: page.snapshotId, identityRef: root.ref, resumeRefs: [root.ref] }
    }
    throw new SourcingHandoff('candidate_detail_unknown')
  }

  async returnToList(): Promise<SearchConfirmation | void> {
    const closing = this.detailTabId
    this.detailTabId = undefined
    this.openedName = undefined
    if (closing !== undefined && closing !== this.listTabId && this.context.closeTab) {
      await this.context.closeTab(closing).catch(() => undefined)
    }
    if (this.listTabId !== undefined) {
      await this.browser.execute('browser_snapshot', { tabId: this.listTabId, format: 'dom', viewportOnly: true })
    }
    const page = this.page()
    if (this.listDocument && page.documentId === this.listDocument) return
    this.listDocument = page.documentId
    const proof = await this.positionProof(await this.controls())
    return { ...proof, filters: [] }
  }

  private hasEnd(page: any) {
    return (page.items ?? []).some((i: any) => inViewport(i, page)
      && /^(?:没有更多|暂无.*(?:人才|简历|结果)|没有符合|已经到底|已加载全部)/.test(normalized(i.name)))
  }

  async advance() {
    const cards = await this.cards({ refresh: false })
    const page = this.page()
    const ends = page.items.filter((i: any) => inViewport(i, page)
      && /^(?:没有更多|暂无.*(?:人才|简历|结果)|没有符合|已经到底|已加载全部)/.test(normalized(i.name)))
    if (ends.length === 1) {
      return { exhaustion: { tabId: page.tabId, snapshotId: page.snapshotId, ref: ends[0].ref, quote: normalized(ends[0].name).slice(0, 300) } }
    }
    const signature = hash(cards.map(c => c.sourceId).sort())
    if (signature !== this.stalledSignature) this.stalledAdvances = 0
    if (this.stalledAdvances >= 2) throw new SourcingHandoff('list_no_progress')

    const anchor = [...cards].reverse().map(c => page.items.find((i: any) => i.ref === c.openRef)).find(i => i && inViewport(i, page))
    if (!anchor) throw new SourcingHandoff('candidate_scroll_anchor_unverified')
    const scrollRatio = this.stalledAdvances ? randomInt(72, 89) / 100 : randomInt(45, 66) / 100
    await this.browser.execute('browser_scroll', {
      ...this.browser.locator(anchor.ref),
      deltaY: Math.min(900, Math.max(160, Math.floor(Number(page.viewport?.height ?? 600) * scrollRatio))),
      purpose: 'navigation',
    })
    for (const ms of [0, 150, 350, 700]) {
      if (ms) await delay(ms, undefined, { signal: this.context.signal })
      await this.browser.snapshot('dom', true)
      const fresh = await this.cards({ refresh: false })
      if (this.hasEnd(this.page()) || hash(fresh.map(c => c.sourceId).sort()) !== signature) {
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
    // 优先在当前已打开的独立简历详情页直接点击「立即Hi聊」，避免返回列表后因「过滤我已看」刷新导致元素消失；
    // 但在点击前必须先核验 DOM 可见性与有效尺寸，且若详情页点击已失败过一次则立即回退到原列表页卡片点击，避免死循环。
    if (this.detailTabId !== undefined && this.detailGreetingAttempts === 0) {
      await this.browser.execute('browser_snapshot', { tabId: this.detailTabId, format: 'dom', viewportOnly: false })
      const detail = this.browser.page()
      if (isDetailPage(detail) && normalized(detail.text).includes(normalized(name))) {
        const labels = greetingLabels('job51')
        const hasPositiveBounds = (item: any) => !item?.bounds || (Number(item.bounds.width) > 0 && Number(item.bounds.height) > 0)
        const clickable = (item: any) => readable(item) && !statesOf(item).some(s => ['occluded', 'disabled'].includes(s)) && hasPositiveBounds(item)
        const rawMatches = (detail.items ?? []).filter((i: any) => clickable(i) && labels.has(normalized(i.name)))
        const byRef = new Map<string, any>((detail.items ?? []).map((i: any) => [i.ref, i]))
        const hasAncestorIn = (item: any, set: Set<string>) => {
          const seen = new Set<string>()
          for (let ref = item.parentRef; ref && !seen.has(ref);) {
            if (set.has(ref)) return true
            seen.add(ref)
            ref = byRef.get(ref)?.parentRef
          }
          return false
        }
        const matchSet = new Set<string>(rawMatches.map((i: any) => i.ref))
        const hasDescendantIn = (item: any) => rawMatches.some((other: any) => {
          if (other.ref === item.ref) return false
          const seen = new Set<string>()
          for (let ref = other.parentRef; ref && !seen.has(ref);) {
            if (ref === item.ref) return true
            seen.add(ref)
            ref = byRef.get(ref)?.parentRef
          }
          return false
        })
        const isButton = (i: any) => i.role === 'button' || String(i.tagName ?? '').toLowerCase() === 'button'
        // 优先选择真实的 <button> 或最内层可点击叶子，避免选中外层包裹 div 导致命中检查报 ELEMENT_OCCLUDED
        const candidates = [...rawMatches].sort((a: any, b: any) => {
          const score = (i: any) => (inViewport(i, detail) ? 8 : 0) + (isButton(i) ? 4 : 0) + (!hasDescendantIn(i) ? 2 : 0) + (!hasAncestorIn(i, matchSet) ? 1 : 0)
          return score(b) - score(a)
        })
        let target: any
        for (const candidate of candidates) {
          try {
            await this.context.broker.inspectRefs(detail, [candidate.ref], this.context.signal, true, true)
            const info = this.context.broker.getInspection(detail, candidate.ref)
            const el = info?.element
            const css = el?.css
            if (el?.visible === false || css?.display === 'none' || css?.visibility === 'hidden' || css?.pointerEvents === 'none') continue
            target = candidate
            break
          } catch { /* 该候选节点不可检查或已失效，继续检查下一个 */ }
        }
        const identity = (detail.items ?? []).find((i: any) => readable(i) && normalized(i.name).includes(normalized(name)))
          ?? (detail.items ?? []).find((i: any) => readable(i))
        if (target && identity) {
          this.detailGreetingAttempts++
          return {
            tabId: detail.tabId,
            snapshotId: detail.snapshotId,
            candidateKey,
            ref: target.ref,
            identityRef: identity.ref,
            evidenceRefs: [],
            position: { ref: identity.ref },
          }
        }
      }
    }

    // 兜底：若详情页无可用招呼按钮，再回到原列表页从同一候选人卡片内发起单人「立即Hi聊」
    await this.returnToList()
    let cards = await this.cards()
    let card = requireSingle(cards.filter(c => c.sourceId === this.openedSource && (c.name === name || normalized(c.text).includes(normalized(name)))), 'greeting_card_ambiguous')
    // 若列表卡片首次点击因悬停重渲染导致 ELEMENT_NOT_FOUND，先 hover 触发卡片重渲染并等待稳定后再取新快照
    if (this.listGreetingAttempts > 0) {
      await this.browser.execute('browser_hover', { ...this.browser.locator(card.ref), purpose: 'navigation' }).catch(() => undefined)
      await delay(250, undefined, { signal: this.context.signal })
      cards = await this.cards()
      card = requireSingle(cards.filter(c => c.sourceId === this.openedSource && (c.name === name || normalized(c.text).includes(normalized(name)))), 'greeting_card_ambiguous')
    }
    this.listGreetingAttempts++
    const page = this.page()
    const target = requireSingle<any>(page.items.filter((i: any) => i.ref === card.ref && greetingLabels('job51').has(normalized(i.name))), 'greeting_target_missing')
    const position = await this.positionProof(await this.controls())
    return {
      tabId: page.tabId,
      snapshotId: page.snapshotId,
      candidateKey,
      ref: target.ref,
      identityRef: card.ref,
      evidenceRefs: card.evidenceRefs,
      position: { ref: position.ref, quote: position.quote },
    }
  }
}

export { job51ResumeIdFromUrl }
