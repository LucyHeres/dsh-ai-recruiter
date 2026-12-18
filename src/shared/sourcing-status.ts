import { PLATFORMS } from './workbench.js'
import type { SourcingRun } from './sourcing.js'
import { greetingNotice } from './communication.js'

const INTERNAL_CODE = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g

function stripInternalCodes(text: string): string {
  return text
    .replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+:\s*/g, '')
    .replace(INTERNAL_CODE, '')
    .replace(/[：:]\s*(?=[；;]|$)/g, '')
    .replace(/([；;])\s*[；;]+/g, '$1')
    .replace(/^\s*[；;：:]+\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

export function sourcingChannelReason(detail: string): string {
  if (/CAPTURE_STORAGE_FULL/.test(detail)) return '系统临时图片缓存已满，未能继续读取简历'
  if (/^(?:This|The) operation was aborted\.?$/i.test(detail.trim())) {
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
  if (/BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE|FAILED)/.test(detail)) {
    const model = /\bmodel=([^\s；;]+)/.exec(detail)?.[1]
    const who = model ? `当前模型（${model}）` : '当前模型'
    const reason = /BROWSER_AGENT_MODEL_TURN_TIMEOUT/.test(detail)
      ? `${who}响应超时，本轮已停止，已有结果已保留`
      : /BROWSER_AGENT_MODEL_INCOMPLETE:[^\s；;]*\s*max-tokens/.test(detail)
        ? `${who}输出超过长度上限被截断，本轮已停止，已有结果已保留`
        : /BROWSER_AGENT_MODEL_FAILED/.test(detail)
          ? `${who}调用异常，本轮已停止；请检查模型配置后重试`
          : `${who}响应未完整结束，本轮已停止，已有结果已保留`
    return stripInternalCodes(detail.replace(/(?:SOURCING_ASSESSMENT_INCOMPLETE:\s*)?BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE|FAILED)(?::[^；;]*)?/, reason))
  }
  if (/BROWSER_AGENT_REPEATED_FAILURE/.test(detail) && /SOURCING_ASSESSMENT_EVIDENCE_MISSING/.test(detail)) {
    return '候选人评分引用连续未通过原文核验，已停止该渠道，本次候选人未保存。'
  }
  return stripInternalCodes(greetingNotice(detail))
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
  return cleaned.length >= 4 && /[\u4e00-\u9fff]/.test(cleaned) ? cleaned : undefined
}

/** Older tasks stored a generic summary; their channel records retain the cause. */
export function sourcingRunNotice(run: Pick<SourcingRun, 'detail' | 'channels'>): string {
  if (!/请查看渠道停止原因/.test(run.detail)) return sourcingChannelReason(run.detail)
  const reasons = run.channels.filter(channel => ['stopped', 'failed'].includes(channel.status))
    .map(channel => `${PLATFORMS[channel.platform].label}：${sourcingChannelReason(channel.detail)}`)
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
  if (/已手动停止|用户手动停止/.test(detail)) return result('手动停止', '本轮寻聘已按你的操作停止', false)
  if (/需要登录或验证|登录已失效/.test(detail))
    return result('需处理', '请在招聘平台完成登录或验证后再开始寻聘')
  if (/no current window|当前没有打开的浏览器窗口/i.test(detail))
    return result('需处理', '请先打开浏览器窗口，再开始寻聘')
  const reasons: [RegExp, string][] = [
    [/CANDIDATE_EVIDENCE_CHANGED/, '评估期间简历图片或滚动位置变化，系统未能核验原简历'],
    [/RESUME_IMAGE_REPEATED_UNREADABLE/, '连续 3 份简历图片未能识别或核验，系统已停止寻聘'],
    [/SOURCING_ASSESSMENT_REPEATED_INVALID/, '连续 3 位候选人的 AI 评分未通过核验，本轮已停止'],
    [/SOURCING_ASSESSMENT_INCOMPLETE[\s\S]*(?:TURN_BUDGET|REPEATED_FAILURE|EVIDENCE_MISSING)/, 'AI 评估简历多次未通过核验，本轮已中断'],
    [/CAPTURE_STORAGE_FULL/, '系统临时图片缓存已满，未能继续读取简历'],
    [/CAPTURE_STORAGE_FAILED|ARTIFACT_TRANSFER_INVALID|RESUME_IMAGE_CAPTURE_FAILED/, '系统读取简历图片失败'],
    [/boss_job_selection_stalled/, '系统未能完成推荐职位切换'],
    [/boss_job_choices_ambiguous/, '系统找到多个匹配职位，未能确认目标职位'],
    [/boss_job_choice_missing/, '系统未在平台职位列表中找到目标职位'],
    [/boss_job_selector_missing/, '系统未能识别职位切换入口'],
    [/boss_unexpected_startup_dialog/, '平台弹窗阻挡了推荐页，系统未能自动恢复'],
    [/boss_list_has_dialog/, '平台弹窗阻挡了候选人列表，请关闭弹窗后重试'],
    [/boss_greeting_owner_missing/, '打招呼前未能核对当前候选人姓名与卡片归属，已停止以避免误发'],
    [/boss_greeting_card_changed/, '返回列表后未能重新定位当前候选人卡片，已停止以避免误发'],
    [/boss_resume_detail_not_loaded/, '候选人简历详情未能加载完成'],
    [/boss_resume_close_unconfirmed/, '关闭候选人简历弹窗后未能确认返回列表'],
    [/boss_recommendation_not_ready/, '推荐列表未能加载完成'],
    [/list_no_progress|连续滚动后未出现新人/, '多次滚动仍未加载到新候选人'],
    [/MODEL_TURN_TIMEOUT|模型.*响应超时/, 'AI 响应超时，本轮处理已中断'],
    [/BROWSER_AGENT_MODEL_|模型.*调用异常/, 'AI 未能完成本轮分析'],
    [/SOURCING_ASSESSMENT_INCOMPLETE/, 'AI 未能完成当前简历的匹配评估'],
    [/boss_position_unverified|核对推荐职位和筛选/, '系统未能确认推荐职位和筛选条件'],
    [/NO_PROGRESS_BUDGET|连续恢复仍无新进展/, '系统多次尝试恢复页面，仍未能继续寻聘'],
    [/BROWSER_AGENT_TURN_BUDGET/, '页面自动恢复已达本轮上限，已停止'],
  ]
  const phase = /停止环节：([^；\n]{1,24})/.exec(detail)?.[1]
  return result('异常中断', reasons.find(([pattern]) => pattern.test(detail))?.[1]
    ?? readableFallbackReason(channel?.detail)
    ?? readableFallbackReason(run.detail)
    ?? (phase ? `系统在「${phase}」环节中断` : '系统未能完成本轮寻聘'))
}
