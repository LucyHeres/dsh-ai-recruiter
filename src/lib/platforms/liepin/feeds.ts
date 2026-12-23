import type { LiepinFeed } from '../../../shared/sourcing.js'
import { normalized, statesOf } from '../../page-actions.js'
import { distinctPositionControls } from '../../position-controls.js'

export const LIEPIN_FEED_ORDER: readonly LiepinFeed[] = ['推荐', '最新']

const FEED_ALIASES: Record<LiepinFeed, ReadonlySet<string>> = {
  推荐: new Set(['推荐']),
  最新: new Set(['最新']),
}

const feedLabelOf = (item: any) =>
  normalized(item?.name)
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/(?:\s*[·•]?\s*[（(]?\d+\+?[）)]?|\s+(?:新|热|限免|new|vip))+$/i, '')
    .trim()

const matchesFeedLabel = (item: any, feed: LiepinFeed) => FEED_ALIASES[feed].has(feedLabelOf(item))

const boundsContains = (outer: any, inner: any) => !!outer?.bounds && !!inner?.bounds
  && inner.bounds.x >= outer.bounds.x - 2 && inner.bounds.y >= outer.bounds.y - 2
  && inner.bounds.x + inner.bounds.width <= outer.bounds.x + outer.bounds.width + 2
  && inner.bounds.y + inner.bounds.height <= outer.bounds.y + outer.bounds.height + 2
  && (outer.bounds.width > inner.bounds.width || outer.bounds.height > inner.bounds.height)

const hasBounds = (item: any) => !!item?.bounds
  && [item.bounds.x, item.bounds.y, item.bounds.width, item.bounds.height].every(Number.isFinite)

function insideCandidateCard(page: any, item: any) {
  if (/\d{2}\s*岁/.test(normalized(item?.context?.text))) return true
  const seen = new Set<string>()
  for (let node = item; node && !seen.has(node.ref); node = page?.items?.find((row: any) => row.ref === node.parentRef)) {
    seen.add(node.ref)
    if (node.role === 'article') return true
    if (['row', 'listitem'].includes(node.role) && /\d{2}\s*岁|工作经历|项目经历|求职意向/.test(normalized(node.name))) return true
  }
  return false
}

function distinctFeedNodes(page: any, items: any[]) {
  const byParent = distinctPositionControls(page, items)
  return byParent.filter(item => !byParent.some(other => other !== item && other.ref !== item.ref && boundsContains(other, item)))
}

export function liepinFeedMatches(page: any, feed: LiepinFeed) {
  return (page?.items ?? []).filter((item: any) => item?.ref && !item.dialogRef && !item.href
    && !['input', 'textarea'].includes(String(item.tagName ?? '').toLowerCase())
    && !['textbox', 'searchbox', 'article'].includes(item.role)
    && (!hasBounds(item) || (item.bounds.width > 0 && item.bounds.height > 0 && item.bounds.height <= 80 && item.bounds.width <= 200))
    && !statesOf(item).some(state => ['disabled', 'hidden', 'invisible', 'occluded', 'blocked_by_dialog'].includes(state))
    && !insideCandidateCard(page, item)
    && matchesFeedLabel(item, feed))
}

function feedChoices(page: any, feed: LiepinFeed) {
  const matches = liepinFeedMatches(page, feed)
  const preferred = matches.filter((item: any) => ['tab', 'button', 'radio', 'option'].includes(item.role))
  return distinctFeedNodes(page, preferred.length ? preferred : matches)
}

function sameRowPair(rec: any, latest: any) {
  if (!hasBounds(rec) || !hasBounds(latest)) return true
  return Math.abs(rec.bounds.y - latest.bounds.y) <= 16
    && latest.bounds.x > rec.bounds.x
    && latest.bounds.x - rec.bounds.x <= 300
}

/** 识别猎聘推荐页「系统推荐」下方的「推荐 / 最新」成对子 Tab。
 *  成对同行约束可避免误匹配导航栏或候选人卡片中的同名文字。 */
export function liepinFeedControls(page: any) {
  const controls = new Map<LiepinFeed, any>()
  const recs = feedChoices(page, '推荐')
  const latests = feedChoices(page, '最新')
  if (recs.length && latests.length) {
    const pairs: [any, any][] = []
    for (const rec of recs) {
      for (const latest of latests) {
        if (sameRowPair(rec, latest)) pairs.push([rec, latest])
      }
    }
    if (pairs.length === 1) {
      controls.set('推荐', pairs[0]![0])
      controls.set('最新', pairs[0]![1])
      return controls
    }
    if (pairs.length > 1) {
      const anchors = (page?.items ?? []).filter((item: any) => !item.dialogRef && hasBounds(item) && normalized(item.name) === '系统推荐')
      const nearAnchor = pairs.filter(([rec]) => hasBounds(rec)
        && anchors.some((anchor: any) => rec.bounds.y >= anchor.bounds.y && rec.bounds.y - anchor.bounds.y <= 160))
      if (nearAnchor.length === 1) {
        controls.set('推荐', nearAnchor[0]![0])
        controls.set('最新', nearAnchor[0]![1])
        return controls
      }
    }
    return controls
  }
  if (recs.length === 1 && !latests.length) controls.set('推荐', recs[0]!)
  else if (latests.length === 1 && !recs.length) controls.set('最新', latests[0]!)
  return controls
}

function belongsToControl(page: any, candidate: any, control: any) {
  if (candidate.ref === control.ref) return true
  if (boundsContains(control, candidate) || boundsContains(candidate, control)) return true
  const seen = new Set<string>()
  for (let node = candidate; node && !seen.has(node.ref); node = page?.items?.find((row: any) => row.ref === node.parentRef)) {
    if (node.ref === control.ref) return true
    seen.add(node.ref)
  }
  return false
}

export function liepinFeedRelatedRefs(page: any, feed: LiepinFeed, control: any): string[] {
  const refs = new Set<string>([control.ref])
  for (const item of liepinFeedMatches(page, feed)) {
    if (belongsToControl(page, item, control)) refs.add(item.ref)
  }
  return [...refs]
}

export function isLiepinFeedActiveNode(node: any) {
  const attrs = node?.attributes
  if (!attrs) return false
  return attrs['aria-selected'] === 'true'
    || attrs['aria-checked'] === 'true'
    || attrs['data-active'] === 'true'
    || attrs['data-state'] === 'active'
    || /(?:^|[ _-])(?:active|selected|current|curr|cur|checked)(?:$|[ _-])/.test(attrs.class ?? '')
    || /(?<=[a-z])(?:Active|Selected|Checked)(?:$|[ _-])/.test(attrs.class ?? '')
}

export function selectedLiepinFeed(page: any): LiepinFeed | undefined {
  const isSelected = (item: any) =>
    statesOf(item).some(s => ['selected', 'current', 'active', 'checked'].includes(s)) ||
    page.selectedTabs?.some((tab: any) => tab.elementId && tab.elementId === item.elementId)
  const controls = [...liepinFeedControls(page)]
  const active = controls.filter(([feed, control]) =>
    isSelected(control) || liepinFeedMatches(page, feed).some((item: any) => belongsToControl(page, item, control) && isSelected(item)))
  return active.length === 1 ? active[0]![0] : undefined
}

export function liepinFeedDebugCandidates(page: any) {
  return (page?.items ?? [])
    .filter((item: any) => item?.ref && !item.dialogRef && /^(?:推荐|最新|系统推荐)/.test(normalized(item.name)))
    .slice(0, 12)
    .map((item: any) => ({
      ref: item.ref, role: item.role, tagName: item.tagName, label: normalized(item.name).slice(0, 24),
      parentRef: item.parentRef, bounds: item.bounds, states: statesOf(item),
    }))
}
