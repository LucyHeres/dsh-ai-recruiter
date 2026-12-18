import type { AgentBrowserCall } from '../../agent-browser-tools.js'
import { normalized, statesOf } from '../../page-actions.js'

export const JOB51_RECOMMENDATION_ROUTE = '前程无忧（51job）人才望远镜（推荐页）：只在 entryUrl（/Revision/talent/search-recommend）寻聘，不跳转到人才搜索。先核对顶部左侧职位标签（menu-item.is-active）是否为目标招聘职位；已正确选中则直接复用，需切换时点击对应职位标签。筛选可通过「高级筛选」弹窗配置学历与工作年限，设置后点击弹窗「确定」关闭。点击候选人卡片会在新标签页打开 /Revision/talent/resume/detail 简历详情，阅读完成后返回列表继续；推荐耗尽时引用页面末尾提示结束，不转搜索。'

export const JOB51_SEARCH_ROUTE = '前程无忧（51job）人才搜索（/Revision/talent/search）：先核对搜索栏左侧的当前职位标签（cur_selected_job_tag）是否为目标招聘职位；如需切换，点击该职位标签打开下拉面板并选择目标职位（可在下拉面板内的「请输入职位名」输入框检索）。随后按需配置「工作年限」「居住地」「学历要求」筛选，点击「搜索」按钮执行检索并核验结果。如出现「知道了」新手引导提示，先点击关闭再继续操作。'

const editable = (item: any) => ['input', 'textarea'].includes(String(item?.tagName).toLowerCase()) || ['textbox', 'searchbox'].includes(item?.role)
const readable = (item: any) => !statesOf(item).some(state => ['hidden', 'invisible', 'blocked_by_dialog'].includes(state))

/** 控制 51job 推荐页与搜索页的职位选择交互路径。 */
export class Job51PositionRoute {
  private menu?: { tabId: number; documentId?: string; snapshotId: string; trigger: any }
  private selector?: Job51PositionRoute['menu']
  constructor(private readonly names: string[], private readonly hints = JOB51_RECOMMENDATION_ROUTE) {}

  private trigger(item: any): boolean {
    const label = normalized(item?.name)
    return readable(item) && !editable(item) && (label === '不限职位' || label === '选择职位' || label === '添加关注职位'
      || this.names.includes(label))
  }
  private samePage(call: AgentBrowserCall, page: any) {
    return this.menu && this.menu.tabId === call.args.tabId && (!this.menu.documentId || this.menu.documentId === page?.documentId)
  }
  assertInput(call: AgentBrowserCall, page: any) {
    if (call.readOnly || !['browser_click', 'browser_hover', 'browser_type', 'browser_select_option', 'browser_press_key'].includes(call.name)) return
    const target = page?.items?.find((item: any) => item.ref === call.args.ref)
    if (!target || this.samePage(call, page)) return
    const label = normalized([target.name, target.placeholder, target.description].filter(Boolean).join(' '))
    if (editable(target) && /请输入职位名/.test(label) && !this.menu) {
      throw new Error(`SOURCING_POSITION_ROUTE_REQUIRED: ${this.hints}`)
    }
  }
  allowsChoice(call: AgentBrowserCall, page: any): boolean {
    if (!['browser_click', 'browser_hover'].includes(call.name)) return false
    const item = page?.items?.find((row: any) => row.ref === call.args.ref)
    if (!item || !readable(item) || editable(item) || item.href) return false
    const label = normalized(item.name)
    return this.trigger(item) || this.isSelectedTrigger(call.args.tabId, page, item.ref)
      || (!!this.samePage(call, page) && this.names.some(name => label === name || label.startsWith(`${name} `)))
  }
  isSelectedTrigger(tabId: number, page: any, ref: string): boolean {
    const anchor = this.selector, item = page?.items?.find((row: any) => row.ref === ref)
    if (this.menu || !anchor || anchor.tabId !== tabId || anchor.documentId && anchor.documentId !== page?.documentId
      || !item || !readable(item) || editable(item) || item.href || statesOf(item).includes('expanded')
      || !this.names.includes(normalized(item.name || item.value))) return false
    if (anchor.trigger.elementId && item.elementId === anchor.trigger.elementId) return true
    if (page.snapshotId === anchor.snapshotId && ref === anchor.trigger.ref) return true
    const a = anchor.trigger.bounds, b = item.bounds
    return !!a && !!b && [a.x, a.y, a.width, a.height, b.x, b.y, b.width, b.height].every(Number.isFinite)
      && Math.abs(a.x - b.x) <= 4 && Math.abs(a.y - b.y) <= 4 && Math.abs(a.height - b.height) <= 4
  }
  async dispatch(call: AgentBrowserCall, page: any, dispatch: () => Promise<any>, verifiedTrigger = false) {
    if (call.readOnly) return dispatch()
    const item = page?.items?.find((row: any) => row.ref === call.args.ref)
    const opens = ['browser_click', 'browser_hover'].includes(call.name) && item
      && (verifiedTrigger || this.trigger(item) || this.isSelectedTrigger(call.args.tabId, page, item.ref))
    const prior = this.menu
    const keepsMenu = call.name === 'browser_type' && item && this.samePage(call, page)
    this.menu = undefined
    const result = await dispatch()
    if (opens) {
      this.menu = { tabId: call.args.tabId, documentId: page?.documentId, snapshotId: page.snapshotId, trigger: structuredClone(item) }
      this.selector = this.menu
    } else if (keepsMenu) {
      this.menu = prior
    }
    return result
  }
}
