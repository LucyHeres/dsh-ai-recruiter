import type { PlatformDefinition } from '../types.js'
import { BOSS_RESUME_IMPORT_ROUTE } from './ai-route.js'

const bossFriendListPath = /\/wapi\/zprelation\/friend\/(?:getBossFriendList|filterByLabel|getGeekFriendList)/i
const numericUid = /^[1-9]\d{3,19}$/
const validId = /^[A-Za-z0-9_~-]{4,180}$/

function extractBossFriendNetwork(rawUrl: string, payload: unknown) {
  try {
    const url = new URL(rawUrl)
    if (url.origin !== 'https://www.zhipin.com' || !bossFriendListPath.test(url.pathname)) return
  } catch { return }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const root = payload as Record<string, unknown>
  if (root.code !== undefined && Number(root.code) !== 0) return
  const data = root.zpData && typeof root.zpData === 'object' && !Array.isArray(root.zpData)
    ? root.zpData as Record<string, unknown>
    : root
  const items: { identityTokens: string[]; name?: string; summary?: string }[] = []
  const seen = new Set<string>()
  let foundList = false
  for (const key of ['result', 'friendList', 'list']) {
    const list = data[key]
    if (!Array.isArray(list)) continue
    foundList = true
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const row = entry as Record<string, unknown>
      if (row.friendSource !== undefined && Number(row.friendSource) !== 0) continue
      const tokens: string[] = []
      for (const idKey of ['uid', 'geekId']) {
        const val = row[idKey] !== undefined && row[idKey] !== null ? String(row[idKey]).trim() : ''
        if (numericUid.test(val)) tokens.push(`geek:${val}`)
      }
      for (const encKey of ['encryptUid', 'encryptGeekId', 'encGeekId']) {
        const val = typeof row[encKey] === 'string' ? row[encKey].trim() : ''
        if (validId.test(val)) tokens.push(`geek:${val}`)
      }
      const unique = [...new Set(tokens)]
      if (!unique.length) continue
      const sig = unique.slice().sort().join('|')
      if (seen.has(sig)) continue
      seen.add(sig)
      const name = typeof row.name === 'string' ? row.name.trim() : typeof row.geekName === 'string' ? row.geekName.trim() : undefined
      const summary = [row.expectPositionName, row.lastText, row.brandName].filter(v => typeof v === 'string' && v.trim()).join(' ').trim() || undefined
      items.push({ identityTokens: unique, ...(name ? { name } : {}), ...(summary ? { summary } : {}) })
    }
  }
  for (const key of ['friendIds', 'uidList']) {
    const ids = data[key]
    if (!Array.isArray(ids)) continue
    foundList = true
    for (const raw of ids) {
      const val = raw !== undefined && raw !== null ? String(raw).trim() : ''
      if (!numericUid.test(val)) continue
      const token = `geek:${val}`
      if (seen.has(token)) continue
      seen.add(token)
      items.push({ identityTokens: [token] })
    }
  }
  if (!foundList) return
  const hasMore = data.hasMore === true || data.has_more === true || root.hasMore === true || root.has_more === true
  return { items, hasMore }
}

/** BOSS 直聘：固定推荐/沟通路径与招呼按钮文案。
 *  职位筛选、卡片与详情结构由固定驱动处理，这里只保留跨流程共享的语义。 */
export const bossDefinition: PlatformDefinition = {
  sourcingEntry: 'https://www.zhipin.com/web/chat/recommend',
  // 推荐列表在原页面内的同源 iframe 中，不能把该文档作为顶层页打开。
  sourcingEntryAliases: ['https://www.zhipin.com/web/frame/recommend'],
  receivedEntry: 'https://www.zhipin.com/web/chat/index',
  listPaths: ['/web/chat/recommend', '/web/chat/index', '/web/frame/recommend'],
  // 已收简历在「沟通 → 已获取简历」tab，不在人才管理或推荐牛人。
  receivedTab: '已获取简历',
  greetingLabels: new Set(['立即沟通', '打招呼', '立即打招呼', '聊一聊']),
  communication: {
    entries: ['https://www.zhipin.com/web/chat/index'],
    scope: page => new URL(page.url).pathname === '/web/chat/index' ? 'chat' : undefined,
    filters: { all: ['全部'], greeted: [], resume_received: ['已获取简历'] },
    recordSeed: item => item.role === 'span' && /^(?:\d{1,2}:\d{2}|\d{1,2}月\d{1,2}日|昨天|前天)$/.test(String(item.name).trim()),
    identity: node => {
      if (!String(node?.attributes?.class ?? '').split(/\s+/).includes('geek-item')) return []
      // BOSS's observed contact wrapper is _<uid>-<friendSource>. Source 0
      // identifies a candidate; unrelated widget IDs cannot identify a person.
      const uid = /^_([1-9]\d{3,19})-0$/.exec(String(node.attributes.id ?? ''))?.[1]
      return uid ? [`geek:${uid}`] : []
    },
    extractNetwork: extractBossFriendNetwork,
  },
  receivedResumes: { receivedPath: '/web/chat/index', requiredTab: '已获取简历', guidance: BOSS_RESUME_IMPORT_ROUTE },
}
