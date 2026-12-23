import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSourcingSession } from '../lib/lib/sourcing/session.js'
import { Store } from '../lib/lib/store.js'
import { isLiepinFeedActiveNode, liepinFeedControls, selectedLiepinFeed } from '../lib/lib/platforms/liepin/feeds.js'

const entry = 'https://lpt.liepin.com/recommend'
const props = { tabId: { type: 'integer' }, snapshotId: { type: 'string' }, ref: { type: 'string' } }
const info = (name, readOnly, properties, required = []) => ({
  name,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
  annotations: { readOnlyHint: readOnly },
  _meta: { browserAgent: { available: true } },
})
const observe = {
  type: 'object',
  properties: {
    wait: { enum: ['none', 'dom_quiet'] },
    returnSnapshot: { enum: ['none', 'viewport', 'full'] },
    timeoutMs: { type: 'integer' },
    requireChange: { type: 'boolean' },
  },
}
const infos = [
  info('browser_list_tabs', true, {}),
  info('browser_snapshot', true, { tabId: props.tabId, format: { enum: ['dom', 'semantic'] }, viewportOnly: { type: 'boolean' } }, ['tabId']),
  info('browser_navigate', false, { tabId: props.tabId, url: { type: 'string' } }, ['tabId', 'url']),
  info('browser_click', false, { ...props, observe }, ['tabId', 'snapshotId', 'ref']),
  info('browser_scroll', false, { ...props, deltaY: { type: 'number' } }, ['tabId']),
  info('browser_inspect_element', true, props, ['tabId', 'snapshotId', 'ref']),
]

async function fixture(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'liepin-feeds-'))
  const store = new Store(dir, 'test')
  await store.init()

  let revision = 0
  let feed = options.initialFeed ?? '推荐'
  let scrollY = 0
  let detailCandidate = null
  let positionWrong = false
  let navigationCalls = 0
  let assessments = 0
  let greetings = 0
  let scrolls = 0
  const inputs = []
  const messages = []
  const routes = []

  const candidatesByFeed = {
    推荐: options.emptyFeed === '推荐'
      ? []
      : [{
          id: options.duplicateAcrossFeeds ? 'same00001' : 'rec000001',
          name: '时宏伟',
          text: '时宏伟 26岁 4年 本科 北京 Python开发 杭州研一智控科技有限公司 Python后端工程师 负责高并发订单与后端服务开发。',
          full: '推荐职位：python开发工程师\n时宏伟 26岁 4年 本科\n工作经历：2023.06-2026.10 杭州研一智控科技有限公司 Python后端工程师，负责分布式后端服务、数据库性能优化及核心接口架构设计。',
        }],
    最新: options.emptyFeed === '最新'
      ? []
      : [{
          id: options.duplicateAcrossFeeds ? 'same00001' : 'new000002',
          name: options.duplicateAcrossFeeds ? '时宏伟' : '赵树维',
          text: options.duplicateAcrossFeeds
            ? '时宏伟 26岁 4年 本科 北京 Python开发 杭州研一智控科技有限公司 Python后端工程师 负责高并发订单与后端服务开发。'
            : '赵树维 37岁 14年 本科 北京 Python开发 绫致时装(天津)有限公司北京第一分公司 高级 Python 工程师 负责中台系统架构与研发。',
          full: options.duplicateAcrossFeeds
            ? '推荐职位：python开发工程师\n时宏伟 26岁 4年 本科\n工作经历：2023.06-2026.10 杭州研一智控科技有限公司 Python后端工程师，负责分布式后端服务、数据库性能优化及核心接口架构设计。'
            : '推荐职位：python开发工程师\n赵树维 37岁 14年 本科\n工作经历：2023.04-2026.09 绫致时装(天津)有限公司北京第一分公司 高级 Python 工程师，负责核心中台服务、Python 微服务治理与数据平台研发。',
        }],
  }

  const scrolledDown = () => scrollY > 0
  const showEnd = () => {
    const list = candidatesByFeed[feed]
    if (!list.length) return true
    if (options.requireScrollToEnd) return scrolledDown()
    return !!options.endAllFeeds
  }

  const page = (viewportOnly = true) => {
    const jobName = positionWrong ? 'java开发-zidi 高交付' : 'python开发工程师 高交付'
    const headerVisible = !viewportOnly || !scrolledDown()
    const feedVisible = !viewportOnly || !scrolledDown()
    const cards = candidatesByFeed[feed]
    const cardItems = (!options.requireScrollToEnd || !scrolledDown())
      ? cards.flatMap(person => {
          const y = scrolledDown() ? -400 : 500
          return [
            { ref: `card-${person.id}`, role: 'article', name: person.text, bounds: { x: 220, y, width: 900, height: 150 } },
            { ref: `name-${person.id}`, role: 'div', name: person.name, parentRef: `card-${person.id}`, context: { text: person.text }, bounds: { x: 300, y: y + 20, width: 80, height: 24 } },
            { ref: `greet-${person.id}`, role: 'button', name: '立即沟通', parentRef: `card-${person.id}`, context: { text: person.text }, bounds: { x: 1020, y: y + 40, width: 90, height: 32 } },
          ]
        })
      : []

    const endItems = showEnd()
      ? [
          { ref: `end-${feed}`, role: 'div', name: options.endText ?? '没有更多推荐人才', bounds: { x: 520, y: 620, width: 200, height: 28 } },
          ...(options.nestedEnd ? [{ ref: `end-${feed}-span`, role: 'span', parentRef: `end-${feed}`, name: options.endText ?? '没有更多推荐人才', bounds: { x: 520, y: 620, width: 200, height: 28 } }] : []),
        ]
      : []

    const feedItems = feedVisible
      ? [
          { ref: 'sys-rec-title', role: 'div', name: '系统推荐', bounds: { x: 220, y: 380, width: 90, height: 24 } },
          ...['推荐', '最新'].flatMap((label, idx) => {
            const x = 220 + idx * 60
            const active = label === feed
            const states = !options.classOnlySelection && active ? ['enabled', 'selected'] : ['enabled']
            return [
              { ref: `feed-${label}`, role: options.classOnlySelection ? 'div' : 'tab', tagName: 'div', name: label, states, bounds: { x, y: 420, width: 52, height: 32 } },
              { ref: `feed-${label}-text`, role: 'span', tagName: 'span', name: label, parentRef: `feed-${label}`, states: ['enabled'], bounds: { x: x + 8, y: 426, width: 36, height: 20 } },
            ]
          }),
        ]
      : []

    const headerItems = headerVisible
      ? [
          { ref: 'pos-target', role: 'tab', name: jobName, states: ['enabled', 'selected'], bounds: { x: 220, y: 60, width: 160, height: 32 } },
          { ref: 'pos-other', role: 'tab', name: 'SaaS实施顾问 高交付', states: ['enabled'], bounds: { x: 400, y: 60, width: 140, height: 32 } },
        ]
      : []

    const detailItems = detailCandidate
      ? [
          { ref: 'resume-dialog', role: 'dialog', name: detailCandidate.full, dialogRef: 'resume-dialog', bounds: { x: 200, y: 60, width: 900, height: 700 } },
          { ref: 'resume-close', role: 'button', name: '关闭', parentRef: 'resume-dialog', dialogRef: 'resume-dialog', bounds: { x: 1060, y: 70, width: 28, height: 28 } },
          { ref: 'resume-greet', role: 'button', name: '立即沟通', parentRef: 'resume-dialog', dialogRef: 'resume-dialog', bounds: { x: 960, y: 120, width: 96, height: 34 } },
        ]
      : []

    return {
      tabId: 1,
      snapshotId: `s${revision}`,
      documentId: 'liepin-rec-doc',
      format: 'dom',
      url: entry,
      viewport: { width: 1440, height: 800, scrollY },
      selectedTabs: [{ name: jobName }],
      dialogs: detailCandidate ? [{ ref: 'resume-dialog', text: detailCandidate.full, closeRef: 'resume-close' }] : [],
      items: detailCandidate ? detailItems : [...headerItems, ...feedItems, ...cardItems, ...endItems],
    }
  }

  const call = async (name, args = {}) => {
    if (name === 'browser_list_tabs') return { tabs: [{ tabId: 1, url: entry }] }
    if (name === 'browser_navigate') return { tabId: 1, url: entry }
    if (name === 'browser_snapshot') {
      revision++
      return page(args.viewportOnly !== false)
    }
    if (name === 'browser_inspect_element') {
      const ref = String(args.ref ?? '')
      if (ref.startsWith('greet-')) {
        const id = ref.slice(6)
        return { element: { visible: true, attributes: { class: `xpath-resume-item-wrap xpath-resume-item-wrap-${id}` } }, ancestors: [] }
      }
      if (ref === 'resume-close') {
        return { element: { visible: true, attributes: { class: 'closeBtn--abc' } }, ancestors: [] }
      }
      if (ref.startsWith('feed-')) {
        const label = ref.startsWith('feed-推荐') ? '推荐' : '最新'
        const isText = ref.endsWith('-text')
        const active = label === feed
        const cls = active ? 'ant-lpt-segmented-item ant-lpt-segmented-item-selected' : 'ant-lpt-segmented-item'
        return {
          element: { visible: true, attributes: { class: isText ? 'ant-lpt-segmented-item-label' : cls } },
          ancestors: isText ? [{ ref: `feed-${label}`, tagName: 'div', attributes: { class: cls } }] : [],
        }
      }
      return { element: { visible: true, attributes: {} }, ancestors: [] }
    }
    inputs.push({ name, ref: args.ref, deltaY: args.deltaY })
    if (name === 'browser_scroll') {
      scrolls++
      scrollY = Math.max(0, scrollY + Number(args.deltaY ?? 0))
      revision++
      return { dispatched: true, snapshot: page(true) }
    }
    if (name === 'browser_click') {
      const ref = String(args.ref ?? '')
      if (ref === 'feed-推荐' || ref === 'feed-最新') {
        feed = ref.slice(5)
        scrollY = 0
        if (options.wrongFeedJob === feed) positionWrong = true
      } else if (ref.startsWith('name-')) {
        const id = ref.slice(5)
        detailCandidate = candidatesByFeed[feed].find(c => c.id === id) ?? null
      } else if (ref === 'resume-close') {
        detailCandidate = null
      } else if (ref === 'resume-greet' || ref.startsWith('greet-')) {
        greetings++
      }
      revision++
      return { output: { dispatched: true, changed: true }, snapshot: page(true) }
    }
    throw new Error(`Unexpected tool: ${name}`)
  }

  const job = {
    id: 'liepin-feeds-job',
    kind: 'talent_sourcing',
    jobId: 'host-job',
    jobName: 'python开发工程师',
    platform: 'liepin',
    platforms: ['liepin'],
    sourceMode: 'recommend',
    searchFilters: {},
    minimumScore: 60,
    limit: options.limit ?? 5,
    limitScope: 'per_platform',
    supplement: '',
    autoGreet: !!options.autoGreet,
    position: { id: 'host-job', name: 'python开发工程师', description: 'Python后端开发' },
    platformJobs: { liepin: [{ id: 'lp-100', name: 'python开发工程师' }] },
    requirements: {
      keyword: 'Python',
      listCriteria: [{ field: 'education', requirement: '本科', quote: '本科' }],
      criteria: [{ id: 'python', label: 'Python开发', quote: 'Python开发', must: true, weight: 100 }],
    },
    candidates: [],
    results: [],
    greetings: [],
    channels: [{ platform: 'liepin', status: 'running', detail: '' }],
    events: [],
  }

  const agent = async opts => {
    if (opts.tools[0]?.name !== 'sourcing_submit_assessments') {
      navigationCalls++
      return { status: 'stopped', message: 'unexpected navigation handoff', turns: 1, modelMs: 0, toolMs: 0 }
    }
    assessments++
    await opts.tools[0].execute({
      candidates: opts.goal.candidates.map(source => ({
        sourceId: source.sourceId,
        ...(opts.goal.mode === 'detail' ? { fields: [] } : {}),
        ...(opts.goal.mode === 'preview' ? { listAssessments: opts.goal.listCriteria.map(c => ({ field: c.field, state: 'match', evidenceId: 0, reason: '原文证据' })) } : {}),
        ...(opts.goal.mode === 'detail' ? { assessments: [{ criterionId: 'python', state: 'match', evidenceId: 0, reason: '原文明确Python后端开发经历' }] } : {}),
      })),
    }, opts.signal)
    return { status: 'completed', message: 'assessed', turns: 1, modelMs: 0, toolMs: 0 }
  }

  try {
    const session = await createSourcingSession({
      job,
      channel: job.channels[0],
      quota: job.limit,
      before: 0,
      previous: new Set(),
      store,
      signal: new AbortController().signal,
      agent,
      call,
      listTools: async () => infos,
      save: async () => {},
      progress: async (_job, _phase, message) => { messages.push(message) },
      logger: { write: (_level, event, fields) => { if (event.startsWith('sourcing.fast_')) routes.push({ event, ...fields }) } },
    })
    const result = await session.run()
    return { result, job, inputs, messages, routes, navigationCalls, assessments, greetings, scrolls }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('liepinFeedControls collapses nested segmented tabs, ignores candidate card noise and disambiguates by 系统推荐 anchor', () => {
  const page = {
    items: [
      { ref: 'nav-rec', role: 'link', name: '人才推荐', href: '/recommend', bounds: { x: 20, y: 80, width: 80, height: 32 } },
      { ref: 'title', role: 'div', name: '系统推荐', bounds: { x: 220, y: 380, width: 90, height: 24 } },
      { ref: 'tab-rec', role: 'div', name: '推荐', bounds: { x: 220, y: 420, width: 52, height: 32 }, states: ['enabled'] },
      { ref: 'tab-rec-inner', parentRef: 'tab-rec', role: 'span', name: '推荐', bounds: { x: 228, y: 426, width: 36, height: 20 }, states: ['enabled', 'selected'] },
      { ref: 'tab-new', role: 'div', name: '最新 5', bounds: { x: 280, y: 420, width: 64, height: 32 }, states: ['enabled'] },
      { ref: 'tab-new-inner', parentRef: 'tab-new', role: 'span', name: '最新', bounds: { x: 288, y: 426, width: 36, height: 20 }, states: ['enabled'] },
      // Candidate card containing misleading "推荐" / "最新" labels must be excluded.
      { ref: 'card', role: 'article', name: '张先生 30岁 推荐 最新', bounds: { x: 220, y: 500, width: 800, height: 120 } },
      { ref: 'card-tag-1', parentRef: 'card', role: 'span', name: '推荐', context: { text: '张先生 30岁 推荐' }, bounds: { x: 240, y: 520, width: 40, height: 20 } },
      { ref: 'card-tag-2', parentRef: 'card', role: 'span', name: '最新', context: { text: '张先生 30岁 最新' }, bounds: { x: 290, y: 520, width: 40, height: 20 } },
    ],
  }
  const controls = liepinFeedControls(page)
  assert.deepEqual([...controls.keys()], ['推荐', '最新'])
  assert.equal(controls.get('推荐').ref, 'tab-rec')
  assert.equal(controls.get('最新').ref, 'tab-new')
  assert.equal(selectedLiepinFeed(page), '推荐')

  assert.equal(isLiepinFeedActiveNode({ attributes: { class: 'ant-lpt-segmented-item-selected' } }), true)
  assert.equal(isLiepinFeedActiveNode({ attributes: { class: 'ant-lpt-tabs-tab-active' } }), true)
  assert.equal(isLiepinFeedActiveNode({ attributes: { class: 'ant-lpt-radio-button-wrapper-checked' } }), true)
  assert.equal(isLiepinFeedActiveNode({ attributes: { class: 'tabActive--XzIxY' } }), true)
  assert.equal(isLiepinFeedActiveNode({ attributes: { class: 'inactive--XzIxY' } }), false)
  assert.equal(isLiepinFeedActiveNode({ attributes: { 'aria-selected': 'true' } }), true)
})

test('Liepin stays on current feed without pre-switching when quota is met and records sourceTab', async () => {
  const f = await fixture({ limit: 1, endAllFeeds: true })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.equal(f.navigationCalls, 0)
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.candidates[0].sourceTab, '推荐')
  assert.equal(f.inputs.some(i => i.ref === 'feed-最新'), false)
})

test('Liepin scrolls back to top and switches from 推荐 to 最新 after reaching the bottom', async () => {
  const f = await fixture({ limit: 5, requireScrollToEnd: true, nestedEnd: true, endText: '没有更多了' })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.filter(i => i.ref?.startsWith('feed-')).map(i => i.ref), ['feed-最新'])
  assert.ok(f.inputs.some(i => i.name === 'browser_scroll' && i.deltaY < 0), 'must scroll back up to reveal feed tabs')
  assert.deepEqual(f.job.candidates.map(c => [c.name, c.sourceTab]), [['时宏伟', '推荐'], ['赵树维', '最新']])
  assert.ok(f.messages.some(m => m.includes('「推荐」已滑到底，正在切换至「最新」列表')))
})

test('Liepin detects active feed from inspected CSS classes and switches from 最新 to 推荐 when started on 最新', async () => {
  const f = await fixture({ limit: 5, initialFeed: '最新', classOnlySelection: true, endAllFeeds: true })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.filter(i => i.ref?.startsWith('feed-')).map(i => i.ref), ['feed-推荐'])
  assert.deepEqual(f.job.candidates.map(c => [c.name, c.sourceTab]), [['赵树维', '最新'], ['时宏伟', '推荐']])
  assert.ok(f.messages.some(m => m.includes('「最新」已滑到底，正在切换至「推荐」列表')))
})

test('Liepin deduplicates identical candidates across 推荐 and 最新 feeds', async () => {
  const f = await fixture({ limit: 5, duplicateAcrossFeeds: true, endAllFeeds: true })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.filter(i => i.ref?.startsWith('feed-')).map(i => i.ref), ['feed-最新'])
  assert.equal(f.job.candidates.length, 1)
  assert.equal(f.job.scanned, 1)
  assert.equal(f.inputs.filter(i => i.ref?.startsWith('name-')).length, 1)
})

test('Liepin switches immediately to 最新 when 推荐 tab is empty', async () => {
  const f = await fixture({ limit: 5, emptyFeed: '推荐', endAllFeeds: true, endText: '暂无数据' })
  assert.equal(f.result.status, 'completed', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.equal(f.navigationCalls, 0)
  assert.deepEqual(f.inputs.filter(i => i.ref?.startsWith('feed-')).map(i => i.ref), ['feed-最新'])
  assert.deepEqual(f.job.candidates.map(c => [c.name, c.sourceTab]), [['赵树维', '最新']])
})

test('Liepin stops without opening resumes or greeting if switching feed changes the selected position', async () => {
  const f = await fixture({ limit: 5, emptyFeed: '推荐', wrongFeedJob: '最新', autoGreet: true })
  assert.equal(f.result.status, 'stopped', JSON.stringify([f.result.message, f.inputs, f.routes]))
  assert.ok(f.inputs.some(i => i.ref === 'feed-最新'))
  assert.equal(f.inputs.some(i => i.ref?.startsWith('name-')), false)
  assert.equal(f.greetings, 0)
})
