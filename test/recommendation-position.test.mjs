import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recruitmentPlatform } from '../lib/lib/platforms/registry.js'
import { bossDocumentSelector, bossDocumentTitle, verifyBossDocumentPosition } from '../lib/lib/platforms/boss/search-evidence.js'

const job = { jobId: 'host', jobName: '销售经理', platformJobs: [{ id: '123', name: '销售经理' }] }
const cards = Array.from({ length: 4 }, (_, i) => [
  { ref: `card${i}`, role: 'div', name: '最近关注 北京 · 销售经理/主管 打招呼' },
  { ref: `intent${i}`, role: 'span', name: '销售经理/主管', parentRef: `card${i}` },
]).flat()
const header = { ref: 'header', role: 'div', name: '销售经理 _ 北京 11-16K', bounds: { x: 900, y: 12, width: 200, height: 36 } }
const bossPage = items => ({ snapshotId: 's', url: 'https://www.zhipin.com/web/chat/recommend',
  frameId: 1, frameInteraction: 'same-origin', frameUrl: 'https://www.zhipin.com/web/frame/recommend/?jobid=123', items })

test('BOSS 职位下拉与核验均忽略四个销售经理/主管及同名候选人文本', async () => {
  const page = bossPage([header, ...cards, { ref: 'greet', role: 'button', name: '打招呼',
    context: { text: '张先生 30岁 6年经验 本科 最近关注 北京 · 销售经理/主管 优势 熟悉企业销售和客户管理 打招呼' } }])
  assert.equal(bossDocumentSelector(page)?.ref, 'header')
  assert.equal(bossDocumentTitle(page, [job.jobName])?.ref, 'header')
  assert.equal(verifyBossDocumentPosition(page, job, { ref: 'header' }).verification.level, 'exact')
  // 已选中正确职位时，固定流程只需检查残留弹窗，无需点击或切换职位。
  const driver = recruitmentPlatform('boss').createSourcingDriver({
    job: { ...job, platformJobs: { boss: job.platformJobs } },
    broker: { currentPage: () => page, tools: [{ name: 'browser_list_frames', execute: async () => [] }] },
    signal: new AbortController().signal,
  })
  const proof = await driver.prepareSearch()
  assert.equal(proof.ref, 'header')
  assert.equal(proof.platformJobId, '123')
  page.items.push({ ref: 'same', role: 'span', name: '销售经理' },
    { ...header, ref: 'lower', bounds: { ...header.bounds, y: 340 } })
  assert.equal(bossDocumentTitle(page, [job.jobName])?.ref, 'header')
  for (const ref of ['intent0', 'same', 'lower']) {
    assert.ok(!verifyBossDocumentPosition(page, job, { ref })?.ok)
  }
  page.items.shift()
  assert.equal(bossDocumentSelector(page), undefined)
  assert.equal(bossDocumentTitle(page, [job.jobName]), undefined)
})

test('BOSS 保留职位名中的斜杠，完整名称与关联 ID 必须对应同一职位', () => {
  const name = '销售经理/主管'
  const page = bossPage([{ ...header, name: `${name} _ 北京 11-16K` }, ...cards])
  assert.equal(bossDocumentSelector(page)?.ref, 'header')
  assert.equal(bossDocumentTitle(page, [job.jobName]), undefined)
  const linked = { ...job, platformJobs: [...job.platformJobs, { id: '456', name }] }
  assert.equal(verifyBossDocumentPosition(page, linked, { ref: 'header' }).ok, false)
  page.frameUrl = page.frameUrl.replace('123', '456')
  assert.equal(verifyBossDocumentPosition(page, linked, { ref: 'header' }).verification.platformJobId, '456')
  assert.equal(verifyBossDocumentPosition(page, linked, { ref: 'header', platformJobId: '123' }).ok, false)
})

for (const platform of ['boss', 'liepin', 'job51']) {
  test(`${platform} 推荐页只认本渠道的当前职位，拒绝候选人引用和冲突 ID`, async () => {
    const broker = {
      inspectRefs: async () => {},
      getInspection: (_, ref) => platform === 'job51' && ref === 'header' ? {
        element: { tagName: 'div', attributes: { class: 'menu-item is-active' } },
        ancestors: [{ attributes: { class: 'eh-position' } }],
      } : undefined,
    }
    const evidence = recruitmentPlatform(platform).createSearchEvidence(broker)
    const page = platform === 'boss' ? bossPage([header, ...cards]) : {
      snapshotId: 's', url: recruitmentPlatform(platform).sourcingEntry + '?jobId=123',
      items: [{ ref: 'header', role: platform === 'liepin' ? 'tab' : 'div', name: job.jobName, states: ['selected'] }, ...cards],
    }
    await evidence.scan(page, [job.jobName], {}, new AbortController().signal)
    assert.equal(evidence.position(page, job, { ref: 'header' })?.verification?.platformJobId, '123')
    assert.ok(!evidence.position(page, job, { ref: 'intent0' })?.ok)
    const wrong = { ...job, platformJobs: [{ id: '456', name: job.jobName }] }
    assert.equal(evidence.position(page, wrong, { ref: 'header' })?.ok, false)
  })
}
