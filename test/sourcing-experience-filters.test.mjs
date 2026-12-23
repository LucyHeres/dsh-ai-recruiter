import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BossSourcingDriver } from '../lib/lib/platforms/boss/sourcing-driver.js'
import { LiepinSourcingDriver } from '../lib/lib/platforms/liepin/sourcing-driver.js'

const labels = ['1-3年', '3-5年', '5-10年', '10年以上']
for (const [experience, expected] of [['3–5年', ['3-5年']], ['4～6年', ['3-5年', '5-10年']]]) {
  test(`BOSS selects ${experience} and only skips individual screening for exact coverage`, async () => {
    const selected = new Set(['1-3年'])
    let open = true
    const broker = {
      currentPage: () => ({
        snapshotId: 's', tabId: 1, url: 'https://www.zhipin.com/web/chat/recommend',
        items: open ? [...labels, '清除', '确定'].map(name => ({ ref: name, name, states: selected.has(name) ? ['selected'] : [] })) : [],
      }),
      tools: [{ name: 'browser_click', execute: ({ ref }) => {
        if (ref === '确定') open = false
        else if (!selected.delete(ref)) selected.add(ref)
      } }],
    }
    const driver = new BossSourcingDriver({ broker, signal: new AbortController().signal, job: { searchFilters: { experience } } })
    driver.awaitRecommendationList = async () => {}
    await driver.applyRecommendationFilters()
    assert.equal(open, false)
    assert.deepEqual([...selected], expected)
    assert.deepEqual(driver.appliedUiFilters(), experience === '3–5年' ? ['experience'] : [])
  })

  test(`Liepin recommendation corrects stale filters for ${experience}`, async () => {
    const selected = new Set(labels.slice(0, 3))
    let open = false, revision = 0
    const broker = {
      currentPage: () => ({
        tabId: 1, snapshotId: String(revision), url: 'https://lpt.liepin.com/recommend',
        dialogs: open ? [{ ref: 'drawer', text: '筛选条件 工作经验' }] : [],
        items: open ? [
          { ref: 'row', name: labels.join(' '), dialogRef: 'drawer' },
          ...labels.map(name => ({ ref: name, name, role: 'span', parentRef: 'row', dialogRef: 'drawer', states: selected.has(name) ? ['selected'] : [] })),
          { ref: 'confirm', role: 'button', name: '确定', dialogRef: 'drawer' },
        ] : [
          { ref: 'position', role: 'tab', name: 'Java开发', states: ['selected'] },
          { ref: 'filter', role: 'button', name: '筛选' },
          { ref: 'summary', role: 'button', name: '工作经验：' + [...selected].join('、') },
        ],
      }),
      inspectRefs: async () => {},
      getInspection: (_, ref) => labels.includes(ref) ? {
        element: { attributes: { class: 'ant-lpt-tag-checkable' } },
        ancestors: [{ attributes: { class: 'filterItems' } }],
      } : undefined,
      tools: [{ name: 'browser_click', execute: ({ ref }) => {
        revision++
        if (ref === 'filter') open = true
        else if (ref === 'confirm') open = false
        else if (!selected.delete(ref)) selected.add(ref)
      } }],
    }
    const driver = new LiepinSourcingDriver({ broker, signal: new AbortController().signal,
      job: { sourceMode: 'recommend', jobName: 'Java开发', jobId: 'job', searchFilters: { experience } } })
    await driver.prepareSearch()
    assert.equal(open, false)
    assert.deepEqual([...selected], expected)
  })
}
