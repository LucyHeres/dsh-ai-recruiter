import type { AgentBrowserTools } from '../../agent-browser-tools.js'
import type { PositionEvidence, PositionOutcome } from '../../position-evidence.js'
import type { GreetingJob } from '../../../shared/workbench.js'
import type { SourcingSearchFilters } from '../../../shared/sourcing.js'
import type { FilterProof, SearchControl, SearchEvidence } from '../types.js'
import { normalized, readableIdentityRef, statesOf } from '../../page-actions.js'
import { positionBusinessIds } from '../../position-controls.js'

const classes = (node: any): string[] => String(node?.attributes?.class ?? '').split(/\s+/).filter(Boolean)
const hasClass = (node: any, name: string) => classes(node).some(token => token === name || token.startsWith(`${name}--`))
const selectedClass = (node: any) => classes(node).some(token => /^(?:is-active|active|selected|checked)(?:--|$)/.test(token))
const compact = (value: unknown) => normalized(value).replace(/\s+/g, '').toLowerCase()
const readable = (item: any) => item?.ref && !statesOf(item).some(s => ['hidden', 'invisible', 'blocked_by_dialog'].includes(s))

/** 解析 51job 推荐页与搜索页的职位选择、筛选与搜索控件。 */
export function job51SearchControl(item: any, detail: any, mode: 'recommend' | 'search'): SearchControl | undefined {
  if (!item) return
  const own = detail?.element
  const nodes = detail ? [own, ...(detail.ancestors ?? [])].filter(Boolean) : []
  const editable = ['input', 'textarea'].includes(String(own?.tagName ?? '').toLowerCase()) || ['textbox', 'searchbox'].includes(item.role)
  const visible = own?.visible !== false && own?.css?.display !== 'none' && own?.css?.visibility !== 'hidden' && readable(item)
  const active = visible && own?.css?.pointerEvents !== 'none' && !statesOf(item).includes('disabled')
  const expanded = nodes.some(node => node.attributes?.['aria-expanded'] === 'true')
  const selected = visible && (statesOf(item).some(s => ['selected', 'checked', 'current'].includes(s)) || (own ? selectedClass(own) : false))
  const label = normalized(item.name)

  if (mode === 'recommend') {
    const inPositionBar = nodes.some(n => hasClass(n, 'eh-position') || hasClass(n, 'menu-item_wrap') || hasClass(n, 'menu-item_drag'))
    if (!editable && inPositionBar && label && label !== '添加关注职位') {
      const isMenuItem = own ? hasClass(own, 'menu-item') : false
      const tabSelected = selected || (isMenuItem && selectedClass(own))
      return { kind: 'position', active, expanded, selected: visible && tabSelected }
    }
    if (!editable && /^高级筛选/.test(label) && (!nodes.length || nodes.some(n => hasClass(n, 'recommend_quick_filter') || hasClass(n, 'menubar')))) {
      return { kind: 'filter_open', active, expanded, selected: false }
    }
    if ((own?.tagName === 'button' || item.role === 'button') && label === '确定' && item.dialogRef) {
      return { kind: 'confirm', active, expanded, selected: false }
    }
    return
  }

  // 搜索页（/Revision/talent/search）
  if (!editable && nodes.some(n => hasClass(n, 'cur_selected_job_tag'))) {
    return { kind: 'position', active, expanded, selected: visible && !expanded && label !== '不限职位' }
  }
  if (!editable && (label === '不限职位' || nodes.some(n => hasClass(n, 'el-popover') || hasClass(n, 'job-list') || hasClass(n, 'position-list')))
    && !nodes.some(n => hasClass(n, 'cur_selected_job_tag') || hasClass(n, 'resume-card'))) {
    if (item.role === 'div' || item.role === 'p' || item.role === 'li') {
      return { kind: 'job_option', active, expanded, selected }
    }
  }
  const isButton = own?.tagName === 'button' || item.role === 'button'
  if (isButton && label === '搜索') return { kind: 'search', active, expanded, selected: false }
  if (isButton && /^(?:居住地|期望工作地)/.test(label)) return { kind: 'filter', field: 'city', active, expanded, selected }
  if (isButton && /^工作年限/.test(label)) return { kind: 'filter', field: 'experience', active, expanded, selected }
  if (isButton && /^学历要求/.test(label)) return { kind: 'filter', field: 'education', active, expanded, selected }
  if (isButton && label === '确定') return { kind: 'confirm', active, expanded, selected: false }
}

export class Job51SearchEvidence implements SearchEvidence {
  private names: string[] = []
  constructor(private readonly broker: AgentBrowserTools) {}

  enabled(page: any) {
    try {
      const url = new URL(page.url)
      const path = url.pathname.replace(/\/$/, '')
      return url.origin === 'https://ehire.51job.com'
        && ['/Revision/talent/search-recommend', '/Revision/talent/search', '/Revision/talent/resume/detail'].includes(path)
    } catch { return false }
  }
  private isDetail(page: any) {
    try { return new URL(page.url).pathname.replace(/\/$/, '') === '/Revision/talent/resume/detail' }
    catch { return false }
  }
  private mode(page: any): 'recommend' | 'search' {
    try { return new URL(page.url).pathname.replace(/\/$/, '') === '/Revision/talent/search-recommend' ? 'recommend' : 'search' }
    catch { return 'recommend' }
  }
  async inspect(page: any, refs: string[], signal: AbortSignal, reuse = false) {
    if (this.enabled(page) && refs.length) await this.broker.inspectRefs(page, refs, signal, reuse, true)
  }
  control(page: any, ref: string): SearchControl | undefined {
    if (!this.enabled(page)) return
    const item = page.items?.find((row: any) => row.ref === ref)
    if (!item) return
    const detail = this.broker.getInspection(page, ref)
    return job51SearchControl(item, detail, this.mode(page))
  }
  position(page: any, job: Pick<GreetingJob, 'jobId' | 'jobName' | 'platformJobs'>, proof: PositionEvidence): PositionOutcome | undefined {
    if (this.isDetail(page)) {
      const targets = job.platformJobs?.length ? job.platformJobs : [{ id: '', name: job.jobName || '' }]
      const observed = [...new Set(positionBusinessIds(page))]
      if (observed.length) {
        if (observed.some(id => !targets.some(target => target.id === id))) {
          return { ok: false, error: '详情页 URL 招聘职位 ID 与目标关联冲突' }
        }
        const exact = targets.filter(target => target.id && observed.includes(target.id))
        if (exact.length === 1) {
          return {
            ok: true,
            verification: { ref: proof.ref, quote: exact[0]!.name, level: 'exact', platformJobId: exact[0]!.id, reason: '详情页 URL 招聘职位 ID 与目标关联一致' },
          }
        }
      }
      if (targets.length === 1 && targets[0]!.name) {
        return {
          ok: true,
          verification: { ref: proof.ref, quote: targets[0]!.name, level: 'degraded', reason: '独立详情页由已核验的唯一目标职位列表打开' },
        }
      }
      return { ok: false, error: '详情页未暴露唯一招聘职位 ID，无法确认' }
    }
    const control = this.control(page, proof.ref)
    if (control?.kind !== 'position') return
    const item = readableIdentityRef(page, proof.ref)
    const name = normalized(item.name || item.value)
    const fail = (error: string): PositionOutcome => ({ ok: false, error })
    if (!control.selected) return fail('请先选中目标招聘职位并核对当前职位标签状态')
    if (proof.quote && !compact([item.name, item.value, item.context?.text].filter(Boolean).join(' ')).includes(compact(proof.quote))) {
      return fail('所引原文不在当前顶部招聘职位标签中')
    }
    const targets = job.platformJobs?.length ? job.platformJobs : [{ id: '', name: job.jobName || '' }]
    const matching = targets.filter(target => compact(target.name) === compact(name))
    if (!matching.length) return fail('当前招聘职位与目标职位不一致')
    if (proof.platformJobId && !matching.some(target => target.id === proof.platformJobId)) {
      return fail('所传关联 ID 不属于当前名称匹配的目标职位')
    }
    const observed = [...new Set([...positionBusinessIds(page), ...positionBusinessIds(page, item)])]
    if (observed.some(id => !matching.some(target => target.id === id))) {
      return fail('页面暴露的招聘职位 ID 与目标关联冲突')
    }
    const exact = matching.filter(target => target.id && observed.includes(target.id))
    if (exact.length > 1 || (!exact.length && matching.length !== 1)) {
      return fail('存在同名招聘职位且页面未暴露唯一 ID，无法确认')
    }
    return {
      ok: true,
      verification: {
        ref: proof.ref,
        quote: proof.quote || name,
        level: exact.length === 1 ? 'exact' : 'degraded',
        ...(exact.length === 1 ? { platformJobId: exact[0]!.id } : {}),
        reason: exact.length ? '顶部当前职位及页面招聘职位 ID 一致' : '顶部当前招聘职位显示唯一关联名称；页面未暴露职位 ID',
      },
    }
  }
  async scan(page: any, names: string[], _expected: SourcingSearchFilters, signal: AbortSignal) {
    this.names = names.map(compact)
    if (!this.enabled(page)) return
    const candidateRefs = (page.items ?? []).filter((item: any) => {
      if (!readable(item)) return false
      const label = normalized(item.name)
      if (!label || label.length > 60) return false
      return this.names.includes(compact(label))
        || /^(?:不限职位|高级筛选|工作年限|居住地|学历要求|搜索|确定)/.test(label)
    }).slice(0, 40).map((item: any) => item.ref)
    await this.inspect(page, candidateRefs, signal, true)
  }
  completeFilterProofs<T extends FilterProof>(_page: any, proofs: T[]): T[] {
    return proofs
  }
  filterPage(page: any, _proofs: { ref: string; field: string }[]) {
    return page
  }
  summary(page: any, _expected?: SourcingSearchFilters): Record<string, unknown> {
    if (!this.enabled(page)) return {}
    const positions = (page.items ?? []).flatMap((item: any) => {
      const ctrl = this.control(page, item.ref)
      return ctrl?.kind === 'position' ? [{ ref: item.ref, name: normalized(item.name), selected: ctrl.selected }] : []
    })
    return { mode: this.mode(page), positions }
  }
}
