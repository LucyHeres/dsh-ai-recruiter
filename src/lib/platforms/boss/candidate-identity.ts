import type { PlatformCandidateIdentity } from '../../../shared/workbench.js'
import type { AgentBrowserTools } from '../../agent-browser-tools.js'
import { readCandidate } from '../../candidate-entry.js'
import { normalized } from '../../page-actions.js'
import { bossDocumentUrl } from './search-evidence.js'

const greetingLabels = ['打招呼', '立即打招呼', '立即沟通', '继续沟通', '聊一聊', '已沟通']
const trailingControl = /(?:^|\s)(?:立即打招呼|打招呼|立即沟通|继续沟通|聊一聊|已沟通)$/
const numericUid = /^[1-9]\d{3,19}$/
const validId = /^[A-Za-z0-9_~-]{4,180}$/
const cardWrapperClasses = new Set(['card-item', 'candidate-card-wrap', 'card-inner', 'geek-item', 'recommend-card-wrapper'])
const geekAttrKeys = new Set(['data-geek-id', 'data-geekid', 'data-geek', 'data-uid'])
const encGeekAttrKeys = new Set(['data-encrypt-geek-id', 'data-encryptgeekid', 'data-enc-geek-id', 'data-encrypt-uid'])
const urlNumericKeys = ['geekId', 'geek_id', 'uid']
const urlEncKeys = ['encryptGeekId', 'encrypt_geek_id', 'encGeekId', 'encryptUid']

/** These are full verified card-text identities, not platform IDs or names.
 * A contact button changes state without creating a different candidate. */
export function bossCandidateTextIdentity(text: string) {
  const raw = normalized(text)
  const stable = readCandidate(raw, 'button').candidate?.identity ?? raw
  const canonical = stable.replace(trailingControl, '').trim()
  const bodies = new Set([raw.replace(trailingControl, '').trim(), canonical])
  return { canonical, aliases: [...new Set([raw, stable, ...[...bodies].flatMap(body =>
    [body, ...greetingLabels.map(label => `${body} ${label}`)])])] }
}

function extractIdFromBossUrl(rawUrl: unknown, pathPattern: RegExp): { numeric?: string; encrypted?: string } {
  if (typeof rawUrl !== 'string' || !rawUrl) return {}
  try {
    const url = new URL(rawUrl, 'https://www.zhipin.com')
    if (url.origin !== 'https://www.zhipin.com' || !pathPattern.test(url.pathname)) return {}
    let numeric: string | undefined, encrypted: string | undefined
    for (const key of urlNumericKeys) {
      const value = url.searchParams.get(key)?.trim()
      if (value && numericUid.test(value)) { numeric = value; break }
    }
    for (const key of urlEncKeys) {
      const value = url.searchParams.get(key)?.trim()
      if (value && validId.test(value)) { encrypted = value; break }
    }
    return { numeric, encrypted }
  } catch { return {} }
}

/** 从 BOSS 推荐/列表卡片的 DOM 属性或个人资料链接提取稳定的 geek ID。 */
export function bossProfileId(href: string) {
  const { numeric, encrypted } = extractIdFromBossUrl(href, /\/(?:geek|resume|candidate|profile)(?:[/.]|$)/i)
  return numeric ?? encrypted
}

export function bossCandidateIdentity(page: any, refs: string[], broker: AgentBrowserTools): PlatformCandidateIdentity | undefined {
  const pageUrl = bossDocumentUrl(page) || String(page?.url ?? '')
  try { if (new URL(pageUrl).origin !== 'https://www.zhipin.com') return } catch { return }
  const numericIds = new Set<string>(), encryptedIds = new Set<string>()
  for (const ref of new Set(refs)) {
    // The extension exposes links on snapshot items even when inspection omits href.
    const item = page.items?.find((row: any) => row.ref === ref)
    const link = extractIdFromBossUrl(item?.href, /\/(?:geek|resume|candidate|profile)(?:[/.]|$)/i)
    if (link.numeric) numericIds.add(link.numeric)
    if (link.encrypted) encryptedIds.add(link.encrypted)
    const detail = broker.getInspection(page, ref)
    for (const node of [detail?.element, ...(detail?.ancestors ?? [])]) {
      if (!node || ['body', 'html', 'main'].includes(String(node.tagName ?? '').toLowerCase())) break
      const attrs = node.attributes ?? {}
      const classes = String(attrs.class ?? '').split(/\s+/)
      const isWrapper = classes.some(c => cardWrapperClasses.has(c))
      const before = numericIds.size + encryptedIds.size
      if (isWrapper) {
        const uid = /^_([1-9]\d{3,19})-0$/.exec(String(attrs.id ?? ''))?.[1]
        if (uid) numericIds.add(uid)
      }
      for (const [rawKey, rawVal] of Object.entries(attrs)) {
        const key = rawKey.toLowerCase(), value = String(rawVal ?? '').trim()
        if (!value) continue
        if (geekAttrKeys.has(key)) {
          if (numericUid.test(value)) numericIds.add(value)
          else if (validId.test(value)) encryptedIds.add(value)
        } else if (encGeekAttrKeys.has(key) && validId.test(value)) {
          encryptedIds.add(value)
        } else if (key === 'href') {
          const fromHref = extractIdFromBossUrl(value, /\/(?:geek|resume|candidate|profile)(?:[/.]|$)/i)
          if (fromHref.numeric) numericIds.add(fromHref.numeric)
          if (fromHref.encrypted) encryptedIds.add(fromHref.encrypted)
        }
      }
      if (numericIds.size + encryptedIds.size > before) break
    }
  }
  if (numericIds.size > 1 || (!numericIds.size && encryptedIds.size > 1)) {
    throw new Error('CANDIDATE_EVIDENCE_INVALID: 引用来自不同候选人ID的卡片')
  }
  const id = [...numericIds][0] ?? [...encryptedIds][0]
  return id ? { kind: 'geek', id, source: 'card_attr' } : undefined
}

/** 从 BOSS 简历详情 iframe/页面 URL 提取稳定的 geek ID。 */
export function bossDetailCandidateIdentity(page: any): PlatformCandidateIdentity | undefined {
  const fromDoc = extractIdFromBossUrl(bossDocumentUrl(page) || page?.url, /^\/web\/(?:frame\/c-resume|geek\/|resume\/)/i)
  const fromFrame = !fromDoc.numeric && !fromDoc.encrypted && page?.frameUrl
    ? extractIdFromBossUrl(page.frameUrl, /^\/web\/(?:frame\/c-resume|geek\/|resume\/)/i)
    : {}
  const id = fromDoc.numeric ?? fromDoc.encrypted ?? fromFrame.numeric ?? fromFrame.encrypted
  return id ? { kind: 'geek', id, source: 'detail_url' } : undefined
}

export interface BossNetworkCandidate {
  geekId?: string
  encryptGeekId?: string
  name: string
  signals: string[]
}

function collectSignals(record: Record<string, unknown>): string[] {
  const signals: string[] = []
  const push = (value: unknown) => {
    if (typeof value !== 'string' && typeof value !== 'number') return
    const text = normalized(String(value))
    if (text.length >= 2 && text.length <= 60) signals.push(text)
  }
  push(record.ageDesc)
  push(record.degreeNameDesc); push(record.geekDegreeName); push(record.schoolName); push(record.companyName)
  push(record.expectPosition); push(record.expectCityName)
  if (typeof record.geekAge === 'number' && record.geekAge >= 16 && record.geekAge <= 75) signals.push(`${record.geekAge}岁`)
  else push(record.geekAge)
  push(record.geekDegree); push(record.degreeName); push(record.degreeCategory)
  push(record.expectPositionName); push(record.expectLocationName); push(record.expectCity)
  push(record.school); push(record.major); push(record.lastCompany); push(record.company)
  for (const listKey of ['geekWorks', 'workExpList', 'workExperiences', 'geekEdus', 'eduExpList', 'eduExperiences']) {
    const list = record[listKey]
    if (!Array.isArray(list)) continue
    for (const item of list.slice(0, 6)) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      push(row.company); push(row.companyName); push(row.positionName); push(row.school); push(row.major)
    }
  }
  return [...new Set(signals)]
}

/** 从 BOSS 推荐列表或简历详情的只读 JSON 响应中提取候选人 geekId 与核验特征。 */
export function extractBossNetworkCandidates(payload: unknown): BossNetworkCandidate[] {
  const results: BossNetworkCandidate[] = []
  const seen = new Set<string>()
  let visited = 0

  const inspectRecord = (raw: Record<string, unknown>) => {
    // Detail responses can put the ID on the envelope and the name/experience under geekInfo.
    let card = raw
    for (const field of ['geekCard', 'geekInfo', 'geekDetailInfo', 'geekBaseInfo']) {
      const nested = card[field]
      if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue
      const child = nested as Record<string, unknown>
      if (card.geekId != null && child.geekId != null && String(card.geekId) !== String(child.geekId)) return
      card = { ...card, ...child }
    }
    const nameRaw = card.geekName ?? card.name
    if (typeof nameRaw !== 'string') return
    const name = normalized(nameRaw)
    if (!name || name.length > 30) return
    const rawGeekId = card.geekId ?? (card !== raw || card.geekName || card.expectPositionName || card.geekWorks || card.friendSource === 0 ? card.uid : undefined)
    const geekId = (typeof rawGeekId !== 'number' || Number.isSafeInteger(rawGeekId)) && rawGeekId !== undefined && rawGeekId !== null && numericUid.test(String(rawGeekId).trim())
      ? String(rawGeekId).trim() : undefined
    const rawEnc = card.encryptGeekId ?? card.encGeekId ?? card.encryptUid
    const encryptGeekId = typeof rawEnc === 'string' && validId.test(rawEnc.trim()) ? rawEnc.trim() : undefined
    if (!geekId && !encryptGeekId) return
    const key = geekId ?? encryptGeekId!
    if (seen.has(key)) return
    seen.add(key)
    results.push({ geekId, encryptGeekId, name, signals: collectSignals(card) })
  }

  const walk = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 6 || visited > 800) return
    visited++
    if (Array.isArray(node)) {
      for (const entry of node) {
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          inspectRecord(entry as Record<string, unknown>)
          walk(entry, depth + 1)
        }
      }
      return
    }
    const obj = node as Record<string, unknown>
    inspectRecord(obj)
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') walk(value, depth + 1)
    }
  }

  walk(payload, 0)
  return results
}

/** 将卡片或简历原文与已观测到的 BOSS 网络候选人唯一绑定，绝不跨人猜测。 */
export function matchBossNetworkIdentity(
  candidates: Iterable<BossNetworkCandidate>,
  name: string,
  evidenceText: string,
): PlatformCandidateIdentity | undefined {
  const targetName = normalized(name)
  const corpus = normalized(evidenceText)
  if (!targetName || !corpus) return
  const sameName = [...candidates].filter(c => normalized(c.name) === targetName)
  if (!sameName.length) return
  const scored = sameName.map(entry => ({
    entry,
    score: entry.signals.filter(sig => corpus.includes(sig)).length,
  })).sort((a, b) => b.score - a.score)
  const best = scored[0]!
  // A single name in the responses seen so far is not unique across feeds.
  if (!best.score || best.score === scored[1]?.score) return
  const id = best.entry.geekId ?? best.entry.encryptGeekId
  return id ? { kind: 'geek', id, source: 'network' } : undefined
}
