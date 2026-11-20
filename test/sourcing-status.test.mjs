import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sourcingRunNotice } from '../lib/shared/sourcing-status.js'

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
