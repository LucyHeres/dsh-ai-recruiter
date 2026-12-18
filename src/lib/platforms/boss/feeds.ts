import type { BossFeed, SourcingRequirements } from '../../../shared/sourcing.js'
import { normalized, statesOf } from '../../page-actions.js'
import { distinctPositionControls } from '../../position-controls.js'

export const feeds: BossFeed[] = ['精选', '推荐', '最新']

const FEED_ALIASES: Record<BossFeed, ReadonlySet<string>> = {
  精选: new Set(['精选', '精选牛人']),
  推荐: new Set(['推荐', '推荐牛人']),
  最新: new Set(['最新', '新牛人', '最新牛人']),
}

const feedLabelOf = (item: any) =>
  normalized(item?.name)
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/(?:\s*[·•]?\s*[（(]?\d+\+?[）)]?|\s+(?:新|热|限免|new|vip))+$/i, '')
    .trim()

const matchesFeedLabel = (item: any, feed: BossFeed) => FEED_ALIASES[feed].has(feedLabelOf(item))

const boundsContains = (outer: any, inner: any) => !!outer?.bounds && !!inner?.bounds
  && inner.bounds.x >= outer.bounds.x - 2 && inner.bounds.y >= outer.bounds.y - 2
  && inner.bounds.x + inner.bounds.width <= outer.bounds.x + outer.bounds.width + 2
  && inner.bounds.y + inner.bounds.height <= outer.bounds.y + outer.bounds.height + 2
  && (outer.bounds.width > inner.bounds.width || outer.bounds.height > inner.bounds.height)

function distinctFeedNodes(page: any, items: any[]) {
  const byParent = distinctPositionControls(page, items)
  return byParent.filter(item => !byParent.some(other => other !== item && other.ref !== item.ref && boundsContains(other, item)))
}

function feedMatches(page: any, feed: BossFeed) {
  return (page?.items ?? []).filter((item: any) => item.ref && !item.dialogRef &&
    (!item.bounds || item.bounds.y >= 0 && item.bounds.y < 150 && item.bounds.width > 0 && item.bounds.height > 0 && item.bounds.height <= 80) &&
    !statesOf(item).some(state => ['disabled', 'hidden', 'invisible', 'occluded', 'blocked_by_dialog'].includes(state)) &&
    matchesFeedLabel(item, feed))
}

// Match header controls only. A badge may be part of the accessible name.
// Collapse nested wrapper/text nodes (e.g. <li><span>推荐</span></li> or
// <div><span>精选</span><span>11</span></div>) into a single outer control.
export function feedControls(page: any) {
  const controls = new Map<BossFeed, any>()
  for (const feed of feeds) {
    const matches = feedMatches(page, feed)
    const preferred = matches.filter((item: any) => ['tab', 'button'].includes(item.role))
    const choices = distinctFeedNodes(page, preferred.length ? preferred : matches)
    if (choices.length === 1) controls.set(feed, choices[0])
  }
  return controls
}

export function selectedFeed(page: any) {
  const isSelected = (item: any) =>
    statesOf(item).some(s => ['selected', 'current', 'active', 'checked'].includes(s)) ||
    page.selectedTabs?.some((tab: any) => tab.elementId && tab.elementId === item.elementId)
  const active = [...feedControls(page)].filter(([feed, item]) =>
    isSelected(item) || feedMatches(page, feed).some(isSelected))
  return active.length === 1 ? active[0]![0] : undefined
}

export function feedDebugCandidates(page: any) {
  return (page?.items ?? [])
    .filter((item: any) => item?.ref && (!item.bounds || item.bounds.y < 100 && item.bounds.x < 400))
    .slice(0, 12)
    .map((item: any) => ({
      ref: item.ref, role: item.role, tagName: item.tagName, label: normalized(item.name).slice(0, 24),
      parentRef: item.parentRef, bounds: item.bounds, states: statesOf(item),
    }))
}

const EN_STOPWORDS = new Set(['to', 'in', 'on', 'of', 'or', 'and', 'for', 'the', 'with', 'from', 'by', 'as', 'at', 'is', 'be', 'an', 'no', 'not', 'can', 'has', 'have'])
const ZH_GENERIC_BIGRAMS = new Set([
  '相关', '经验', '能力', '工作', '负责', '以上', '良好', '较强', '个人', '公司',
  '产品', '服务', '客户', '管理', '开发', '项目', '销售', '行业', '沟通', '完成',
  '进行', '以及', '提供', '具备', '熟悉', '了解', '有效', '持续', '推动', '目标',
  '团队', '业务', '需求', '流程', '方案', '支持', '合作', '维护', '提升', '关系',
])

function matchEnglishTerm(body: string, term: string) {
  if (term.length <= 3) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(body)
  }
  return body.includes(term)
}

function scoreTerms(body: string, source: string, allowBigrams: boolean) {
  const rawTerms = source.toLowerCase().match(/[a-z][a-z0-9+#.]+|[\u4e00-\u9fff]{2,}/g) ?? []
  const terms = new Set(rawTerms.filter(t => !EN_STOPWORDS.has(t)))
  let best = 0, hits = 0
  for (const term of terms) {
    if (/^[a-z]/.test(term)) {
      if (matchEnglishTerm(body, term)) {
        hits++
        best = Math.max(best, term.length === 2 ? 0.7 : 1)
      }
      continue
    }
    if (body.includes(term)) {
      hits++
      best = Math.max(best, term.length === 2 ? (ZH_GENERIC_BIGRAMS.has(term) ? 0.25 : 0.6) : 1)
    } else if (allowBigrams && /^[\u4e00-\u9fff]+$/.test(term)) {
      for (let i = 0; i + 2 <= term.length; i++) {
        const bg = term.slice(i, i + 2)
        if (!ZH_GENERIC_BIGRAMS.has(bg) && body.includes(bg)) best = Math.max(best, 0.2)
        if (i + 3 <= term.length && body.includes(term.slice(i, i + 3))) best = Math.max(best, 0.55)
        if (i + 4 <= term.length && body.includes(term.slice(i, i + 4))) best = Math.max(best, 0.8)
      }
    }
  }
  return best * 0.8 + 0.2 * hits / Math.max(1, terms.size)
}

// Rank only. Sparse cards remain eligible. No personal attributes or negative
// filters are inferred from missing terms. Weights come from this job's rubric.
export function feedPriority(text: string, requirements?: SourcingRequirements) {
  const body = text.toLowerCase()
  let priority = 0
  for (const c of requirements?.criteria ?? []) {
    if (c.tier === 'verify') continue
    const labelScore = scoreTerms(body, c.label, true)
    const quoteScore = c.quote && c.quote !== c.label ? scoreTerms(body, c.quote, false) * 0.6 : 0
    priority += Math.max(labelScore, quoteScore) * c.weight
  }
  return priority
}
