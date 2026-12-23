import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/lib/store.js'
import { createSourcingSession } from '../lib/lib/sourcing/session.js'
import { recruitmentPlatform } from '../lib/lib/platforms/registry.js'

const tabId = { type: 'integer' }
const info = (name, properties, readOnlyHint = true) => ({ name, annotations: { readOnlyHint },
  inputSchema: { type: 'object', properties, additionalProperties: false }, _meta: { browserAgent: { available: true } } })
const infos = [info('browser_scroll', { tabId, deltaY: { type: 'integer' } }, false), info('browser_list_tabs', {}), info('browser_snapshot', { tabId, format: { type: 'string' }, viewportOnly: { type: 'boolean' } }),
  info('browser_inspect_element', { tabId, snapshotId: { type: 'string' }, ref: { type: 'string' } }),
  info('browser_history', { tabId, action: { enum: ['reload'] } }, false), info('browser_navigate', { tabId, url: { type: 'string' } }, false)]

async function fixture(sourceMode, challenge = false) {
  const dir = await mkdtemp(join(tmpdir(), 'job51-reload-'))
  try {
    const store = new Store(dir, 'test')
    await store.init()
    const adapter = recruitmentPlatform('job51')
    const recommend = sourceMode === 'recommend'
    const url = recommend ? adapter.sourcingEntry : adapter.sourcingSearchEntry
    const detail = 'https://ehire.51job.com/Revision/talent/resume/detail'
    const channel = { platform: 'job51', status: 'running', detail: '' }
    const job = { id: 'job51-reload', kind: 'talent_sourcing', jobId: '1', jobName: 'Java开发', sourceMode,
      platform: 'job51', platforms: ['job51'], limit: 1, limitScope: 'per_platform', searchFilters: {}, supplement: '',
      requirements: { keyword: 'Java', criteria: [], listCriteria: [] }, channels: [channel], candidates: [], greetings: [], results: [] }
    let seq = 0, navigations = 0, detailReads = 0, monitoring = false
    const reloads = [], messages = [], proofs = []
    const call = async (name, args) => {
      if (name === 'browser_list_tabs') return { tabs: [{ tabId: 11, url }, { tabId: 22, url: detail }] }
      if (name === 'browser_history') { assert.ok(monitoring); reloads.push([args.tabId, args.action]); return { tabId: args.tabId, url } }
      if (name === 'browser_navigate') { navigations++; return { tabId: 11, url } }
      if (name === 'browser_network_requests') { monitoring = true; return { requests: [] } }
      if (name === 'browser_inspect_element') return { element: { tagName: 'div', visible: true,
        attributes: { class: recommend ? 'eh-position menu-item active' : 'cur_selected_job_tag' } } }
      if (name !== 'browser_snapshot') throw Error('unexpected ' + name)
      const page = { tabId: args.tabId, snapshotId: 's' + ++seq, format: 'dom', items: [], dialogs: [] }
      if (args.tabId === 22) return { ...page, url: detail, title: ++detailReads > 1 && challenge ? '安全验证' : '简历' }
      return { ...page, url, documentId: 'doc' + reloads.length,
        items: [{ ref: 'position', role: 'div', name: job.jobName, states: ['selected'] },
          ...(reloads.length > 1 ? [{ ref: 'end', role: 'div', name: '没有更多' }] : [])],
        dialogs: reloads.length > 1 || (recommend && !proofs.length) ? [] : [{ ref: 'obstacle', text: '加载异常' }] }
    }
    const session = await createSourcingSession({ job, channel, quota: 1, before: 0, previous: new Set(), store,
      call, listTools: async () => infos, signal: new AbortController().signal, save: async () => {},
      progress: async (_j, _phase, msg) => messages.push(msg),
      logger: { write: (_level, event) => { if (event === 'sourcing.search_prepared') proofs.push(reloads.length) } },
      agent: async opts => {
        await opts.tools.find(t => t.name === 'browser_snapshot').execute({ tabId: 22 }, opts.signal)
        return { status: 'stopped', message: '列表加载异常', turns: 1, modelMs: 0, toolMs: 0 }
      } })
    if (challenge) await assert.rejects(session.run(), /风控/)
    else await session.run()
    return { channel, reloads, navigations, messages, proofs, detailReads }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

test('51job restores only the verified list tab and never repeats the startup navigation', async () => {
  for (const mode of ['search', 'recommend']) {
    const f = await fixture(mode)
    assert.deepEqual(f.reloads, [[11, 'reload'], [11, 'reload']], JSON.stringify(f))
    assert.deepEqual(f.proofs, [1, 2])
    assert.equal(f.channel.status, 'completed', JSON.stringify(f))
    assert.equal(f.navigations, 0)
  }
})

test('51job stops before reload when the separate resume tab shows a challenge', async () => {
  const f = await fixture('search', true)
  assert.deepEqual(f.reloads, [[11, 'reload']])
})

test('51job proves a section without button context and reads the matching background resume before AI recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'job51-preview-'))
  try {
    const store = new Store(dir, 'test')
    await store.init()
    const url = recruitmentPlatform('job51').sourcingEntry
    const channel = { platform: 'job51', status: 'running', detail: '' }
    const job = { id: 'job51-preview', kind: 'talent_sourcing', jobId: '1', jobName: '实施顾问', sourceMode: 'recommend',
      platform: 'job51', platforms: ['job51'], limit: 1, limitScope: 'per_platform', searchFilters: {}, supplement: '',
      requirements: { keyword: '实施顾问', criteria: [], listCriteria: [] }, channels: [channel], candidates: [], greetings: [], results: [] }
    const text = '林先生 1小时前活跃 电话沟通 27岁 本科 4年经验 求职意向 实施顾问 工作经历 示例科技有限公司 项目实施和需求分析 教育经历 示例大学'
    const controller = new AbortController()
    let seq = 0, detail, read = false
    const calls = []
    const call = async (name, args) => {
      calls.push(name)
      if (name === 'browser_list_tabs') return { tabs: [{ tabId: 11, url }] }
      if (name === 'browser_history') return { tabId: 11, url }
      if (name === 'browser_network_requests') return { requests: [{ status: 200, mimeType: 'application/json', responseRef: 'r',
        url: 'https://ehirej.51job.com/resume/commercialize/talent_recommend_resume_list' }] }
      if (name === 'browser_network_response') return { data: { data: { requestid: 'request', list: [
        { userid: '12345', base_info: { resume_name: '林先生', age: 27 } }] } } }
      if (name === 'browser_inspect_element') return { element: { tagName: 'div', visible: true, attributes: { class: 'eh-position menu-item active' } } }
      if (name === 'browser_scroll') {
        assert.equal(args.tabId, 22)
        return { atEnd: true, scrollY: 0 }
      }
      if (name === 'browser_open_tab') { detail = args.url; return { tabId: 22, url: detail } }
      if (name !== 'browser_snapshot') throw Error('unexpected ' + name)
      const page = { tabId: args.tabId, snapshotId: 's' + ++seq, format: 'dom', dialogs: [] }
      if (args.tabId === 22) return { ...page, url: detail, documentId: 'resume', text: text + ' 项目经历 独立交付多个客户项目并负责后续维护', items: [{ ref: 'root', role: 'section', name: text }] }
      return { ...page, url, documentId: 'list', items: [
        { ref: 'position', role: 'div', name: job.jobName, states: ['selected'] },
        { ref: 'card', role: 'section', name: text },
        { ref: 'marker', role: 'div', parentRef: 'card', name: '立即Hi聊' }] }
    }
    const session = await createSourcingSession({ job, channel, quota: 1, before: 0, previous: new Set(), store, call,
      listTools: async () => infos, signal: controller.signal, save: async () => {},
      progress: async (_job, _phase, msg) => {
        if (msg.includes('已读取简历详情')) { read = true; controller.abort(new Error('detail verified')) }
      }, agent: async () => assert.fail('unexpected recovery: ' + calls.join(',')) })
    await assert.rejects(session.run(), /detail verified/)
    assert.equal(read, true)
    assert.equal(new URL(detail).searchParams.get('resumeId'), '12345')
    assert.equal(calls.includes('browser_click'), false)
    assert.equal(calls.filter(name => name === 'browser_open_tab').length, 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
