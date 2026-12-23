import { itemText, normalized, readableIdentityRef } from '../../page-actions.js'
import { distinctPositionControls, positionBusinessIds, positionControl, samePositionComponent } from '../../position-controls.js'
import type { PositionEvidence, PositionOutcome } from '../../position-evidence.js'
import type { GreetingJob } from '../../../shared/workbench.js'
import { StandardSearchEvidence } from '../types.js'

const documentPath = '/web/frame/recommend'
const candidateText = /\d{2}\s*岁|期望|优势|打招呼|工作经历|项目经历|最近关注/
// 只拆分 BOSS 的「职位名 _ 城市 薪资」。斜杠、空格等可能属于职位名本身。
function positionTitleParts(value: unknown): [string, string] | undefined {
  const title = normalized(value)
  if (title.length > 140 || candidateText.test(title)) return undefined
  const parts = title.split(' _ ')
  return parts.length === 2 && parts[0] && parts[1] ? [parts[0], parts[1]] : undefined
}
function positionTitleName(value: unknown): string | undefined {
  return positionTitleParts(value)?.[0]
}
function shortBossCity(meta: string): string {
  const token = normalized(meta).split(/\s+/)[0] ?? ''
  return token.split(/[·•\-—–/／]/)[0]!.replace(/^.*?(?:省|自治区|自治州)/, '').replace(/市$/, '')
}
function targetCityKeys(city?: string): Set<string> {
  const raw = normalized(city)
  if (!raw) return new Set()
  const keys = new Set<string>()
  for (const part of raw.split(/[/／,，、；;\s·•\-—–]+/)) {
    const cleaned = part.replace(/^.*?(?:省|自治区|自治州)/, '').trim()
    if (!cleaned) continue
    const beforeCity = /^([\u4e00-\u9fff]{2,}?)市/.exec(cleaned)?.[1]
    const key = beforeCity ?? cleaned.replace(/市$/, '')
    if (key && !/[省区县]$/.test(key)) keys.add(key)
  }
  return keys
}
function salaryRangeKey(value?: string): string | undefined {
  const text = normalized(value)
  if (!text) return undefined
  const kMatch = /(\d+(?:\.\d+)?)\s*[kK千]?\s*[-~—–至到]\s*(\d+(?:\.\d+)?)\s*[kK千]/.exec(text)
  if (kMatch) return `${Number(kMatch[1])}-${Number(kMatch[2])}k`
  const yuanMatch = /(\d{4,6})\s*[-~—–至到]\s*(\d{4,6})/.exec(text)
  if (yuanMatch) return `${Number(yuanMatch[1]) / 1000}-${Number(yuanMatch[2]) / 1000}k`
  return undefined
}
/** 职位 tab/按钮走通用选中核验，不能当作推荐文档顶部的静态标题。 */
const controlRoles = new Set(['tab', 'option', 'menuitem', 'menuitemradio', 'menuitemcheckbox', 'radio', 'checkbox', 'treeitem', 'switch', 'button', 'combobox', 'listbox', 'link', 'textbox', 'searchbox', 'slider', 'spinbutton'])
const textNode = (item: any) => !controlRoles.has(String(item?.role))
  && !['a', 'button', 'input', 'select', 'textarea'].includes(String(item?.tagName).toLowerCase())
// Title evidence is read, never clicked by verification. An advisory hit-test
// occlusion must not erase readable identity; hidden/background text stays invalid.
const readableTitle = (page: any, item: any) => {
  try { return readableIdentityRef(page, item.ref) === item } catch { return false }
}

const ancestors = (page: any, item: any): any[] => {
  const result: any[] = [], seen = new Set<string>()
  for (let node = item; node?.ref && !seen.has(node.ref); node = page.items?.find((row: any) => row.ref === node.parentRef)) {
    seen.add(node.ref); result.push(node)
  }
  return result
}
const inMenu = (page: any, item: any) => ancestors(page, item).some(node => ['li', 'listitem', 'ul', 'listbox', 'menu', 'option', 'menuitem'].includes(node.role))
export function bossDocumentUrl(page: any): string {
  try {
    if (page.frameId && page.frameInteraction === 'same-origin' && page.frameUrl
      && new URL(page.frameUrl).origin === new URL(page.url).origin) return page.frameUrl
  } catch { /* Fall back to the observed document URL. */ }
  return page.url
}

export function isBossRecommendationDocument(page: any): boolean {
  try { return new URL(bossDocumentUrl(page)).pathname.replace(/\/$/, '') === documentPath } catch { return false }
}

// 下拉入口、初筛和发送前核验共用同一组顶部标题。候选人卡片可能是普通 div，
// 仅靠角色无法排除其中的同名文本。无坐标的快照仍须有完整的职位标题格式。
function documentTitles(page: any): any[] {
  const items = (page?.items ?? []).filter((item: any) => {
    if (!item?.ref || !textNode(item) || !positionTitleName(item.name)) return false
    if (item.bounds) {
      const { width, height, y } = item.bounds
      if (width <= 0 || height <= 0 || height > 80 || y > 120 || y + height <= 0) return false
    }
    return !inMenu(page, item) && readableTitle(page, item) && positionControl(page, item)
  })
  return distinctPositionControls(page, items)
}

export function bossDocumentTitle(page: any, names: readonly string[]): any | undefined {
  const title = bossDocumentSelector(page)
  return title && names.some(name => normalized(name) === positionTitleName(title.name)) ? title : undefined
}

/** 当前职位可能与目标职位不同。只把唯一的顶部职位标题作为下拉入口。 */
export function bossDocumentSelector(page: any): any | undefined {
  const titles = documentTitles(page)
  return titles.length === 1 ? titles[0] : undefined
}

/** Real BOSS dropdowns use ul/li with "职位 _ 城市 薪资", without ARIA expanded/option.
 * Only rows belonging to the compact header component are job choices. */
export function bossPositionMenu(page: any): { selector: any; options: any[] } | undefined {
  const selector = bossDocumentSelector(page)
  if (!selector) return undefined
  const owners = ancestors(page, selector).filter(node => node.bounds && node.bounds.height <= 80
    && node.bounds.y <= selector.bounds?.y && node.bounds.y + node.bounds.height >= selector.bounds.y)
  const lists = (page.items ?? []).filter((item: any) => ['ul', 'listbox', 'menu'].includes(item.role) && readableTitle(page, item)
    && ancestors(page, item).some(node => owners.some(owner => owner.ref === node.ref)))
  if (lists.length !== 1) return undefined
  const options = (page.items ?? []).filter((item: any) => ['li', 'listitem', 'option', 'menuitem'].includes(item.role)
    && item.parentRef === lists[0].ref && readableTitle(page, item) && positionControl(page, item)
    && positionTitleName(item.name))
  return { selector, options }
}

export interface BossPositionChoiceHints {
  city?: string
  salary?: string
}

export function bossPositionChoices(page: any, names: readonly string[], hints?: BossPositionChoiceHints): any[] {
  const matches = (bossPositionMenu(page)?.options ?? []).filter(item =>
    names.filter(name => normalized(name) === positionTitleName(item.name)).length === 1)
  if (matches.length <= 1 || !hints) return matches
  let narrowed = matches
  const cities = targetCityKeys(hints.city)
  if (cities.size) {
    const byCity = narrowed.filter(item => {
      const meta = positionTitleParts(item.name)?.[1]
      const optionCity = meta ? shortBossCity(meta) : ''
      return !!optionCity && cities.has(optionCity)
    })
    if (byCity.length === 1) return byCity
    if (byCity.length > 1) narrowed = byCity
  }
  const targetSalary = salaryRangeKey(hints.salary)
  if (targetSalary && narrowed.length > 1) {
    const bySalary = narrowed.filter(item => {
      const meta = positionTitleParts(item.name)?.[1]
      return !!meta && salaryRangeKey(meta) === targetSalary
    })
    if (bySalary.length === 1) return bySalary
  }
  return matches
}

/** BOSS 推荐文档以 URL jobid 确定发送职位；页面标题用于核对没有跳错文档。
 *  返回 undefined 表示这不是文档标题证据，调用方仍可走通用控件核验。 */
export function verifyBossDocumentPosition(page: any, job: Pick<GreetingJob, 'jobId' | 'jobName' | 'platformJobs'>,
  evidence?: PositionEvidence): PositionOutcome | undefined {
  if (!isBossRecommendationDocument(page)) return undefined
  const targets = job.platformJobs?.length ? job.platformJobs : [{ id: '', name: job.jobName }]
  if (!evidence?.ref) return { ok: false, error: '缺少推荐文档职位标题引用' }
  let item: any
  try { item = readableIdentityRef(page, evidence.ref) } catch { return undefined }
  if (!textNode(item)) return undefined
  if (inMenu(page, item)) return { ok: false, error: '下拉选项不是当前已选职位' }
  const titles = documentTitles(page)
  if (titles.length !== 1) return { ok: false, error: `推荐文档有 ${titles.length} 个职位标题控件，无法确定发送职位` }
  const title = titles[0], name = positionTitleName(title.name)
  if (!samePositionComponent(page, title, item) || (positionTitleName(item.name) ?? normalized(item.name)) !== name) {
    return { ok: false, error: '所引元素不是推荐页顶部的当前职位标题' }
  }
  const matching = targets.filter(target => normalized(target.name) === name)
  if (!matching.length) return { ok: false, error: '推荐页顶部职位与目标职位名称不一致' }
  const text = itemText(item), quote = normalized(evidence.quote ?? text)
  if (!quote || !text.includes(quote)) return { ok: false, error: 'position.quote 未在推荐文档职位标题中逐字出现' }
  const known = targets.filter(target => target.id)
  const ids = positionBusinessIds({ ...page, url: bossDocumentUrl(page) })
  const foreign = ids.filter(id => !known.some(target => target.id === id))
  if (known.length && foreign.length) return { ok: false, error: `推荐文档 URL 的招聘职位 ID (${foreign.join(', ')}) 不属于目标职位` }
  const identified = known.filter(target => ids.includes(target.id))
  if (known.length && !identified.length) return { ok: false, error: '推荐文档 URL 未包含目标平台职位 ID，无法确认发送职位' }
  if (identified.length > 1) return { ok: false, error: '推荐文档 URL 同时包含多个目标平台职位 ID' }
  if (identified.length && !matching.includes(identified[0])) {
    return { ok: false, error: '推荐文档 URL 的职位 ID 与顶部职位名称不对应' }
  }
  const platformJobId = identified[0]?.id
  if (evidence.platformJobId && evidence.platformJobId !== platformJobId) {
    return { ok: false, error: '所传职位 ID 与推荐页当前职位不一致' }
  }
  return { ok: true, verification: { ref: evidence.ref, quote, ...(platformJobId ? { platformJobId } : {}),
    level: platformJobId ? 'exact' : 'degraded',
    reason: platformJobId ? '推荐文档 URL jobid 与页面显示职位一致' : '推荐文档职位标题唯一；URL 未暴露可核对的业务 ID' } }
}

export const BOSS_EDUCATION_OPTIONS = new Set(['初中及以下', '中专/中技', '高中', '大专', '本科', '硕士', '博士'])
export const BOSS_EXPERIENCE_OPTIONS = new Set(['在校/应届', '1年以内', '1-3年', '3-5年', '5-10年', '10年以上'])

const bossFilterClickable = (item: any, page: any) => item?.ref
  && !['hidden', 'invisible', 'blocked_by_dialog', 'occluded', 'disabled'].some(state => Array.isArray(item.states) && item.states.includes(state))
  && (!item.bounds || !page?.viewport || item.bounds.width > 0 && item.bounds.height > 0 && item.bounds.y < page.viewport.height && item.bounds.y + item.bounds.height > 0)

export function bossFilterPanel(page: any) {
  const items = (page?.items ?? []).filter((item: any) => bossFilterClickable(item, page))
  const confirm = items.find((item: any) => normalized(item.name) === '确定' && (!item.bounds || item.bounds.y > 100))
  const clear = items.find((item: any) => normalized(item.name) === '清除' && (!item.bounds || item.bounds.y > 100))
  return confirm && clear ? { confirm, clear, items } : undefined
}

export class BossSearchEvidence extends StandardSearchEvidence {
  override control(page: any, ref: string) {
    const item = page?.items?.find((row: any) => row.ref === ref)
    if (item && bossFilterClickable(item, page)) {
      const name = normalized(item.name)
      const panel = bossFilterPanel(page)
      if ((!item.bounds || item.bounds.y <= 120) && /^筛选(?:\s*[·•\d]+)?$/.test(name)) {
        return { kind: 'filter_open' as const, active: true, selected: false, expanded: !!panel }
      }
      if (panel) {
        if (item.ref === panel.confirm.ref) return { kind: 'confirm' as const, active: true, selected: false, expanded: false }
        const selected = Array.isArray(item.states) && item.states.includes('selected')
        if (BOSS_EDUCATION_OPTIONS.has(name)) return { kind: 'filter' as const, field: 'education' as const, active: true, selected, expanded: false }
        if (BOSS_EXPERIENCE_OPTIONS.has(name)) return { kind: 'filter' as const, field: 'experience' as const, active: true, selected, expanded: false }
      }
    }
    return super.control(page, ref)
  }
  position(page: any, job: Pick<GreetingJob, 'jobId' | 'jobName' | 'platformJobs'>, proof: PositionEvidence) {
    return verifyBossDocumentPosition(page, job, proof)
  }
}
