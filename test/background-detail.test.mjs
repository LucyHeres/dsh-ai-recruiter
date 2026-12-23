import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Job51SourcingDriver, job51CardResumeId } from '../lib/lib/platforms/job51/sourcing-driver.js'
import { sourcingResumeParts } from '../lib/lib/sourcing-policy.js'
import { BossSourcingDriver } from '../lib/lib/platforms/boss/sourcing-driver.js'

const link = 'https://ehire.51job.com/Revision/talent/resume/detail?resumeId='
test('detail link is scoped to a single card and trusted origin', () => {
  const page = { items: [{ ref: 'card' }, { ref: 'other', href: link + 'wrong' },
    { ref: 'bad', parentRef: 'card', href: link.replace('ehire.51job.com', 'example.org') + 'wrong' },
    { ref: 'a', parentRef: 'card', href: link + 'valid' }] }
  assert.equal(job51CardResumeId(page, 'card'), 'valid')
  page.items.push({ ref: 'b', parentRef: 'card', href: link + 'other' })
  assert.equal(job51CardResumeId(page, 'card'), undefined)
})

test('missing resume ID retries reads and never clicks the card', async () => {
  const page = { tabId: 1, snapshotId: 's', url: 'https://ehire.51job.com/Revision/talent/search-recommend',
    items: [{ ref: 'card', name: '王某', role: 'section' }] }
  let reads = 0
  const driver = new Job51SourcingDriver({ job: {}, signal: new AbortController().signal,
    broker: { currentPage: () => page, tools: [] },
    readNetworkJson: async () => { reads++; return [] }, openBackgroundTab: async () => assert.fail() })
  await assert.rejects(driver.open({ ref: 'card', openRef: 'card', name: '王某', text: '王某', evidenceRefs: [] }), /JOB51_BACKGROUND_DETAIL_UNAVAILABLE/)
  assert.equal(reads, 2)
})

test('BOSS rediscovers the replacement frame even if absent on first read', async () => {
  const page = { tabId: 1, snapshotId: 's', url: 'https://www.zhipin.com/web/chat/recommend' }
  let calls = 0, frames = 0
  const driver = new BossSourcingDriver({ job: {}, signal: new AbortController().signal,
    broker: { currentPage: () => page, tools: [{ name: 'browser_snapshot', execute: async input => assert.equal(input.frameId, 0) }] } })
  driver.prepareCurrentSearch = async () => { if (!calls++) throw new Error('PAGE_BRIDGE_UNAVAILABLE'); return 'ready' }
  driver.enterRecommendationFrame = async () => ++frames === 2
  driver.listReady = () => true
  assert.equal(await driver.prepareSearch(), 'ready')
  assert.equal(frames, 2)
})

test('51job recognizes a div marker and opens the verified list entry in a background tab without clicking', async () => {
  const text = '林女士 30岁 北京 本科 8年经验 期望职位 销售经理 工作经历 示例公司 教育经历 示例大学'
  const bounds = { x: 0, y: 0, width: 300, height: 100 }
  let page = { tabId: 1, snapshotId: 's1', format: 'dom', url: 'https://ehire.51job.com/Revision/talent/search-recommend',
    items: [{ ref: 'card', role: 'section', name: text, bounds },
      { ref: 'marker', role: 'div', name: '立即Hi聊', parentRef: 'card', bounds },
      { ref: 'other', role: 'div', name: '立即Hi聊' }] }
  const broker = { currentPage: () => page, tools: [{ name: 'browser_scroll', execute: () => ({ atEnd: true, scrollY: 0 }) }, { name: 'browser_snapshot', execute: ({ tabId }) => {
    assert.equal(tabId, 2)
    page = { tabId, snapshotId: 's2', url: link + '12345', text, items: [{ ref: 'root', name: text }] }
  } }] }
  const driver = new Job51SourcingDriver({ job: { platformJobs: { job51: [{ id: '9999' }] } },
    broker, signal: new AbortController().signal,
    readNetworkJson: async (_, pattern, fields) => {
      assert.ok(pattern.test('https://ehirej.51job.com/resume/commercialize/talent_recommend_resume_list'))
      assert.ok(fields.includes('data.list.userid') && fields.includes('data.requestid'))
      return [{ data: { data: { requestid: 'request', list: [{ userid: '12345', base_info: { resume_name: '林女士', age: 30 } }] } } }]
    },
    openBackgroundTab: async url => {
      assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
        resumeId: '12345', requestId: 'request', jobId: '9999', fromModule: 'talentRecommend',
      })
      return 2
    } })
  const cards = await driver.cards({ refresh: false })
  assert.equal(cards.length, 1)
  const [card] = cards
  assert.equal(card.greetingRef, 'marker')
  assert.throws(() => sourcingResumeParts(page, card.name, 'marker', ['marker', 'card']), /IDENTITY_NAME_MISMATCH/)
  assert.deepEqual(sourcingResumeParts(page, card.name, card.ref, [card.ref, ...card.evidenceRefs]), [text])
  assert.equal((await driver.open(card)).tabId, 2)
})

test('conflicting API and card IDs cannot be used for prefetch or individual opens', () => {
  const driver = new Job51SourcingDriver({ job: {}, broker: {}, signal: new AbortController().signal })
  driver.resumeIndex.set('12345', { resumeId: '12345', name: '林女士' })
  const page = { items: [{ ref: 'card', href: link + '12346' }] }
  assert.equal(driver.detailEntry(page, { openRef: 'card', text: '林女士', name: '林女士' }), undefined)
})
