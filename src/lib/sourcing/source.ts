import { setTimeout as delay } from 'node:timers/promises'
import type { SourcingJob } from '../../shared/sourcing.js'
import type { RecruitmentPlatform } from '../platforms/types.js'
import type { AgentBrowserCall } from '../agent-browser-tools.js'
import type { AgentBrowserTools } from '../agent-browser-tools.js'
import type { BrowserAgentSeed } from '../browser-agent.js'
import { normalized } from '../page-actions.js'
import { assertPlatformPageLogin, isPlatformLoginRequired, isPlatformRiskControl } from '../platform-login.js'
import type { Platform } from '../../shared/workbench.js'

export const sourcingMode = (job: Pick<SourcingJob, 'sourceMode'>) => job.sourceMode ?? 'recommend'
export function sourcingEntry(platform: RecruitmentPlatform, job: Pick<SourcingJob, 'sourceMode'>) {
  if (sourcingMode(job) === 'recommend') return platform.sourcingEntry
  if (!platform.sourcingSearchEntry) throw new Error('SOURCING_SEARCH_UNSUPPORTED: 当前平台尚未适配主动搜索，请使用人才推荐寻聘')
  return platform.sourcingSearchEntry
}
export function isSourcingEntry(url: unknown, entry: string): boolean {
  try {
    const actual = new URL(String(url)), expected = new URL(entry)
    return actual.origin === expected.origin && actual.pathname.replace(/\/$/, '') === expected.pathname.replace(/\/$/, '')
      && [...expected.searchParams].every(([key, value]) => actual.searchParams.get(key) === value)
  } catch { return false }
}
/** 别名识别同一推荐来源内的 iframe 文档，启动入口仍使用外层页面。 */
export function isSourcingDocument(url: unknown, entry: string, aliases: readonly string[] = []): boolean {
  return [entry, ...aliases].some(candidate => isSourcingEntry(url, candidate))
}
export function assertRecommendationPage(page: any, entry: string, aliases: readonly string[] = []) {
  if (!isSourcingDocument(page?.url, entry, aliases) || page?.isLoginPage) throw new Error('SOURCING_RECOMMENDATION_REQUIRED: 请进入人才推荐页并核对目标职位；本轮不会自动转到人才搜索')
}
/** Only the channel's first attempt loads the canonical outer URL. Never choose
 * between ambiguous tabs or reuse a snapshot from before navigation. */
export async function bootstrapSourcing(broker: AgentBrowserTools, entry: string, recommendation: boolean, signal: AbortSignal, aliases: readonly string[] = [], platform?: Platform, beforeLoad?: (tabId: number) => Promise<void>): Promise<BrowserAgentSeed[]> {
  const seeds = await broker.bootstrap(undefined, signal, entry)
  const page = broker.currentPage()
  assertPlatformPageLogin(page, platform)
  const listed = seeds.find(seed => seed.name === 'browser_list_tabs')?.value as any
  const tabs: any[] = Array.isArray(listed) ? listed : listed?.tabs ?? []
  const sameOrigin = (url: string) => {
    try { return new URL(url).origin === new URL(entry).origin } catch { return false }
  }
  const existing = page && sameOrigin(page.tabUrl || page.url)
  const reload = existing && (page.tabUrl || page.url) === entry && broker.tools.some(t => t.name === 'browser_history')
  const name = !existing ? 'browser_open_tab' : reload ? 'browser_history' : 'browser_navigate'
  const args = !existing ? { url: entry, purpose: 'navigation' }
    : reload ? { tabId: page.tabId, action: 'reload', purpose: 'navigation' }
    : { tabId: page.tabId, url: entry, purpose: 'navigation' }
  const tool = broker.tools.find(tool => tool.name === name)
  if (!tool) return seeds
  if (existing) await beforeLoad?.(page.tabId)
  signal.throwIfAborted()
  let value: any
  try {
    value = await tool.execute(args, signal)
  } catch (error) {
    // 猎聘等重 SPA 入口冷加载经常超过扩展 20s 导航超时，但标签页本身仍在继续加载。
    // 这里只做有界的只读快照观察，绝不重发导航；一旦到达目标入口即无缝继续。
    const isTimeout = /TIMEOUT/i.test(String(error))
    const snapshotTool = broker.tools.find(t => t.name === 'browser_snapshot')
    const listTool = broker.tools.find(t => t.name === 'browser_list_tabs')
    if (!isTimeout || !snapshotTool) throw error
    const priorTabs = new Set(tabs.map(t => t.tabId ?? t.id))
    const deadline = Date.now() + 30000
    let targetTabId: number | undefined = typeof args.tabId === 'number' ? args.tabId : undefined
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      await delay(2000, undefined, { signal })
      if (!targetTabId && listTool) {
        try {
          const listed: any = await listTool.execute({}, signal)
          const tabs = Array.isArray(listed) ? listed : listed?.tabs ?? []
          const matches = tabs.filter((t: any) => isSourcingEntry(t.url, entry) && !priorTabs.has(t.tabId ?? t.id))
          const match = matches.length === 1 ? matches[0] : undefined
          if (match) targetTabId = match.tabId ?? match.id
        } catch (listErr) {
          signal.throwIfAborted()
          if (isPlatformLoginRequired(listErr) || isPlatformRiskControl(listErr)) throw listErr
        }
      }
      if (!targetTabId) continue
      try {
        const snap: any = await snapshotTool.execute({ tabId: targetTabId, viewportOnly: true }, signal)
        const current = broker.currentPage()
        assertPlatformPageLogin(current ?? snap, platform)
        const url = current?.url ?? snap?.url
        const ready = (current?.readyState ?? snap?.readyState) !== 'loading'
        if (isSourcingEntry(url, entry) && ready) {
          value = { tabId: targetTabId, snapshot: snap, recoveredFromTimeout: true }
          break
        }
      } catch (snapErr) {
        signal.throwIfAborted()
        if (isPlatformLoginRequired(snapErr) || isPlatformRiskControl(snapErr)) throw snapErr
      }
    }
    if (!value) throw error
  }
  assertPlatformPageLogin(value?.output ?? value, platform)
  assertPlatformPageLogin(value?.snapshot ?? value?.output?.snapshot, platform)
  assertPlatformPageLogin(broker.currentPage(), platform)
  const listSeeds = seeds.filter(seed => seed.name === 'browser_list_tabs')
  const loaded = { name: tool.name, args, value }
  const tabId = args.tabId ?? value?.tabId ?? value?.output?.tabId ?? value?.snapshot?.tabId
  if (!Number.isInteger(tabId)) return [...listSeeds, loaded]
  if (!existing) await beforeLoad?.(tabId)
  const fresh = await waitForSourcingEntry(broker, tabId, entry, recommendation, signal, aliases, platform, page)
  return [...listSeeds, fresh ?? loaded]
}

/** The browser load event may precede the first render of the SPA. Only read
 * while it settles. The platform drivers still verify the job and filters. */
export async function waitForSourcingEntry(broker: AgentBrowserTools, tabId: number, entry: string, recommendation: boolean,
  signal: AbortSignal, aliases: readonly string[], platform?: Platform, previous?: any): Promise<BrowserAgentSeed | undefined> {
  const snapshot = broker.tools.find(t => t.name === 'browser_snapshot')
  if (!snapshot) return
  let fresh: BrowserAgentSeed | undefined
  for (const ms of [0, 250, 500, 900, 1500, 2500]) {
    if (ms) {
      await delay(ms, undefined, { signal })
      const args = { tabId }
      fresh = { name: snapshot.name, args, value: await snapshot.execute(args, signal) }
    }
    const current = broker.currentPage()
    assertPlatformPageLogin(current, platform)
    if (!current || current === previous || current.tabId !== tabId || current.readyState === 'loading'
      || !isSourcingDocument(current.url, entry, aliases)) continue
    if (current.dialogs?.length) return fresh
    // BOSS and 51job already wait for the frame and position controls in their drivers.
    if (platform !== 'liepin') return fresh
    if (current.items?.some((item: any) => recommendation ? item.role === 'tab'
      : ['combobox', 'searchbox', 'textbox'].includes(item.role) || item.name === '搜索')) return fresh
    if (ms === 2500 && current.items?.length) return fresh
  }
  throw new Error('SOURCING_ENTRY_NOT_READY: 寻聘入口未加载完成，请检查页面后重试')
}
/** Check the observed destination before dispatch, including AI recovery. A
 * fallback changes navigation ownership, never the authorized source. */
export function assertRecommendationNavigation(call: AgentBrowserCall, page: any, entry: string, frameEntries: readonly string[] = []) {
  if (call.readOnly) return
  const target = page?.items?.find((item: any) => item.ref === call.args.ref)
  const destination = call.name === 'browser_open_tab' || call.name === 'browser_navigate' ? call.args.url : target?.href
  if (destination) {
    let url: URL | undefined
    try { url = new URL(destination, page?.url ?? entry) } catch { /* Generic URL policy reports malformed URLs. */ }
    if (url && frameEntries.some(frame => isSourcingEntry(url!.href, frame))) {
      throw new Error('SOURCING_FRAME_NAVIGATION_FORBIDDEN: 请在原推荐页内读取 iframe，不能将推荐文档单独打开到顶层')
    }
    if (url && /(?:^|\/)(?:search|talent-search|resume-search)(?:\/|$)/i.test(url.pathname)) {
      throw new Error('SOURCING_RECOMMENDATION_REQUIRED: 本轮仅从人才推荐寻聘，禁止跳转人才搜索')
    }
  }
  const label = normalized(target?.name)
  if (/^(?:人才搜索|搜索人才|搜人才|搜索简历|搜简历)$/.test(label)
    || call.name === 'browser_type' && /关键词|关键字|搜索人才|搜人才|人才搜索/.test(normalized([target?.name, target?.placeholder].join(' ')))) {
    throw new Error('SOURCING_RECOMMENDATION_REQUIRED: 请选择推荐页的招聘职位，不进行关键词搜人才')
  }
}
