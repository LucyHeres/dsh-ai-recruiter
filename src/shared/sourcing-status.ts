import { PLATFORMS } from './workbench.js'
import type { SourcingRun } from './sourcing.js'
import { greetingNotice } from './communication.js'

export function sourcingChannelReason(detail: string): string {
  if (/^(?:This|The) operation was aborted\.?$/i.test(detail.trim())) {
    return '已手动停止本轮寻聘，已有结果已保留'
  }
  if (/no current window/i.test(detail)) {
    return 'Chrome 当前没有打开的浏览器窗口，请先打开一个 Chrome 窗口后重试'
  }
  if (/BROWSER_AGENT_(?:TURN|NO_PROGRESS)_BUDGET/.test(detail)) {
    const reason = /list_no_progress/.test(detail) ? '候选列表连续滚动后未出现新人，自动恢复已停止'
      : /NO_PROGRESS_BUDGET/.test(detail) ? '浏览器连续恢复仍无新进展，已停止'
      : '浏览器自动恢复已达本轮上限，已停止'
    return detail.replace(/BROWSER_AGENT_(?:TURN|NO_PROGRESS)_BUDGET:[^；]*(?:；最近固定流程问题：[^；]*)?/, `${reason}；已有结果已保留，可检查平台页面后再次开始寻聘`)
  }
  if (/BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE|FAILED)/.test(detail)) {
    const model = /\bmodel=([^\s；;]+)/.exec(detail)?.[1]
    const who = model ? `当前模型（${model}）` : '当前模型'
    const reason = /BROWSER_AGENT_MODEL_TURN_TIMEOUT/.test(detail)
      ? `${who}响应超时，本轮已停止；免费或慢速思考模型容易卡顿超时，建议更换更快的模型后重试`
      : /BROWSER_AGENT_MODEL_INCOMPLETE:[^\s；;]*\s*max-tokens/.test(detail)
        ? `${who}输出超过长度上限被截断，本轮已停止；思考过程过长的模型容易触发此问题，建议更换模型或精简职位要求后重试`
        : /BROWSER_AGENT_MODEL_FAILED/.test(detail)
          ? `${who}调用异常，本轮已停止；请检查模型配置或更换模型后重试`
          : `${who}响应未完整结束，本轮已停止；建议重试或更换模型后再试`
    return detail.replace(/(?:SOURCING_ASSESSMENT_INCOMPLETE:\s*)?BROWSER_AGENT_MODEL_(?:TURN_TIMEOUT|INCOMPLETE|FAILED)(?::[^；;]*)?/, reason)
  }
  if (/BROWSER_AGENT_REPEATED_FAILURE/.test(detail) && /SOURCING_ASSESSMENT_EVIDENCE_MISSING/.test(detail)) {
    return '候选人评分引用连续未通过原文核验，已停止该渠道，本次候选人未保存。'
  }
  return greetingNotice(detail)
}

/** Older tasks stored a generic summary; their channel records retain the cause. */
export function sourcingRunNotice(run: Pick<SourcingRun, 'detail' | 'channels'>): string {
  if (!/请查看渠道停止原因/.test(run.detail)) return sourcingChannelReason(run.detail)
  const reasons = run.channels.filter(channel => ['stopped', 'failed'].includes(channel.status))
    .map(channel => `${PLATFORMS[channel.platform].label}：${sourcingChannelReason(channel.detail)}`)
  return reasons.join('；') || run.detail
}
