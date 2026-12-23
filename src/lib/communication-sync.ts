import { LiveList } from './live-list.js'
import { setTimeout as delay } from 'node:timers/promises'
import { AgentBrowserTools, type AgentBrowserCall } from './agent-browser-tools.js'
import { normalized, recoverablePageError, statesOf } from './page-actions.js'
import { hash, type Store } from './store.js'
import { platformDefinition } from './platforms/catalog.js'
import { candidateContactKeys, candidateResumeReceipt, readCandidateContacts, saveCandidateContact } from './candidate-contact.js'
import { PLATFORMS, type Platform } from '../shared/workbench.js'
import type { SourcingCandidate, CommunicationSyncResult } from '../shared/sourcing.js'
import { assertPlatformPageLogin, isPlatformLoginRequired, platformPageNeedsLogin } from './platform-login.js'
import { assistSyncPageNavigation, type SyncPageAssistant } from './sync-page-assistant.js'

const receivedText = /^(?:已收到(?:对方)?简历|已接收简历|已交换简历|对方已(?:发送|发来)简历|收到(?:了)?(?:对方的)?简历)$/
const greetedText = /^(?:已打招呼|已沟通|继续沟通)$/
const recoverableSyncInteraction = (error: unknown) =>
  recoverablePageError(error) && !/OUTCOME_UNKNOWN|RESULT_UNKNOWN/.test(String(error))
const unreadable = (item: any) => statesOf(item).some(state => ['hidden', 'invisible', 'blocked_by_dialog'].includes(state))
const readable = (item: any) => item?.ref && !unreadable(item)
const emptyText = /暂无(?:数据|简历|沟通|联系人)|没有(?:收到的简历|更多|符合)|暂时没有|已经到底|已到底|全部加载完/
const profilePath = /\/(?:resume|geek|candidate|profile)(?:[/.]|$)/i
const fields = new Map([
  ['resumeid', 'resume'], ['resid', 'resume'], ['resumeno', 'resume'], ['encoderesid', 'resume'],
  ['userid', 'resume'], ['cuserid', 'resume'], ['candidateid', 'resume'],
  ['geekid', 'geek'], ['encryptgeekid', 'geek'], ['encgeekid', 'geek'], ['encryptuid', 'geek'],
])
const urlFields = new Map([
  ['resumeid', 'resume'], ['resid', 'resume'], ['resumeno', 'resume'],
  ['geekid', 'geek'], ['encryptgeekid', 'geek'], ['encgeekid', 'geek'], ['encryptuid', 'geek'],
])
const fieldKey = (key: string) => urlFields.get(key.replace(/[_-]/g, '').toLowerCase())
const networkFieldKey = (key: string) => fields.get(key.replace(/[_-]/g, '').toLowerCase())
const recordSignalKey = /(?:name|resume|chat|im|msg|age|work|degree|school|company|deliver|apply|job|time|active|expect|salary)/i
const validId = (value: string) => /^[A-Za-z0-9_~-]{4,180}$/.test(value)
const personRow = (item: any) => ['article', 'listitem', 'row', 'li'].includes(item.role)
const recordText = (item: any) => normalized(item.context?.text || item.name)

/** Identity comes from explicitly named business fields or an observed profile
 * URL. A DOM widget ID and a display name never identify a platform person. */
export function communicationIdentityTokens(platform: Platform, value: { href?: string; platformIdentity?: SourcingCandidate['platformIdentity'] }, pageUrl: string) {
  const tokens: string[] = []
  if (value.platformIdentity) tokens.push(`${value.platformIdentity.kind}:${value.platformIdentity.id}`)
  if (value.href) try {
    const url = new URL(value.href, pageUrl)
    if (!(PLATFORMS[platform].origins as readonly string[]).includes(url.origin)) return tokens
    if (profilePath.test(url.pathname) && !/\/(?:apply|list|search|recommend)\/?$/.test(url.pathname)) {
      url.hash = ''; tokens.push(`url:${url.href}`)
      for (const [key, id] of url.searchParams) if (fieldKey(key) && validId(id)) tokens.push(`${fieldKey(key)}:${id}`)
    }
  } catch { /* No observed profile identity. */ }
  return [...new Set(tokens)]
}

function within(page: any, item: any, ancestor: any) {
  const seen = new Set<string>()
  for (let node = item; node && !seen.has(node.ref); node = page.items.find((row: any) => row.ref === node.parentRef)) {
    if (node.ref === ancestor.ref) return true
    seen.add(node.ref)
  }
  return false
}
function cardScope(page: any, item: any) {
  const seen = new Set<string>(), candidates: any[] = []
  for (let node = item; node && !seen.has(node.ref); node = page.items.find((row: any) => row.ref === node.parentRef)) {
    if (['main', 'section', 'navigation', 'body', 'RootWebArea', 'dialog'].includes(node.role)) break
    seen.add(node.ref); candidates.push(node)
  }
  const row = candidates.find(personRow)
  if (row) return row
  // Button context can repeat the whole card. Choose the outermost single-
  // person container, not each nested footer button as an independent person.
  return candidates.filter(node => [...recordText(node).matchAll(/\d{2}\s*岁/g)].length === 1).at(-1)
    ?? candidates.find(node => node.context?.text && normalized(node.context.text).length < 2400) ?? item
}
export function communicationScope(page: any, platform: Platform): 'chat' | 'received_list' | undefined {
  try {
    const url = new URL(page.url)
    if (!(PLATFORMS[platform].origins as readonly string[]).includes(url.origin) || page.isLoginPage || page.dialogs?.length) return
    // 页面语义由平台自己声明；通用流程不按平台名判断路径。
    return platformDefinition(platform).communication?.scope(page)
  } catch { /* Unsupported source. */ }
}

export interface CommunicationObservation {
  identityTokens: string[]; greeted: boolean; resumeReceived: boolean
  source: 'chat' | 'received_list'; ref: string
}
/** Same-page card ownership binds each status to its profile evidence. */
export async function readCommunicationObservations(platform: Platform, page: any, broker: AgentBrowserTools,
  targets: SourcingCandidate[], signal: AbortSignal, listEvidence?: 'greeted' | 'resume_received'): Promise<CommunicationObservation[]> {
  const communication = platformDefinition(platform).communication
  const source = communicationScope(page, platform)
  if (!source) return []
  const seeds = page.items.filter((item: any) => readable(item) && !item.dialogRef && (
    item.href && communicationIdentityTokens(platform, item, page.url).some(token => !token.startsWith('url:') || targets.some(target => target.profileUrl && token === `url:${target.profileUrl}`))
    || targets.some(target => normalized(item.name) === normalized(target.name))
    || communication?.recordSeed?.(item)
    || /\d{2}\s*岁/.test(recordText(item))
    || personRow(item)))
  const result: CommunicationObservation[] = [], visited = new Set<string>()
  for (const seed of seeds) {
    const root = cardScope(page, seed)
    if (visited.has(root.ref)) continue
    visited.add(root.ref)
    // A shared multi-person container is never a candidate evidence scope.
    if ([...recordText(root).matchAll(/\d{2}\s*岁/g)].length > 1) continue
    const members = page.items.filter((item: any) => readable(item) && within(page, item, root))
    const identityTokens: string[] = members.flatMap((item: any) => communicationIdentityTokens(platform, item, page.url))
    await broker.inspectRefs(page, [seed.ref], signal, true, true)
    const inspection = broker.getInspection(page, seed.ref)
    const inspectedNodes = [inspection?.element, ...(inspection?.ancestors ?? [])]
    const receivedCard = !!communication?.receivedWrapper
      && inspectedNodes.some(node => String(node?.attributes?.class ?? '').split(/\s+/).includes(communication.receivedWrapper!))
    for (const node of inspectedNodes) {
      if (!node || ['body', 'html', 'main'].includes(node.tagName)) break
      const attrs = node.attributes ?? {}, before = identityTokens.length
      for (const [key, raw] of Object.entries(attrs)) {
        if (!key.startsWith('data-')) continue
        const kind = fieldKey(key.slice(5)), value = String(raw)
        if (kind && validId(value)) identityTokens.push(`${kind}:${value}`)
      }
      // 平台自己声明的包装类/节点语义；通用代码不解析具体类名。
      for (const token of communication?.identity?.(node, source) ?? []) identityTokens.push(token)
      if (identityTokens.length > before) break
    }
    if (!identityTokens.length) continue
    // A common ancestor containing different business IDs is a list, not a
    // person's record. It cannot lend one person's receipt to another.
    if (['resume', 'geek'].some(kind => new Set(identityTokens.filter(token => token.startsWith(`${kind}:`))).size > 1)) continue
    result.push({ identityTokens: [...new Set(identityTokens)], source, ref: root.ref,
      greeted: listEvidence === 'greeted' && !receivedCard || members.some((item: any) => greetedText.test(normalized(item.name))),
      resumeReceived: source === 'received_list' || listEvidence === 'resume_received' && !receivedCard || members.some((item: any) => receivedText.test(normalized(item.name))) })
  }
  return result
}

/** 从当前标签页的通用 JSON 响应中提取候选人列表 ID，不依赖固定接口路径。 */
export function extractNetworkCandidateObservations(
  payload: unknown,
  source: 'chat' | 'received_list',
  listEvidence?: 'greeted' | 'resume_received',
): { observations: CommunicationObservation[]; hasMore: boolean } {
  const observations: CommunicationObservation[] = []
  const seenKeys = new Set<string>()
  let hasMore = false
  let visited = 0

  const collectRecordTokens = (record: Record<string, unknown>, depth = 0): { tokens: string[]; hasSignal: boolean } => {
    const tokens: string[] = []
    let hasSignal = false
    for (const [key, raw] of Object.entries(record)) {
      if (recordSignalKey.test(key)) hasSignal = true
      if (typeof raw === 'string' || typeof raw === 'number') {
        const value = String(raw).trim()
        const kind = networkFieldKey(key)
        if (kind && validId(value)) tokens.push(`${kind}:${value}`)
      } else if (depth < 2 && raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const nested = collectRecordTokens(raw as Record<string, unknown>, depth + 1)
        if (nested.hasSignal) hasSignal = true
        tokens.push(...nested.tokens)
      }
    }
    return { tokens: [...new Set(tokens)], hasSignal }
  }

  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 6 || visited > 600) return
    visited++
    if (Array.isArray(node)) {
      for (const entry of node) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const { tokens, hasSignal } = collectRecordTokens(entry as Record<string, unknown>)
          if (tokens.length && hasSignal) {
            const signature = tokens.slice().sort().join('|')
            if (!seenKeys.has(signature)) {
              seenKeys.add(signature)
              observations.push({
                identityTokens: tokens,
                source,
                ref: 'network',
                greeted: listEvidence === 'greeted',
                resumeReceived: source === 'received_list' || listEvidence === 'resume_received',
              })
            }
          }
          walk(entry, depth + 1)
        }
      }
      return
    }
    const obj = node as Record<string, unknown>
    if (obj.hasMore === true || obj.has_more === true || obj.hasNext === true || obj.has_next === true) hasMore = true
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') walk(value, depth + 1)
    }
  }

  walk(payload, 0)
  return { observations, hasMore }
}

/** Input allowlist for a status read: no messages, greetings, requests, file
 * downloads or platform business mutations can pass through this broker. */
export function assertCommunicationRead(call: AgentBrowserCall, page: any, grant?: { snapshotId: string; ref: string }) {
  if (call.readOnly && ['browser_snapshot', 'browser_list_tabs', 'browser_inspect_element', 'browser_read_observation', 'browser_network_requests', 'browser_network_response'].includes(call.name)) return
  if (call.readOnly && call.name === 'browser_wait' && call.args.condition?.type === 'dom_quiet') return
  if (['browser_navigate', 'browser_scroll', 'browser_open_tab', 'browser_close_tab'].includes(call.name) && call.purpose !== 'business_write') return
  if (call.name === 'browser_click' && call.purpose !== 'business_write') {
    if (grant && call.args.snapshotId === grant.snapshotId && call.args.ref === grant.ref) return
    const item = page?.items?.find((item: any) => item.ref === call.args.ref)
    const platform = (Object.keys(PLATFORMS) as Platform[]).find(key => {
      try { return (PLATFORMS[key].origins as readonly string[]).includes(new URL(page?.url).origin) } catch { return false }
    })
    const communication = platform && platformDefinition(platform).communication
    const filters = communication?.filters
    if (item && readable(item) && (/^(?:全部|全部沟通|我发起的|我发起|有简历|已收简历|收到简历|下一页)$/.test(normalized(item.name))
      || communication?.filterTriggers?.includes(normalized(item.name))
      || Object.values(filters || {}).some(names => names?.includes(normalized(item.name))))) return
  }
  throw new Error('COMMUNICATION_SYNC_READ_ONLY: 状态同步只能读取和切换列表，不能发送或索要简历')
}
async function selectedFilter(broker: AgentBrowserTools, page: any, item: any, signal: AbortSignal) {
  if (statesOf(item).some(state => ['selected', 'checked', 'current'].includes(state))) return true
  await broker.inspectRefs(page, [item.ref], signal, true, true)
  const detail = broker.getInspection(page, item.ref)
  return [detail?.element, ...(detail?.ancestors ?? []).slice(0, 2)].some(node =>
    String(node?.attributes?.class ?? '').split(/\s+/).some(token => /(?:^|[-_])(?:checked|selected|active)$/.test(token)))
}

export async function syncPlatformCommunication(broker: AgentBrowserTools, platform: Platform, candidates: SourcingCandidate[],
  store: Store, signal: AbortSignal, assist?: SyncPageAssistant): Promise<CommunicationSyncResult['platforms'][number] & { updated: number }> {
  const targets = candidates.filter(candidate => candidate.platform === platform)
  const targetTokens = new Map<SourcingCandidate, Set<string>>(targets.map(target => {
    const tokens = communicationIdentityTokens(platform, { href: target.profileUrl, platformIdentity: target.platformIdentity }, PLATFORMS[platform].url)
    if (!tokens.length && target.sourceUrl) tokens.push(...communicationIdentityTokens(platform, { href: target.sourceUrl }, PLATFORMS[platform].url))
    return [target, new Set(tokens)]
  }))
  const unidentifiedTargets = targets.filter(target => !(targetTokens.get(target)?.size))
  const unidentified = unidentifiedTargets.length
  const savedContacts = await readCandidateContacts(store)
  const newReceipts = new Set<string>()
  const facts = new Map(targets.map(target => [candidateContactKeys(target)[0]!, { greeted: target.communication === 'recorded', resumeReceived: candidateResumeReceipt(target, savedContacts).resumeReceived }]))
  const matched = new Set<string>(), updated = new Set<string>(), scanned = new Set<string>(); let sourceCount = 0, partial = false, aiMatchedUnidentified = false
  // A sync click must observe the platform even when all saved facts are true.
  const complete = () => sourceCount > 0 && [...facts.values()].every(row => row.resumeReceived)
  const communication = platformDefinition(platform).communication
  // 缺能力时明确失败，不让通用流程在未知页面上静默返回“未匹配”。
  if (!communication?.entries.length) throw new Error(`PLATFORM_CAPABILITY_UNSUPPORTED: ${platform} 尚未声明沟通列表入口`)
  const entries = communication.entries
  const existingTabs = (await broker.tools.find(tool => tool.name === 'browser_list_tabs')!.execute({}, signal) as any).tabs ?? []
  const existing = existingTabs.filter((tab: any) => { try { return (PLATFORMS[platform].origins as readonly string[]).includes(new URL(tab.url).origin) } catch { return false } })
  // With multiple tabs, use the background tab lifecycle below. Never guess
  // which existing page is safe to navigate from its window's active flag.
  let tab = existing.length === 1 ? existing[0] : undefined, created = false
  const restoreUrl = tab?.url
  let navigationUnknown = false, restoreFailed = false, loginRequired = false, humanNotice = ''
  let grant: { snapshotId: string; ref: string } | undefined
  if (assist) broker.setBeforeCall(async call => { assertCommunicationRead(call, broker.currentPage(), grant) })
  const execute = async (name: string, args: Record<string, unknown>) => broker.tools.find(tool => tool.name === name)!.execute(args, signal)
  const hasNetworkTools = broker.tools.some(tool => tool.name === 'browser_network_requests')
    && broker.tools.some(tool => tool.name === 'browser_network_response')
  const allowedOrigins = new Set<string>([...PLATFORMS[platform].origins, ...(communication.apiOrigins ?? [])])
  const settleDom = async () => {
    if (broker.tools.some(tool => tool.name === 'browser_wait')) {
      await execute('browser_wait', { tabId: tab.tabId, condition: { type: 'dom_quiet', quietMs: 500, timeoutMs: 3000 } })
    }
  }
  const listNetworkRequests = async (): Promise<any[]> => {
    if (!hasNetworkTools) return []
    try { return ((await execute('browser_network_requests', { tabId: tab.tabId })) as any)?.requests ?? [] }
    catch (error) { signal.throwIfAborted(); return [] }
  }
  const readNetworkObservations = async (
    source: 'chat' | 'received_list',
    listEvidence: 'greeted' | 'resume_received' | undefined,
    beforeRefs?: Set<string>,
  ): Promise<{ observations: CommunicationObservation[]; hasMore: boolean; confirmedList: boolean }> => {
    if (!hasNetworkTools) return { observations: [], hasMore: false, confirmedList: false }
    const isAllowedJson = (row: any) => {
      try { return allowedOrigins.has(new URL(String(row?.url ?? '')).origin) } catch { return false }
    }
    const deadline = Date.now() + 2500
    let requests = await listNetworkRequests()
    while (Date.now() < deadline) {
      const relevant = requests.filter(r => isAllowedJson(r) && (!beforeRefs?.size || !beforeRefs.has(r.responseRef)))
      if (relevant.some(r => r.finished === false)) {
        await delay(200, undefined, { signal })
        requests = await listNetworkRequests()
        continue
      }
      if (relevant.some(r => r.status === 200 && r.finished && !r.failed && /json/i.test(String(r.mimeType ?? '')))) break
      if (!beforeRefs?.size) break
      await delay(200, undefined, { signal })
      requests = await listNetworkRequests()
    }
    const finishedJson = requests.filter(r => isAllowedJson(r) && r.status === 200 && r.finished && !r.failed && /json/i.test(String(r.mimeType ?? '')))
    const fresh = beforeRefs?.size ? finishedJson.filter(r => !beforeRefs.has(r.responseRef)) : finishedJson
    const merged: CommunicationObservation[] = []
    const seen = new Set<string>()
    let hasMore = false, confirmedList = false
    const readRows = async (rows: any[]) => {
      for (const row of rows) {
        try {
          const res: any = await execute('browser_network_response', { tabId: tab.tabId, responseRef: row.responseRef, maxBytes: 1048576 })
          const custom = communication.extractNetwork?.(String(row.url ?? ''), res?.data)
          if (custom) {
            confirmedList = true
            if (custom.hasMore) hasMore = true
            for (const entry of custom.items) {
              const key = entry.identityTokens.slice().sort().join('|')
              if (!key || seen.has(key)) continue
              seen.add(key)
              merged.push({
                identityTokens: entry.identityTokens,
                source,
                ref: 'network',
                greeted: listEvidence === 'greeted',
                resumeReceived: source === 'received_list' || listEvidence === 'resume_received',
              })
            }
            continue
          }
          const extracted = extractNetworkCandidateObservations(res?.data, source, listEvidence)
          if (extracted.hasMore) hasMore = true
          for (const obs of extracted.observations) {
            const key = obs.identityTokens.slice().sort().join('|')
            if (!seen.has(key)) { seen.add(key); merged.push(obs) }
          }
        } catch (error) { signal.throwIfAborted() }
      }
    }
    await readRows(fresh.slice(-8).reverse())
    return { observations: merged, hasMore, confirmedList }
  }
  const recordVerifiedTarget = async (
    target: SourcingCandidate,
    receipt: { greeted: boolean; resumeReceived: boolean; source: 'chat' | 'received_list' },
  ) => {
    if (!receipt.greeted && !receipt.resumeReceived) return
    if (await saveCandidateContact(store, target, receipt)) updated.add(candidateContactKeys(target)[0]!)
    const key = candidateContactKeys(target)[0]!
    matched.add(key)
    const state = facts.get(key)!
    if (receipt.resumeReceived && !state.resumeReceived) newReceipts.add(key)
    state.greeted ||= receipt.greeted; state.resumeReceived ||= receipt.resumeReceived
  }
  const work = new LiveList<CommunicationObservation>(
    row => JSON.stringify([...row.identityTokens].sort()),
    row => JSON.stringify([row.source, row.greeted, row.resumeReceived]),
  )
  const applyObservations = async (observations: CommunicationObservation[]) => {
    for (const observation of work.observe(observations)) {
      for (const token of observation.identityTokens) if (!token.startsWith('url:')) scanned.add(token)
      const matches = targets.filter(target => observation.identityTokens.some(token => targetTokens.get(target)!.has(token)))
      // An observation exposing conflicting IDs is ambiguous, even when
      // two candidates have the same display name or profile text.
      const identities = new Set(matches.map(target => [...targetTokens.get(target)!].sort().join('|')))
      if (!matches.length || identities.size !== 1 || !observation.greeted && !observation.resumeReceived) continue
      for (const target of matches) await recordVerifiedTarget(target, observation)
      work.done(observation)
    }
  }
  const snapshotDom = async () => {
    await execute('browser_snapshot', { tabId: tab.tabId, format: 'dom', viewportOnly: true })
    const current = broker.currentPage()
    assertPlatformPageLogin(current, platform, '同步平台简历')
    return current
  }
  const runAssist = async (goal: string, expectedFilters?: readonly string[], isReady?: (p: any) => Promise<boolean> | boolean) => {
    if (!assist) return { status: 'unresolved' as const, reason: '', page: broker.currentPage() }
    return assistSyncPageNavigation({
      assistant: assist,
      platformLabel: PLATFORMS[platform].label,
      goal,
      expectedFilters,
      guidance: platformDefinition(platform).receivedResumes?.guidance,
      snapshot: snapshotDom,
      click: async (p, ref) => {
        grant = { snapshotId: p.snapshotId, ref }
        try {
          await execute('browser_click', { tabId: p.tabId, snapshotId: p.snapshotId, ref, purpose: 'navigation' })
          await settleDom()
        }
        finally { grant = undefined }
      },
      isReady,
      signal,
    })
  }
  try {
    if (tab && platformPageNeedsLogin(tab)) assertPlatformPageLogin(tab, platform, '同步平台简历')
    if (!tab) { const opened: any = await execute('browser_open_tab', { url: entries[0] }); tab = { tabId: opened.tabId }; created = true }
    if (hasNetworkTools) await listNetworkRequests()
    for (const entry of entries) {
      if (complete()) break
      await execute('browser_navigate', { tabId: tab.tabId, url: entry })
      if (broker.tools.some(tool => tool.name === 'browser_wait')) await execute('browser_wait', { tabId: tab.tabId, condition: { type: 'dom_quiet' }, timeoutMs: 3000 })
      let page: any, listReady = false
      for (let attempt = 0; attempt < 20; attempt++) {
        page = (await execute('browser_snapshot', { tabId: tab.tabId, format: 'dom', viewportOnly: true }) as any)
        page = broker.currentPage()
        assertPlatformPageLogin(page, platform, '同步平台简历')
        const filtersSettled = page.items.some((item: any) => readable(item) && ['全部', '全部沟通'].includes(normalized(item.name)) && !statesOf(item).includes('occluded'))
        const hasRecords = /\d{2}\s*岁/.test(page.text ?? '') || page.items.some((item: any) => readable(item) &&
          (personRow(item) || communication.recordSeed?.(item) || item.href && communicationIdentityTokens(platform, item, page.url).some(token => !token.startsWith('url:')) || targets.some(target => normalized(item.name) === normalized(target.name))))
        if (communicationScope(page, platform) && (hasRecords || filtersSettled && emptyText.test(page.text ?? ''))) { listReady = true; break }
        if (attempt < 19) await delay(200, undefined, { signal })
      }
      let source = communicationScope(page, platform)
      if ((!source || !listReady) && assist) {
        const assisted = await runAssist(
          `关闭遮挡${PLATFORMS[platform].label}页面的广告、推广、引导或通知浮窗，使沟通/已收简历列表可读`,
          undefined,
          p => !!communicationScope(p, platform),
        )
        if (assisted.status === 'need_human') { humanNotice = assisted.reason; partial = true; break }
        if (assisted.status === 'ready') {
          page = assisted.page
          source = communicationScope(page, platform)
          listReady = !!source
        }
      }
      if (!source || !listReady) { partial = true; continue }
      sourceCount++
      // This action synchronizes received resumes: select the platform's
      // receipt tab before reading people, including when saved facts exist.
      const views: ('all' | 'resume_received')[] = source === 'chat' ? ['resume_received'] : ['all']
      for (const view of views) {
        page = broker.currentPage()
        const filterNames = communication.filters?.[view]
          ?? (view === 'resume_received' ? ['有简历', '已收简历', '收到简历'] : [])
        if (view !== 'all' && !filterNames.length) continue
        const beforeNetwork = hasNetworkTools ? new Set((await listNetworkRequests()).map((r: any) => r.responseRef)) : undefined
        let filterClicked = false
        if (filterNames.length) {
          const findFilters = (snapshot: any) => snapshot.items.filter((item: any) => readable(item) && filterNames.includes(normalized(item.name))
            && !snapshot.items.some((parent: any) => parent !== item && readable(parent) && normalized(parent.name) === normalized(item.name) && within(snapshot, item, parent)))
          let filters = findFilters(page)
          if (filters.length !== 1 && communication.filterTriggers?.length) {
            const triggers = page.items.filter((item: any) => readable(item) && communication.filterTriggers!.includes(normalized(item.name))
              && !page.items.some((parent: any) => parent !== item && readable(parent) && normalized(parent.name) === normalized(item.name) && within(page, item, parent)))
            if (triggers.length === 1) {
              try {
                await execute('browser_click', { tabId: page.tabId, snapshotId: page.snapshotId, ref: triggers[0].ref, purpose: 'navigation' })
                await execute('browser_snapshot', { tabId: page.tabId, format: 'dom', viewportOnly: true })
                page = broker.currentPage()
                filters = findFilters(page)
              } catch (error) {
                if (!recoverableSyncInteraction(error)) throw error
              }
            }
          }
          if (filters.length !== 1) {
            if (view !== 'all' && assist) {
              const assisted = await runAssist(
                `关闭遮挡页面的干扰浮窗，并切换到${PLATFORMS[platform].label}的已收简历筛选视图（如「${filterNames.join(' / ')}」或同义标签）`,
                filterNames,
              )
              if (assisted.status === 'need_human') { humanNotice = assisted.reason; partial = true; break }
              if (assisted.status !== 'ready') { partial = true; continue }
              if (assisted.steps > 0) filterClicked = true
              page = assisted.page
            } else {
              partial = true; if (view !== 'all') continue
            }
          } else {
            let control = filters[0]
            if (!await selectedFilter(broker, page, control, signal)) {
              // During Liepin's initial layout the filter is above its final
              // position and covered by the header. Wait for reachable DOM
              // controls; the AX radio is a zero-size, non-interactive input.
              const name = normalized(control.name), role = control.role
              for (let attempt = 0; statesOf(control).includes('occluded') && attempt < 10; attempt++) {
                await delay(200, undefined, { signal })
                await execute('browser_snapshot', { tabId: page.tabId, format: 'dom', viewportOnly: true })
                page = broker.currentPage()
                const fresh = page.items.filter((item: any) => readable(item) && item.role === role && normalized(item.name) === name)
                if (fresh.length !== 1) break
                control = fresh[0]
              }
              if (statesOf(control).includes('occluded') && !assist) { partial = true; continue }
              if (!statesOf(control).includes('occluded') && !statesOf(control).some(state => ['selected', 'checked', 'current'].includes(state))) {
                filterClicked = true
                try { await execute('browser_click', { tabId: page.tabId, snapshotId: page.snapshotId, ref: control.ref, purpose: 'navigation' }) }
                catch (error) {
                  if (!recoverableSyncInteraction(error)) throw error
                  // Pre-dispatch interaction failure (occluded, stale snapshot, layout shift, etc.):
                  // wait briefly and rebind once; if still blocked, fall through to AI assistant.
                  const name = normalized(control.name), role = control.role
                  await delay(200, undefined, { signal })
                  await execute('browser_snapshot', { tabId: page.tabId, format: page.format, viewportOnly: true })
                  page = broker.currentPage()
                  const fresh = page.items.filter((item: any) => readable(item) && item.role === role && normalized(item.name) === name)
                  if (fresh.length === 1 && communicationScope(page, platform) && !statesOf(fresh[0]).includes('occluded')) {
                    control = fresh[0]
                    if (!statesOf(control).some(state => ['selected', 'checked', 'current'].includes(state))) {
                      try { await execute('browser_click', { tabId: page.tabId, snapshotId: page.snapshotId, ref: control.ref, purpose: 'navigation' }) }
                      catch (retryError) {
                        if (!recoverableSyncInteraction(retryError)) throw retryError
                      }
                    }
                  }
                }
              }
              await settleDom()
              await execute('browser_snapshot', { tabId: page.tabId, format: 'dom', viewportOnly: true })
            }
            page = broker.currentPage()
            const fresh = page.items.filter((item: any) => readable(item) && normalized(item.name) === normalized(filters[0].name))
            let selected = false
            for (const item of fresh) if (await selectedFilter(broker, page, item, signal)) { selected = true; break }
            if (view !== 'all' && !selected) {
              if (assist) {
                const assisted = await runAssist(
                  `确认并切换到${PLATFORMS[platform].label}的已收简历筛选视图（如「${filterNames.join(' / ')}」），若有干扰弹窗请先关闭`,
                  filterNames,
                )
                if (assisted.status === 'need_human') { humanNotice = assisted.reason; partial = true; break }
                if (assisted.status !== 'ready') { partial = true; continue }
                if (assisted.steps > 0) filterClicked = true
                page = assisted.page
              } else {
                partial = true; continue
              }
            }
          }
        }
        let networkRead = false, networkHasMore = false
        if (hasNetworkTools) {
          const networkResult = await readNetworkObservations(source, view === 'all' ? undefined : view, filterClicked ? beforeNetwork : undefined)
          if (networkResult.observations.length || networkResult.confirmedList) {
            networkRead = true
            networkHasMore = networkResult.hasMore
            if (networkResult.observations.length) await applyObservations(networkResult.observations)
            if (networkResult.hasMore && !complete()) partial = true
          }
        }
        let previous = '', repeats = 0
        for (let screen = 0; !(networkRead && !networkHasMore && (!unidentified || !assist?.matchCandidates) && complete()) && screen < 12; screen++) {
          page = broker.currentPage()
          assertPlatformPageLogin(page, platform, '同步平台简历')
          if (!communicationScope(page, platform)) { partial = true; break }
          let observations: CommunicationObservation[]
          try { observations = await readCommunicationObservations(platform, page, broker, targets, signal, view === 'all' ? undefined : view) }
          catch (error) {
            if (!recoverableSyncInteraction(error)) throw error
            await execute('browser_snapshot', { tabId: page.tabId, format: 'dom', viewportOnly: true })
            page = broker.currentPage()
            observations = await readCommunicationObservations(platform, page, broker, targets, signal, view === 'all' ? undefined : view)
          }
          await applyObservations(observations)
          const fullAiFallback = !observations.length && !networkRead
          const aiCandidates = fullAiFallback
            ? targets
            : unidentifiedTargets.filter(target => !facts.get(candidateContactKeys(target)[0]!)?.resumeReceived)
          if (screen === 0 && assist?.matchCandidates && aiCandidates.length) {
            const nameCounts = new Map<string, number>()
            for (const t of targets) {
              const key = normalized(t.name)
              nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1)
            }
            const aiMatch = await assist.matchCandidates({
              platformLabel: PLATFORMS[platform].label,
              view: view === 'all' ? 'received_list' : view,
              page,
              candidates: aiCandidates.map((t, index) => ({
                index,
                name: t.name,
                summary: [t.listProfile?.work, t.listProfile?.education, t.listProfile?.expectation].filter(Boolean).join(' | ').slice(0, 200),
              })),
            }, signal)
            const pageCorpus = normalized([page.text ?? '', ...(page.items ?? []).map((item: any) => [item.name, item.context?.text].filter(Boolean).join(' '))].join(' '))
            const maskedName = /(?:先生|女士|同学)$/
            for (const row of aiMatch.matches) {
              const target = aiCandidates[row.candidateIndex]
              if (!target) continue
              const evidence = normalized(row.evidence)
              const targetName = normalized(target.name)
              if (!evidence || !pageCorpus.includes(evidence) || !evidence.includes(targetName)) continue
              const profileParts = [
                target.listProfile?.work,
                target.listProfile?.education,
                target.listProfile?.expectation,
                ...(target.fields ?? []).map(f => f.value),
              ].filter(Boolean).join(' ').split(/[\s|·•,，/]+/).filter(p => p.length >= 2)
              if ((nameCounts.get(targetName) ?? 0) > 1 || maskedName.test(targetName) && profileParts.length > 0) {
                if (!profileParts.some(part => evidence.includes(normalized(part)))) continue
              }
              await recordVerifiedTarget(target, {
                source,
                greeted: view !== 'all' && (view as string) === 'greeted',
                resumeReceived: source === 'received_list' || view === 'resume_received',
              })
            }
            aiMatchedUnidentified = true
            if (fullAiFallback) {
              for (let i = 0; i < aiMatch.visibleCount && scanned.size < aiMatch.visibleCount; i++) scanned.add(`page_row:${i}`)
              break
            }
          }
          if (complete() || networkRead && !networkHasMore || !observations.length && (networkRead || emptyText.test(page.text ?? ''))) break
          const signature = hash(observations.map(row => row.identityTokens.slice().sort()).sort())
          repeats = signature === previous ? repeats + 1 : 0; previous = signature
          if (repeats >= 1 || !observations.length) { partial = true; break }
          const next = page.items.filter((item: any) => readable(item) && normalized(item.name) === '下一页' && !statesOf(item).includes('disabled'))
          try {
            if (next.length === 1) await execute('browser_click', { tabId: page.tabId, snapshotId: page.snapshotId, ref: next[0].ref, purpose: 'navigation' })
            else await execute('browser_scroll', { tabId: page.tabId, snapshotId: page.snapshotId, ref: observations.at(-1)!.ref, deltaY: Math.floor((page.viewport?.height ?? 700) * 0.6), purpose: 'navigation' })
          } catch (error) {
            if (!recoverableSyncInteraction(error)) throw error
            if (assist) {
              const assisted = await runAssist(
                `关闭遮挡${PLATFORMS[platform].label}页面的干扰浮窗，使列表可以继续翻页读取`,
                undefined,
                p => !!communicationScope(p, platform),
              )
              if (assisted.status === 'need_human') { humanNotice = assisted.reason; partial = true; break }
              if (assisted.status !== 'ready') { partial = true; break }
            } else {
              partial = true; break
            }
          }
          await execute('browser_snapshot', { tabId: page.tabId, format: 'dom', viewportOnly: true })
          if (screen === 11) partial = true
        }
      }
    }
  } catch (error) {
    loginRequired = isPlatformLoginRequired(error)
    navigationUnknown = /OUTCOME_UNKNOWN|RESULT_UNKNOWN/.test(String(error)); throw error
  } finally {
    if (tab && !navigationUnknown && !loginRequired) {
      const cleanupSignal = AbortSignal.timeout(5000)
      try {
        await broker.tools.find(tool => tool.name === 'browser_snapshot')!.execute({ tabId: tab.tabId, format: 'dom', viewportOnly: true }, cleanupSignal)
        loginRequired = platformPageNeedsLogin(broker.currentPage())
        if (!loginRequired) {
          if (created) await broker.tools.find(tool => tool.name === 'browser_close_tab')?.execute({ tabId: tab.tabId, purpose: 'navigation' }, cleanupSignal)
          else if (restoreUrl) await broker.tools.find(tool => tool.name === 'browser_navigate')?.execute({ tabId: tab.tabId, url: restoreUrl, purpose: 'navigation' }, cleanupSignal)
        }
      } catch { restoreFailed = true }
    }
  }
  const remainingUnidentified = aiMatchedUnidentified ? 0 : unidentified
  const incomplete = partial && !complete()
  const detail = humanNotice ? `${humanNotice}；完成后请手动再次点击“同步平台简历”`
    : !sourceCount ? '未能读取平台沟通或已收简历列表，请确认已登录后重试'
    : loginRequired ? '平台需要登录或验证，页面已保留；完成后请手动再次点击“同步平台简历”'
    : remainingUnidentified ? `已读取平台列表，${remainingUnidentified} 位历史候选人的身份信息不完整，暂时无法可靠关联，已有状态保留`
    : incomplete ? '已同步可匹配记录；列表尚未读取完整，未匹配人选保持原状态' : '已同步平台可匹配记录'
  return { platform, matched: matched.size, updated: updated.size, newReceipts: newReceipts.size, scanned: scanned.size, unidentified: remainingUnidentified,
    status: !sourceCount && !humanNotice ? 'failed' : humanNotice || incomplete || remainingUnidentified || restoreFailed || loginRequired ? 'partial' : 'completed',
    detail: detail + (restoreFailed ? '；页面未能自动恢复，请手动返回' : '') }
}
