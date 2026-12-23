import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourcingChannelReason, sourcingConclusion, sourcingRunNotice } from '../lib/shared/sourcing-status.js'

test('legacy generic stopped tasks explain the retained channel failure without rewriting history', () => {
  const run = { detail: '本轮已评估 0 人；尚无已完成评估，请查看渠道停止原因', channels: [{ platform: 'liepin', status: 'stopped', detail: 'BROWSER_AGENT_REPEATED_FAILURE: sourcing_select_candidate SOURCING_ASSESSMENT_EVIDENCE_MISSING' }] }
  assert.match(sourcingRunNotice(run), /猎聘：候选人评分引用连续未通过原文核验/)
  assert.match(run.detail, /请查看渠道停止原因/)
  const timeout = { ...run, detail: 'BOSS 页面操作超时，请检查连接' }
  assert.equal(sourcingRunNotice(timeout), timeout.detail)
})

test('browser recovery stops explain what failed without presenting an internal turn counter as account exhaustion', () => {
  const run = { detail: '本轮已初筛 66 人；猎聘：BROWSER_AGENT_TURN_BUDGET: 已达到本次推理轮数上限；最近固定流程问题：list_no_progress；停止环节：定位或读取候选人', channels: [] }
  const notice = sourcingRunNotice(run)
  assert.match(notice, /已初筛 66 人.*候选列表连续滚动后未出现新人.*已有结果已保留/)
  assert.doesNotMatch(notice, /BROWSER_AGENT|list_no_progress|推理轮数/)
})

test('model timeout, truncation and failure stops explain the model cause in readable Chinese', () => {
  const timeout = sourcingRunNotice({ detail: '本轮已初筛 1 人；BOSS 直聘：SOURCING_ASSESSMENT_INCOMPLETE: BROWSER_AGENT_MODEL_TURN_TIMEOUT: model=hy4flash-free；停止环节：匹配分析与保存', channels: [] })
  assert.match(timeout, /当前模型（hy4flash-free）响应超时.*匹配分析与保存/)
  assert.doesNotMatch(timeout, /BROWSER_AGENT|SOURCING_ASSESSMENT_INCOMPLETE|更换|慢速/)

  const truncated = sourcingRunNotice({ detail: '本轮已初筛 0 人；BOSS 直聘：BROWSER_AGENT_MODEL_INCOMPLETE: max-tokens model=hy4flash-free；停止环节：提炼职位要求', channels: [] })
  assert.match(truncated, /当前模型（hy4flash-free）输出超过长度上限被截断.*提炼职位要求/)
  assert.doesNotMatch(truncated, /BROWSER_AGENT_MODEL_INCOMPLETE/)

  const generic = sourcingRunNotice({ detail: 'BOSS 直聘：BROWSER_AGENT_MODEL_INCOMPLETE: model=demo；停止环节：提炼职位要求', channels: [] })
  assert.match(generic, /当前模型（demo）响应未完整结束.*提炼职位要求/)
  assert.doesNotMatch(generic, /BROWSER_AGENT_MODEL_INCOMPLETE/)

  const failed = sourcingRunNotice({ detail: 'BOSS 直聘：BROWSER_AGENT_MODEL_FAILED: model=hy4flash-free HTTP 503；停止环节：匹配分析与保存', channels: [] })
  assert.equal(failed, '模型调用失败，本轮分析未完成。')
  assert.doesNotMatch(failed, /BROWSER_AGENT_MODEL_FAILED/)

  assert.equal(sourcingRunNotice({ detail: 'This operation was aborted', channels: [] }), '已手动停止本轮寻聘，已有结果已保留')
  assert.match(sourcingRunNotice({ detail: 'No current window\nNo current window: No current window', channels: [] }), /Chrome 当前没有打开的浏览器窗口/)
})

test('sourcingConclusion and sourcingChannelReason surface real Chinese reasons without raw English enum prefixes', () => {
  const assessmentTurnBudget = 'SOURCING_ASSESSMENT_INCOMPLETE: BROWSER_AGENT_TURN_BUDGET: 已达到本次推理轮数上限；停止环节：匹配分析与保存'
  const run = {
    status: 'stopped',
    detail: `本轮已初筛 14 人；BOSS 直聘：${assessmentTurnBudget}`,
    channels: [{ platform: 'boss', status: 'stopped', detail: assessmentTurnBudget }],
  }
  const conclusion = sourcingConclusion(run)
  assert.equal(conclusion?.label, '异常中断')
  assert.match(conclusion?.reason ?? '', /BOSS 直聘 · AI 评估简历多次未通过核验/)
  assert.doesNotMatch(conclusion?.reason ?? '', /SOURCING_ASSESSMENT|BROWSER_AGENT|原因尚未确认/)
  assert.doesNotMatch(sourcingChannelReason(assessmentTurnBudget), /SOURCING_ASSESSMENT|BROWSER_AGENT/)

  const customUnknown = {
    status: 'failed',
    detail: 'CUSTOM_VENDOR_ERROR: 当前账号今日打招呼已达平台限制；停止环节：打招呼',
    channels: [{ platform: 'boss', status: 'failed', detail: 'CUSTOM_VENDOR_ERROR: 当前账号今日打招呼已达平台限制；停止环节：打招呼' }],
  }
  const fallbackConclusion = sourcingConclusion(customUnknown)
  assert.equal(fallbackConclusion?.reason, 'BOSS 直聘 · 当前账号今日打招呼已达平台限制')
  assert.doesNotMatch(fallbackConclusion?.reason ?? '', /CUSTOM_VENDOR_ERROR|原因尚未确认/)
})

test('sourcingConclusion translates kQuotaBytes and truncates long unknown errors cleanly', () => {
  const quotaRun = {
    status: 'failed',
    detail: '本轮已初筛 0 人；BOSS 直聘：Resource::kQuotaBytes quota exceeded',
    channels: [{ platform: 'boss', status: 'failed', detail: 'PLUGIN_TOOL_PIPELINE_ERROR\nPLUGIN_TOOL_PIPELINE_ERROR: Resource::kQuotaBytes quota exceeded' }],
  }
  assert.equal(
    sourcingConclusion(quotaRun)?.reason,
    'BOSS 直聘 · Chrome 薪招扩展本地存储已满，请刷新或清理扩展存储后重试',
  )
  assert.match(sourcingChannelReason(quotaRun.channels[0].detail), /本地存储已满/)

  const longUnknown = {
    status: 'failed',
    detail: 'SOME_BRAND_NEW_CODE: ' + 'Unexpected browser failure detail '.repeat(6),
    channels: [{ platform: 'boss', status: 'failed', detail: 'SOME_BRAND_NEW_CODE: ' + 'Unexpected browser failure detail '.repeat(6) }],
  }
  const summary = sourcingConclusion(longUnknown)?.reason ?? ''
  assert.ok(summary.startsWith('BOSS 直聘 · Unexpected browser failure detail'))
  assert.ok(summary.endsWith('…'))
  assert.ok(summary.length <= 90)
})

test('sourcingChannelReason translates raw ELEMENT_OCCLUDED errors to Chinese', () => {
  assert.equal(
    sourcingChannelReason('ELEMENT_OCCLUDED ELEMENT_OCCLUDED: ELEMENT_OCCLUDED'),
    '页面有弹窗或浮层遮挡了操作按钮，请关闭遮挡后重试',
  )
  assert.equal(
    sourcingChannelReason('McpError: ELEMENT_NOT_FOUND: ELEMENT_NOT_FOUND'),
    '页面结构可能已变化，未能定位到目标按钮',
  )
})

test('manual cancellation from an older stopped record shows 手动停止 instead of 异常中断', () => {
  const cancelled = 'BROWSER_AGENT_CANCELLED；停止环节：匹配分析与保存'
  const run = {
    status: 'stopped',
    detail: '本轮已初筛 4 人，详情评估 4 人，已保存 4 人（达标 4 人）；BOSS 直聘：停止环节：匹配分析与保存',
    channels: [{ platform: 'boss', status: 'stopped', detail: cancelled }],
  }
  const conclusion = sourcingConclusion(run)
  assert.equal(conclusion?.label, '手动停止')
  assert.equal(conclusion?.reason, 'BOSS 直聘 · 本轮寻聘已按你的操作停止')
  assert.equal(conclusion?.attention, false)
  assert.equal(sourcingChannelReason(cancelled), '已手动停止本轮寻聘，已有结果已保留')
  assert.equal(sourcingChannelReason('操作已取消；停止环节：匹配分析与保存'), '已手动停止本轮寻聘，已有结果已保留')
  assert.equal(sourcingConclusion({ ...run, channels: [{ platform: 'boss', status: 'stopped', detail: '操作已取消；停止环节：匹配分析与保存' }] })?.label, '手动停止')
})

test('risk pause tells the user to resume manually while an uncertain greeting still requires reconciliation', () => {
  const run = { status: 'stopped', detail: '猎聘触发风控保护，已自动暂停', channels: [{ platform: 'liepin', status: 'stopped' }] }
  assert.equal(sourcingConclusion(run).label, '已自动暂停')
  assert.match(sourcingConclusion(run).reason, /手动开始寻聘/)
  assert.equal(sourcingConclusion({ ...run, status: 'unknown' }).label, '结果待核对')
})

test('historical model errors use a concise summary across the progress and detail views', () => {
  const detail = 'BROWSER_AGENT_MODEL_FAILED: model=some-long-model-name HTTP 429 Temporary overload'
  const channel = { platform: 'job51', status: 'stopped', detail, errorSummary: '模型服务暂时繁忙。' }
  const run = { status: 'stopped', detail: '本轮中断', channels: [channel] }
  assert.equal(sourcingConclusion(run).reason, '前程无忧 · 模型服务暂时繁忙。')
  assert.equal(sourcingRunNotice(run), sourcingConclusion(run).reason)
  assert.equal(sourcingChannelReason(detail, channel.errorSummary), channel.errorSummary)
  assert.equal(sourcingChannelReason(detail), '模型调用失败，本轮分析未完成。')
  assert.equal(sourcingChannelReason('BROWSER_AGENT_MODEL_FAILED: model=demo QUOTA HTTP 429'), '模型可用额度已用完。')
  assert.doesNotMatch(sourcingChannelReason('BROWSER_AGENT_MODEL_FAILED: model=demo HTTP 401 Bearer abc123 https://example.com/key'), /abc123|example.com/)
})
