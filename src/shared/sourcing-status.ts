import { modelErrorText } from './model-error.js'
import { PLATFORMS } from './workbench.js'
import type { SourcingRun } from './sourcing.js'
import { greetingNotice } from './communication.js'

const INTERNAL_CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g

function stripInternalCodes(text: string): string {
  return text
    .replace(/^(?:(?:Mcp)?Error:\s*)+/i, '')
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+:\s*/g, '')
    .replace(INTERNAL_CODE, '')
    .replace(/[：:]\s*(?=[；;]|$)/g, '')
    .replace(/([；;])\s*[；;]+/g, '$1')
    .replace(/^\s*[；;：:]+\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export const MAX_SUMMARY_CHARS = 72

export function truncateSummary(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(oneLine)
  return chars.length > MAX_SUMMARY_CHARS ? `${chars.slice(0, MAX_SUMMARY_CHARS - 1).join('')}…` : oneLine
}

const KNOWN_ERROR_SUMMARIES: [RegExp, string][] = [
  [/kQuotaBytes|QUOTA_EXCEEDED/i, 'Chrome 薪招扩展本地存储已满，请刷新或清理扩展存储后重试'],
  [/CAPTURE_STORAGE_FULL/, '系统临时图片缓存已满，未能继续读取简历'],
  [/RESUME_IMAGE_BUDGET_EXCEEDED/, '单份简历图片体积过大，已超过读取上限'],
  [/RESUME_CANVAS_AMBIGUOUS/, '未能唯一识别简历画布区域'],
  [/RESUME_IMAGE_GEOMETRY_INVALID/, '简历画布尺寸异常，未能完成截取'],
  [/CANVAS_UNREADABLE/, '简历图片画布未能读取，未能完整识别该简历'],
  [/RESUME_IMAGE_REPEATED_UNREADABLE/, '连续 3 份简历图片未能识别或核验，系统已停止寻聘'],
  [/RESUME_IMAGE_UNREADABLE|RESUME_IMAGE_TRANSCRIPTION_INVALID|RESUME_IMAGE_INCOMPLETE/, '简历图片未能完整识别'],
  [/RESUME_BROWSER_CAPABILITY_MISSING/, '薪招扩展缺少简历读取能力，请升级扩展后重试'],
  [/CANDIDATE_EVIDENCE_CHANGED/, '评估期间简历图片或滚动位置变化，系统未能核验原简历'],
  [/CANDIDATE_EVIDENCE_INVALID|CANDIDATE_EVIDENCE_UNREADABLE/, '候选人信息未能通过原文核验'],
  [/SOURCING_ASSESSMENT_REPEATED_INVALID/, '连续 3 位候选人的 AI 评分未通过核验，本轮已停止'],
  [/SOURCING_ASSESSMENT_INCOMPLETE[\s\S]*(?:TURN_BUDGET|REPEATED_FAILURE|EVIDENCE_MISSING)/, 'AI 评估简历多次未通过核验，本轮已中断'],
  [/CAPTURE_STORAGE_FAILED|ARTIFACT_TRANSFER_INVALID|RESUME_IMAGE_CAPTURE_FAILED/, '系统读取简历图片失败'],
  [/LOCAL_OCR_TIMEOUT/, '本地文字识别超时，未能完成简历读取'],
  [/LOCAL_OCR_ABORTED/, '本地文字识别已取消'],
  [/SOURCING_POSITION_SELECTION_STALLED|boss_job_selection_stalled/, '系统未能完成推荐职位切换'],
  [/boss_job_choices_ambiguous/, '系统找到多个匹配职位，未能确认目标职位'],
  [/boss_job_choice_missing/, '系统未在平台职位列表中找到目标职位'],
  [/boss_job_selector_missing/, '系统未能识别职位切换入口'],
  [/boss_filters_not_applied/, '系统未能自动应用平台筛选条件'],
  [/boss_unexpected_startup_dialog/, '平台弹窗阻挡了推荐页，系统未能自动恢复'],
  [/boss_list_has_dialog/, '平台弹窗阻挡了候选人列表，请关闭弹窗后重试'],
  [/PAGE_DIALOG_BLOCKED/, '平台弹窗阻挡了当前操作，请关闭弹窗后重试'],
  [/ELEMENT_OCCLUDED/, '页面有弹窗或浮层遮挡了操作按钮，请关闭遮挡后重试'],
  [/ELEMENT_NOT_IN_VIEWPORT/, '目标按钮不在当前可视区域内，未能完成点击'],
  [/ELEMENT_HIDDEN|ELEMENT_DISABLED/, '目标按钮当前不可见或不可点击，请检查页面状态'],
  [/ELEMENT_NOT_FOUND/, '页面结构可能已变化，未能定位到目标按钮'],
  [/boss_greeting_owner_missing/, '打招呼前未能核对当前候选人姓名与卡片归属，已停止以避免误发'],
  [/boss_greeting_card_changed/, '返回列表后未能重新定位当前候选人卡片，已停止以避免误发'],
  [/boss_resume_detail_not_loaded/, '候选人简历详情未能加载完成'],
  [/boss_resume_close_unconfirmed/, '关闭候选人简历弹窗后未能确认返回列表'],
  [/boss_recommendation_not_ready/, '推荐列表未能加载完成'],
  [/BOSS_FRAME_INTERACTION_UNSUPPORTED/, '当前 BOSS 页面结构暂不支持自动操作'],
  [/list_no_progress|连续滚动后未出现新人/, '多次滚动仍未加载到新候选人'],
  [/MODEL_TURN_TIMEOUT|模型.*响应超时/, 'AI 响应超时，本轮处理已中断'],
  [/BROWSER_AGENT_MODEL_CONFIG_INVALID|ASSESSMENT_MODEL_CONFIG_INVALID/, 'AI 模型配置异常，请检查模型设置后重试'],
  [/BROWSER_AGENT_REASONING_UNSUPPORTED/, '当前 AI 模型不支持该思考参数，请调整模型设置'],
  [/BROWSER_AGENT_MODEL_|模型.*调用异常/, 'AI 未能完成本轮分析'],
  [/SOURCING_ASSESSMENT_INCOMPLETE/, 'AI 未能完成当前简历的匹配评估'],
  [/SOURCING_SAFETY_LIMIT_REACHED|TASK_DAILY_LIMIT_REACHED|DAILY_LIMIT/, '已触发安全频率或每日上限，已暂停以保护账号'],
  [/SOURCING_SEARCH_UNSUPPORTED|PLATFORM_CAPABILITY_UNSUPPORTED/, '当前招聘平台暂不支持该寻聘方式'],
  [/SOURCING_GREETING_NOT_AUTHORIZED/, '尚未获得打招呼授权，已停止自动沟通'],
  [/SOURCING_DURATION_BUDGET|BROWSER_AGENT_DURATION_BUDGET/, '本轮寻聘已达到最长运行时长上限，已自动停止'],
  [/BROWSER_AGENT_CONTEXT_BUDGET/, '单轮分析上下文超出模型上限，已自动停止'],
  [/BROWSER_AGENT_TASK_EXPIRED/, '浏览器任务已过期，请重新开始寻聘'],
  [/BROWSER_AGENT_DISCONNECTED|LOCAL_CONNECTION_WATCH_FAILED/, '浏览器扩展连接已断开，请重新连接后重试'],
  [/BROWSER_AGENT_BUSY|BROWSER_AGENT_QUEUE_FULL/, '浏览器正被其他任务占用，请稍候重试'],
  [/BROWSER_CONNECTION_TIMEOUT|BROWSER_AGENT_TASK_CONTROL_TIMEOUT/, '连接浏览器扩展超时，请检查扩展是否启用'],
  [/BROWSER_AGENT_OWNERSHIP_CHANGED|CONTEXT_CHANGED/, '当前浏览器标签页或会话已切换，已安全停止'],
  [/BROWSER_EXTENSION_NOT_INSTALLED|EXTENSION_AUTH_REQUIRED|BROWSER_AGENT_TOKEN_INVALID/, '薪招扩展未安装或连接凭证失效，请重新连接'],
  [/ACTION_REF_BLOCKED|ACTION_REF_INVALID|RESUME_ACTION_REF_BLOCKED|RESUME_ACTION_REF_INVALID/, '未能安全定位页面按钮，已停止以避免误操作'],
  [/PAGE_ACTION_REPEAT_BLOCKED|BROWSER_RETRY_BLOCKED/, '同一操作连续失败已暂停，请检查页面状态'],
  [/SNAPSHOT_EXPIRED|PAGE_CHANGED/, '页面状态变化过快，未能稳定操作当前页面'],
  [/PAGE_ERROR/, '招聘平台页面加载报错，请刷新页面后重试'],
  [/PLATFORM_LOGIN_REQUIRED/, '请在招聘平台完成登录或验证后再开始寻聘'],
  [/boss_position_unverified|核对推荐职位和筛选/, '系统未能确认推荐职位和筛选条件'],
  [/NO_PROGRESS_BUDGET|连续恢复仍无新进展/, '系统多次尝试恢复页面，仍未能继续寻聘'],
  [/BROWSER_AGENT_TURN_BUDGET/, '页面自动恢复已达本轮上限，已停止'],
  [/PLUGIN_TOOL_PIPELINE_ERROR/, '浏览器扩展通道异常中断，请在扩展页检查后重试'],
  [/GATEWAY_FAILED|TOOL_FAILED|TOOL_ERROR/, '浏览器工具执行失败，请检查扩展和页面状态'],
]

// 只把服务返回的错误内容交给摘要模型，去掉模型路由名及宿主追加的流程信息。
export function modelCallNotice(detail: string) {
  const failed = /BROWSER_AGENT_MODEL_FAILED:\s*(?:model=[^\s；;]+\s*)?([\s\S]*)/.exec(detail)
  if (!failed) return
  return modelErrorText(failed[1]!.split(/；(?:停止环节|最近固定流程问题)：/)[0]!) || '模型调用失败'
}

export function conciseModelSummary(value?: string) {
  if (!value) return
  const summary = modelErrorText(value).replace(/\s+/g, ' ').trim()
  if (!/[\u4e00-\u9fff]/.test(summary) || /[\w./-]{12,}|\[地址\]|\[凭据\]/.test(summary)) return
  if (Array.from(summary).length <= MAX_SUMMARY_CHARS - 10) return summary
  const first = summary.split(/[。！？；]/)[0]?.trim()
  if (first && Array.from(first).length <= MAX_SUMMARY_CHARS - 10) return first
}

// 仅用宿主通用错误类别兜底。没有摘要时不展示英文响应，也不根据 HTTP 状态猜测原因。
function modelErrorSummary(detail: string, summary?: string) {
  const message = modelCallNotice(detail)
  if (!message) return
  const concise = conciseModelSummary(summary)
  if (concise) return concise
  const code = /^([A-Z_]+)\b/.exec(message)?.[1]
  switch (code) {
    case 'ACCOUNT_QUOTA': case 'QUOTA': return '模型可用额度已用完。'
    case 'RATE_LIMIT': return '模型服务暂时限制了请求频率。'
    case 'AUTH': case 'INVALID_CREDENTIAL': return '模型服务身份验证失败。'
    case 'TIMEOUT': return '模型服务响应超时。'
    case 'MALFORMED_RESPONSE': case 'INVALID_RESPONSE': return '模型返回的内容格式有误。'
    default: return conciseModelSummary(message) || '模型调用失败，本轮分析未完成。'
  }
}

export function sourcingChannelReason(detail: string, summary?: string): string {
  const failed = modelErrorSummary(detail, summary)
  if (failed) return failed
  if (/kQuotaBytes|QUOTA_EXCEEDED/i.test(detail)) return 'Chrome 薪招扩展本地存储已满，请刷新或清理扩展存储后重试'
  if (/CAPTURE_STORAGE_FULL/.test(detail)) return '系统临时图片缓存已满，未能继续读取简历'
  if (/CANVAS_UNREADABLE/.test(detail)) return '简历图片画布未能读取，未能完整识别该简历'
  if (/PLUGIN_TOOL_PIPELINE_ERROR/.test(detail)) {
    const tail = detail.split('\n').map(s => s.trim()).filter(Boolean).pop()?.replace(/^PLUGIN_TOOL_PIPELINE_ERROR:\s*/, '') ?? ''
    if (!tail || /^PLUGIN_TOOL_PIPELINE_ERROR$/.test(tail)) return '浏览器扩展通道异常中断，请在扩展页检查后重试'
    return `浏览器扩展通道异常：${truncateSummary(tail)}`
  }
  if (/^(?:This|The) operation was aborted\.?$/i.test(detail.trim()) || /BROWSER_AGENT_CANCELLED|操作已取消/.test(detail)) {
    return '已手动停止本轮寻聘，已有结果已保留'
  }
  if (/no current window/i.test(detail)) {
    return 'Chrome 当前没有打开的浏览器窗口，请先打开一个 Chrome 窗口后重试'
  }
  if (/SOURCING_ASSESSMENT_REPEATED_INVALID/.test(detail)) {
    return '连续 3 位候选人的 AI 评分未通过核验，已停止；已有结果已保留'
  }
  if (/SOURCING_ASSESSMENT_INCOMPLETE/.test(detail) && /BROWSER_AGENT_(?:TURN_BUDGET|REPEATED_FAILURE)/.test(detail)) {
    return stripInternalCodes(detail.replace(/(?:SOURCING_ASSESSMENT_INCOMPLETE:\s*)?BROWSER_AGENT_(?:TURN_BUDGET|REPEATED_FAILURE)(?::[^；;]*)?/, 'AI 评估简历多次未通过核验，本轮已停止；已有结果已保留'))
  }
  if (/BROWSER_AGENT_(?:TURN|NO_PROGRESS)_BUDGET/.test(detail)) {
    const reason = /list_no_progress/.test(detail) ? '候选列表连续滚动后未出现新人，自动恢复已停止'
      : /NO_PROGRESS_BUDGET/.test(detail) ? '浏览器连续恢复仍无新进展，已停止'
      : '浏览器自动恢复已达本轮上限，已停止'
    return stripInternalCodes(detail.replace(/BROWSER_AGENT_(?:TURN|NO_PROGRESS)_BUDGET:[^；]*(?:；最近固定流程问题：[^；]*)?/, `${reason}；已有结果已保留`))
  }
  if (/BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE)/.test(detail)) {
    const model = /\bmodel=([^\s；;]+)/.exec(detail)?.[1]
    const who = model ? `当前模型（${model}）` : '当前模型'
    const reason = /BROWSER_AGENT_MODEL_TURN_TIMEOUT/.test(detail)
      ? `${who}响应超时，本轮已停止，已有结果已保留`
      : /BROWSER_AGENT_MODEL_INCOMPLETE:[^\s；;]*\s*max-tokens/.test(detail)
        ? `${who}输出超过长度上限被截断，本轮已停止，已有结果已保留`
        : `${who}响应未完整结束，本轮已停止，已有结果已保留`
    return stripInternalCodes(detail.replace(/(?:SOURCING_ASSESSMENT_INCOMPLETE:\s*)?BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE)(?::[^；;]*)?/, reason))
  }
  if (/BROWSER_AGENT_REPEATED_FAILURE/.test(detail) && /SOURCING_ASSESSMENT_EVIDENCE_MISSING/.test(detail)) {
    return '候选人评分引用连续未通过原文核验，已停止该渠道，本次候选人未保存。'
  }
  const cleaned = stripInternalCodes(greetingNotice(detail))
  if (!cleaned) {
    const known = KNOWN_ERROR_SUMMARIES.find(([pattern]) => pattern.test(detail))?.[1]
    if (known) return known
  }
  return cleaned
}

function readableFallbackReason(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = sourcingChannelReason(raw)
    .replace(/；?最近固定流程问题：[^；;]*/g, '')
    .replace(/；?停止环节：[^；;]*/g, '')
    .replace(/[，,；;]?\s*(?:已有结果已保留|已保留结果并停止|尚无已完成评估|请查看渠道停止原因)/g, '')
    .replace(/^本轮已(?:初筛|评估)[^；;]*[；;]\s*/, '')
    .replace(/^(?:猎聘|BOSS\s*直聘|前程无忧)\s*[：:·]\s*/, '')
    .replace(/^[；;，,。.:\s]+|[；;，,。.:\s]+$/g, '')
    .trim()
  if (cleaned.length >= 4 && !/^(?:猎聘|BOSS\s*直聘|前程无忧)$/.test(cleaned)) {
    return truncateSummary(cleaned)
  }
  return undefined
}

/** Older tasks stored a generic summary; their channel records retain the cause. */
export function sourcingRunNotice(run: Pick<SourcingRun, 'detail' | 'channels'>): string {
  const failed = run.channels.find(c => ['failed', 'stopped'].includes(c.status) && modelCallNotice(c.detail))
  if (failed) return `${PLATFORMS[failed.platform].label} · ${sourcingChannelReason(failed.detail, failed.errorSummary)}`
  if (!/请查看渠道停止原因/.test(run.detail)) return sourcingChannelReason(run.detail)
  const reasons = run.channels.filter(channel => ['stopped', 'failed'].includes(channel.status))
    .map(channel => `${PLATFORMS[channel.platform].label}：${sourcingChannelReason(channel.detail, channel.errorSummary)}`)
  return reasons.join('；') || stripInternalCodes(run.detail)
}

// Prefer the raw channel receipt. Historical summaries may have dropped the handoff code.
export function sourcingConclusion(run: SourcingRun) {
  const channel = run.channels.find(c => ['failed', 'stopped'].includes(c.status) && c.detail && !c.detail.includes('尚未开始'))
  const detail = [channel?.detail, run.detail].join('；')
  const platform = channel && PLATFORMS[channel.platform]?.label
  const result = <T extends string>(label: T, reason: string, attention = true) =>
    ({ label, reason: platform ? `${platform} · ${reason}` : reason, attention })
  if (run.status === 'completed') {
    return /已无更多结果/.test(detail) ? result('本轮结束', run.sourceMode === 'search' ? '当前筛选条件下，平台已无更多搜索结果' : '当前筛选条件下，平台已无更多推荐', false) : undefined
  }
  if (!['failed', 'stopped', 'unknown'].includes(run.status)) return
  if (run.status === 'unknown' || /OUTCOME_UNKNOWN|RESULT_UNKNOWN/.test(detail))
    return result('结果待核对', '平台操作结果尚未确认，已停止自动执行，避免重复操作')
  if (/触发风控保护/.test(detail)) return result('已自动暂停', '请先在平台完成安全验证或等待限制解除，再手动开始寻聘')
  if (/已手动停止|用户手动停止|BROWSER_AGENT_CANCELLED|操作已取消/.test(detail)) return result('手动停止', '本轮寻聘已按你的操作停止', false)
  if (/需要登录或验证|登录已失效/.test(detail))
    return result('需处理', '请在招聘平台完成登录或验证后再开始寻聘')
  if (/no current window|当前没有打开的浏览器窗口/i.test(detail))
    return result('需处理', '请先打开浏览器窗口，再开始寻聘')
  const modelError = modelErrorSummary(channel?.detail ?? '', channel?.errorSummary) ?? modelErrorSummary(run.detail)
  if (modelError) {
    const notice = result('异常中断', modelError)
    return { ...notice, reason: truncateSummary(notice.reason) }
  }
  if (/BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE)/.test(detail))
    return result('异常中断', sourcingChannelReason(channel?.detail || run.detail))
  const phase = /停止环节：([^；\n]{1,24})/.exec(detail)?.[1]
  return result('异常中断', KNOWN_ERROR_SUMMARIES.find(([pattern]) => pattern.test(detail))?.[1]
    ?? readableFallbackReason(channel?.detail)
    ?? readableFallbackReason(run.detail)
    ?? (phase ? `系统在「${phase}」环节中断` : '系统未能完成本轮寻聘'))
}
