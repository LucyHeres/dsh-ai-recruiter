import { PLATFORMS } from './workbench.js'
import type { SourcingRun } from './sourcing.js'
import { greetingNotice } from './communication.js'

export function sourcingChannelReason(detail: string): string {
  if (/BROWSER_AGENT_(?:TURN|NO_PROGRESS)_BUDGET/.test(detail)) {
    const reason = /list_no_progress/.test(detail) ? '候选列表连续滚动后未出现新人，自动恢复已停止'
      : /NO_PROGRESS_BUDGET/.test(detail) ? '浏览器连续恢复仍无新进展，已停止'
      : '浏览器自动恢复已达本轮上限，已停止'
    return detail.replace(/BROWSER_AGENT_(?:TURN|NO_PROGRESS)_BUDGET:[^；]*(?:；最近固定流程问题：[^；]*)?/, `${reason}；已有结果已保留，可检查平台页面后再次开始寻聘`)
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
