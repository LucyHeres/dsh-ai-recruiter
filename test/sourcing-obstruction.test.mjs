import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectedSourcingClose } from '../lib/lib/sourcing-policy.js'
import { runSourcingWorkflow } from '../lib/lib/sourcing/fast-runner.js'
import { tryDismissObstruction } from '../lib/lib/sourcing/obstruction.js'
import { BossSourcingDriver } from '../lib/lib/platforms/boss/sourcing-driver.js'
import { Job51SourcingDriver } from '../lib/lib/platforms/job51/sourcing-driver.js'

test('inspected close icons require close semantics and foreground ownership', () => {
  const page = { items: [{ ref: 'close', name: '', dialogRef: 'popup' }], dialogs: [{ ref: 'popup', closeRef: 'close' }] }
  const detail = { element: { ref: 'close', attributes: { class: 'modal-close' } }, ancestors: [] }
  assert.equal(inspectedSourcingClose(page, 'close', detail), true)
  assert.equal(inspectedSourcingClose(page, 'close', undefined), false)
  assert.equal(inspectedSourcingClose(page, 'close', { element: { ref: 'close', attributes: { class: 'confirm' } } }), false)
  assert.equal(inspectedSourcingClose({ ...page, items: [{ ref: 'close', name: '购买' }] }, 'close', detail), false)
  const plain = { items: [{ ref: 'close', name: '' }], dialogs: [] }
  assert.equal(inspectedSourcingClose(plain, 'close', detail), false)
  assert.equal(inspectedSourcingClose(plain, 'close', { ...detail, ancestors: [{ attributes: { class: 'dialog-wrapper' } }] }), true)
  assert.equal(inspectedSourcingClose(plain, 'close', { element: { attributes: { 'aria-label': '关闭弹窗' } } }), true)
  // Real-world Chinese recruitment site close classes and overlay containers (BOSS / Liepin / 51job).
  assert.equal(inspectedSourcingClose(plain, 'close', {
    element: { ref: 'close', attributes: { class: 'ka-icon-close close-wrap' } },
    ancestors: [{ attributes: { class: 'boss-layer-mask' } }],
  }), true)
  assert.equal(inspectedSourcingClose(plain, 'close', {
    element: { ref: 'close', attributes: { class: 'icon-guanbi' } },
    ancestors: [{ attributes: { class: 'activity-overlay' } }],
  }), true)
  assert.equal(inspectedSourcingClose(plain, 'close', {
    element: { ref: 'close', attributes: { class: 'ant-modal-close-x' } },
    ancestors: [{ attributes: { class: 'guide-banner' } }],
  }), true)
  // Unrelated words containing 'close' must never match.
  assert.equal(inspectedSourcingClose(plain, 'close', {
    element: { ref: 'close', attributes: { class: 'disclose-info' } },
    ancestors: [{ attributes: { class: 'dialog-wrapper' } }],
  }), false)
  for (const state of ['hidden', 'disabled', 'blocked_by_dialog']) {
    assert.equal(inspectedSourcingClose({ ...page, items: [{ ...page.items[0], states: [state] }] }, 'close', detail), false)
  }
})

test('iframe obstruction recovery observes the outer page and waits for dismissal and return to the original frame', async () => {
  const signal = new AbortController().signal
  let frameId = 7, revision = 0, overlay = true, complete = false, reads = 0
  const snapshots = []
  const page = () => ({ tabId: 1, frameId, snapshotId: `s${revision}`, documentId: `doc-${frameId}`,
    url: 'https://www.zhipin.com/web/chat/recommend', format: 'dom',
    items: frameId === 0 && overlay ? [{ ref: 'close', name: '关闭' }] : [], dialogs: [] })
  const snapshot = { name: 'browser_snapshot', inputSchema: { properties: { frameId: {}, format: {} } }, execute: async args => {
    frameId = args.frameId ?? frameId; revision++; snapshots.push(frameId); return page()
  } }
  const broker = { currentPage: page, inputRevision: 0, tools: [snapshot] }
  const driver = { recognizes: async () => true, prepareSearch: async () => ({}), cards: async () => {
    reads++;assert.equal(frameId, 7, 'do not run the list driver on the outer popup page')
    if (overlay) throw Error('ELEMENT_OCCLUDED')
    return []
  }, advance: async () => ({ exhaustion: { tabId: 1, snapshotId: page().snapshotId, ref: 'end', quote: '没有更多' } }) }
  const operations = { state: () => ({ searchReady: true, needsGreeting: false }), captured: () => undefined,
    complete: () => complete, remaining: () => 1, recoveryTools: () => [],
    tools: [{ name: 'sourcing_confirm_search', execute: async () => ({}) }, { name: 'sourcing_finish', execute: async () => { complete = true } }] }
  const agent = async options => {
    const recovery = options.initialToolResults.at(-1).value.recovery
    assert.equal(recovery.obstruction.returnFrameId, 7)
    assert.equal(recovery.obstruction.activeFrameId, 0)
    assert.deepEqual(snapshots, [7, 0])
    const before = reads
    await options.beforeTurn(signal);assert.equal(reads, before, 'observing the obstruction does not restart the failed route')
    overlay = false;broker.inputRevision++
    await options.beforeTurn(signal);assert.equal(reads, before, 'closing the popup still requires returning to the list frame')
    await snapshot.execute({ frameId: recovery.obstruction.returnFrameId })
    await options.beforeTurn(signal)
    assert.equal(complete, true)
    return { status: 'completed', message: 'recovered', turns: 2, modelMs: 0, toolMs: 0 }
  }
  const result = await runSourcingWorkflow({ createSourcingDriver: () => driver },
    { broker, job: { requirements: { listCriteria: [], criteria: [] } }, signal }, operations, agent,
    { system: '', goal: {}, tools: [], signal })
  assert.equal(result.status, 'completed')
})

test('tryDismissObstruction auto-closes a custom outer-frame overlay modal with dialogCount=0 and restores the iframe', async () => {
  const signal = new AbortController().signal
  let frameId = 7, revision = 0, overlay = true
  const clicks = [], frames = []
  const inspections = new Map()
  const makePage = () => ({
    tabId: 1, frameId, snapshotId: `s${revision}`, documentId: `doc-${frameId}`,
    url: 'https://www.zhipin.com/web/chat/recommend', format: 'dom',
    viewport: { width: 1440, height: 800 },
    dialogs: [],
    items: frameId === 0 && overlay
      ? [
          { ref: 'banner-buy', role: 'button', name: '立即购买', bounds: { x: 600, y: 500, width: 140, height: 40 } },
          { ref: 'overlay-x', role: 'div', name: '', bounds: { x: 960, y: 120, width: 28, height: 28 } },
        ]
      : [{ ref: 'job-select', role: 'div', name: '销售经理', states: overlay ? ['occluded'] : [], bounds: { x: 1100, y: 74, width: 140, height: 30 } }],
  })
  let current = makePage()
  const broker = {
    currentPage: () => current,
    inspectRefs: async (page, refs) => {
      for (const ref of refs) {
        if (ref === 'overlay-x') {
          inspections.set(`${page.snapshotId}:${ref}`, {
            element: { ref, visible: true, attributes: { class: 'boss-popup__close' } },
            ancestors: [{ attributes: { class: 'activity-mask-overlay' } }],
          })
        }
      }
    },
    getInspection: (page, ref) => inspections.get(`${page.snapshotId}:${ref}`),
    tools: [
      {
        name: 'browser_snapshot',
        inputSchema: { properties: { frameId: {}, format: {}, viewportOnly: {} } },
        execute: async args => {
          frameId = args.frameId ?? frameId
          frames.push(frameId)
          revision++
          current = makePage()
          return current
        },
      },
      {
        name: 'browser_click',
        inputSchema: { properties: { tabId: {}, snapshotId: {}, ref: {}, purpose: {} } },
        execute: async args => {
          clicks.push(args.ref)
          if (args.ref === 'overlay-x') overlay = false
          revision++
          current = makePage()
          return { dispatched: true, snapshot: current }
        },
      },
    ],
  }
  const outcome = await tryDismissObstruction({ broker, signal, reason: 'ELEMENT_OCCLUDED', checkOuterFrame: true })
  assert.equal(outcome.dismissed, true)
  assert.equal(outcome.method, 'overlay_inspected_icon')
  assert.deepEqual(clicks, ['overlay-x'])
  assert.equal(current.frameId, 7, 'must restore the original recommend iframe after dismissing outer popup')
  assert.equal(frames.at(-1), 7)
})

test('tryDismissObstruction never dismisses auth/risk/payment dialogs or active resume dialogs', async () => {
  const signal = new AbortController().signal
  let clicks = 0
  for (const scenario of [
    { name: 'risk', page: { tabId: 1, frameId: 0, snapshotId: 's1', url: 'https://www.zhipin.com/web/chat/recommend', dialogs: [{ ref: 'd1', text: '安全验证 请滑动完成拼图', closeRef: 'x' }], items: [{ ref: 'x', name: '关闭', dialogRef: 'd1' }] } },
    { name: 'payment', page: { tabId: 1, frameId: 0, snapshotId: 's1', url: 'https://www.zhipin.com/web/chat/recommend', dialogs: [{ ref: 'd1', text: '今日打招呼上限，请购买畅聊卡', closeRef: 'x' }], items: [{ ref: 'x', name: '我知道了', dialogRef: 'd1' }] } },
    { name: 'resume', hasOpenResume: true, page: { tabId: 1, frameId: 0, snapshotId: 's1', url: 'https://www.zhipin.com/web/chat/recommend', dialogs: [{ ref: 'd1', text: '张先生 工作经历 5年', closeRef: 'x' }], items: [{ ref: 'x', name: '关闭', dialogRef: 'd1' }] } },
  ]) {
    const broker = {
      currentPage: () => scenario.page,
      tools: [
        { name: 'browser_snapshot', inputSchema: { properties: {} }, execute: async () => scenario.page },
        { name: 'browser_click', inputSchema: { properties: {} }, execute: async () => { clicks++; return {} } },
        { name: 'browser_press_key', inputSchema: { properties: {} }, execute: async () => { clicks++; return {} } },
      ],
    }
    const outcome = await tryDismissObstruction({ broker, signal, hasOpenResume: !!scenario.hasOpenResume, reason: 'ELEMENT_OCCLUDED', allowEscape: true })
    assert.equal(outcome.dismissed, false, `must not auto-dismiss ${scenario.name} dialog`)
  }
  assert.equal(clicks, 0)
})

test('runSourcingWorkflow auto-dismisses an outer-frame overlay on ELEMENT_OCCLUDED with zero LLM turns', async () => {
  const signal = new AbortController().signal
  let frameId = 7, revision = 0, overlay = true, complete = false, agentCalls = 0
  const makePage = () => ({
    tabId: 1, frameId, snapshotId: `s${revision}`, documentId: `doc-${frameId}`,
    url: 'https://www.zhipin.com/web/chat/recommend', format: 'dom',
    viewport: { width: 1440, height: 800 },
    dialogs: [],
    items: frameId === 0 && overlay
      ? [{ ref: 'dismiss-btn', role: 'button', name: '我知道了', bounds: { x: 640, y: 520, width: 100, height: 36 } }]
      : [{ ref: 'end', role: 'div', name: '没有更多', states: overlay ? ['occluded'] : [] }],
  })
  let current = makePage()
  const broker = {
    currentPage: () => current,
    inputRevision: 0,
    contextSnapshot: () => undefined,
    tools: [
      {
        name: 'browser_snapshot',
        inputSchema: { properties: { frameId: {}, format: {}, viewportOnly: {} } },
        execute: async args => { frameId = args.frameId ?? frameId; revision++; current = makePage(); return current },
      },
      {
        name: 'browser_click',
        inputSchema: { properties: { tabId: {}, snapshotId: {}, ref: {}, purpose: {} } },
        execute: async args => { if (args.ref === 'dismiss-btn') overlay = false; broker.inputRevision++; revision++; current = makePage(); return { snapshot: current } },
      },
    ],
  }
  const driver = {
    recognizes: async () => true,
    prepareSearch: async () => {
      if (overlay) throw new Error('ELEMENT_OCCLUDED')
      return { tabId: 1, snapshotId: current.snapshotId, ref: 'pos', mode: 'position', filters: [] }
    },
    cards: async () => [],
    advance: async () => ({ exhaustion: { tabId: 1, snapshotId: current.snapshotId, ref: 'end', quote: '没有更多' } }),
  }
  const operations = {
    state: () => ({ searchReady: false, needsGreeting: false }),
    captured: () => undefined,
    complete: () => complete,
    remaining: () => 1,
    recoveryTools: () => [],
    tools: [
      { name: 'sourcing_confirm_search', execute: async () => ({}) },
      { name: 'sourcing_finish', execute: async () => { complete = true } },
    ],
  }
  const agent = async () => { agentCalls++; return { status: 'stopped', message: 'unexpected LLM call', turns: 1, modelMs: 0, toolMs: 0 } }
  const result = await runSourcingWorkflow({ createSourcingDriver: () => driver },
    { broker, job: { requirements: { listCriteria: [], criteria: [] } }, signal }, operations, agent,
    { system: '', goal: {}, tools: [], signal })
  assert.equal(result.status, 'completed')
  assert.equal(agentCalls, 0, 'outer promo popup should be dismissed without invoking LLM')
})

test('BOSS filter driver waits for filter options to render after confirm/clear shell appears', async () => {
  const signal = new AbortController().signal
  let revision = 0, panelOpen = false, optionsRendered = false, applied = false
  const clicks = []
  const makePage = () => ({
    tabId: 1, frameId: 3522, frameInteraction: 'same-origin', snapshotId: `s${revision}`, documentId: 'doc-3522',
    url: 'https://www.zhipin.com/web/frame/recommend/?jobid=job123', tabUrl: 'https://www.zhipin.com/web/chat/recommend',
    format: 'dom', viewport: { width: 1400, height: 760 }, dialogs: [],
    items: [
      { ref: 'job-title', role: 'div', name: '销售经理 _ 北京 15-25K', bounds: { x: 900, y: 12, width: 240, height: 36 } },
      { ref: 'city', role: 'div', name: '北京', bounds: { x: 700, y: 74, width: 60, height: 28 } },
      { ref: 'filter-btn', role: 'div', name: '筛选', bounds: { x: 1300, y: 74, width: 60, height: 28 } },
      ...(panelOpen ? [
        { ref: 'clear-btn', role: 'div', name: '清除', bounds: { x: 1180, y: 628, width: 60, height: 32 } },
        { ref: 'confirm-btn', role: 'div', name: '确定', bounds: { x: 1280, y: 628, width: 60, height: 32 } },
        ...(optionsRendered ? [
          { ref: 'edu-bk', role: 'div', name: '本科', states: clicks.includes('edu-bk') ? ['selected'] : [], bounds: { x: 1060, y: 430, width: 60, height: 30 } },
          { ref: 'edu-ss', role: 'div', name: '硕士', states: clicks.includes('edu-ss') ? ['selected'] : [], bounds: { x: 1130, y: 430, width: 60, height: 30 } },
          { ref: 'edu-bs', role: 'div', name: '博士', states: clicks.includes('edu-bs') ? ['selected'] : [], bounds: { x: 1200, y: 430, width: 60, height: 30 } },
          { ref: 'exp-1-3', role: 'div', name: '1-3年', states: clicks.includes('exp-1-3') ? ['selected'] : [], bounds: { x: 1060, y: 480, width: 60, height: 30 } },
        ] : []),
      ] : []),
      { ref: 'end', role: 'div', name: '没有更多', bounds: { x: 400, y: 600, width: 100, height: 24 } },
    ],
  })
  let current = makePage()
  let postFilterSnapshots = 0
  const broker = {
    currentPage: () => current,
    tools: [
      { name: 'browser_network_requests', inputSchema: { properties: {} }, execute: async () => ({ requests: [] }) },
      { name: 'browser_list_frames', inputSchema: { properties: {} }, execute: async () => ({ frames: [{ frameId: 3522, url: current.url }] }) },
      {
        name: 'browser_snapshot',
        inputSchema: { properties: { tabId: {}, frameId: {}, format: {}, viewportOnly: {} } },
        execute: async () => {
          if (panelOpen && !optionsRendered && ++postFilterSnapshots >= 2) optionsRendered = true
          revision++; current = makePage(); return current
        },
      },
      {
        name: 'browser_click',
        inputSchema: { properties: { tabId: {}, snapshotId: {}, ref: {}, purpose: {} } },
        execute: async args => {
          clicks.push(args.ref)
          if (args.ref === 'filter-btn') panelOpen = true // options still loading!
          if (args.ref === 'confirm-btn') { panelOpen = false; applied = true }
          revision++; current = makePage(); return { snapshot: current }
        },
      },
    ],
  }
  const driver = new BossSourcingDriver({
    broker,
    signal,
    job: {
      jobName: '销售经理',
      platformJobs: { boss: [{ id: 'job123', name: '销售经理' }] },
      searchFilters: { city: '北京市/北京市', education: '本科', experience: '1–3年' },
    },
  })
  const proof = await driver.prepareSearch()
  assert.equal(applied, true, 'must wait for async filter options and confirm instead of immediately handing off')
  assert.equal(proof.mode, 'position')
  assert.deepEqual(driver.appliedUiFilters().slice().sort(), ['city', 'education', 'experience'])
})

test('filter handoff immediately resumes the fast driver once AI closes the filter drawer without extra confirm turns', async () => {
  const signal = new AbortController().signal
  let drawerOpen = true, preparations = 0, complete = false
  const makePage = () => ({
    tabId: 1, frameId: 3582, snapshotId: drawerOpen ? 's-open' : 's-closed', documentId: 'doc-1',
    url: 'https://www.zhipin.com/web/chat/recommend', format: 'dom',
    items: drawerOpen
      ? [
          { ref: 'clear', role: 'div', name: '清除', bounds: { x: 1180, y: 628, width: 60, height: 32 } },
          { ref: 'confirm', role: 'div', name: '确定', bounds: { x: 1280, y: 628, width: 60, height: 32 } },
        ]
      : [{ ref: 'end', role: 'div', name: '没有更多' }],
  })
  const broker = {
    currentPage: makePage,
    inputRevision: 0,
    contextSnapshot: () => undefined,
    tools: [{ name: 'browser_snapshot', inputSchema: { properties: { frameId: {}, format: {}, viewportOnly: {} } }, execute: async () => makePage() }],
  }
  const driver = {
    recognizes: async () => true,
    prepareSearch: async () => {
      if (++preparations === 1) throw new Error('SOURCING_HANDOFF: boss_filters_not_applied')
      return { tabId: 1, snapshotId: 's-closed', ref: 'pos', mode: 'position', filters: [] }
    },
    cards: async () => [],
    advance: async () => ({ exhaustion: { tabId: 1, snapshotId: 's-closed', ref: 'end', quote: '没有更多' } }),
  }
  const operations = {
    state: () => ({ searchReady: false, needsGreeting: false }),
    captured: () => undefined,
    complete: () => complete,
    remaining: () => 1,
    recoveryTools: () => [],
    tools: [
      { name: 'sourcing_confirm_search', execute: async () => ({}) },
      { name: 'sourcing_finish', execute: async () => { complete = true } },
    ],
  }
  let seenReasoningMode
  const agent = async opts => {
    seenReasoningMode = opts.reasoningMode
    // Simulate AI clicking 确定 which closes the filter drawer; next beforeTurn must immediately resume fast driver.
    drawerOpen = false
    broker.inputRevision++
    await opts.beforeTurn(signal)
    assert.equal(opts.isComplete(), true, 'fast driver should resume immediately once filter drawer closes')
    return { status: 'completed', message: 'resumed', turns: 1, modelMs: 0, toolMs: 0 }
  }
  const result = await runSourcingWorkflow({ createSourcingDriver: () => driver },
    { broker, job: { requirements: { listCriteria: [], criteria: [] } }, signal }, operations, agent,
    { system: '', goal: {}, tools: [], signal })
  assert.equal(result.status, 'completed')
  assert.equal(preparations, 2)
  assert.equal(seenReasoningMode, 'fast')
})

test('startup header handoffs auto-dismiss custom overlays with zero LLM turns, and fall back to fast mode when AI is needed', async () => {
  const signal = new AbortController().signal
  let overlay = true, complete = false, agentCalls = 0, revision = 0
  const makePage = () => ({
    tabId: 1, frameId: 0, snapshotId: `s${revision}`, documentId: 'doc-1',
    url: 'https://lpt.liepin.com/recommend', format: 'dom',
    viewport: { width: 1440, height: 800 },
    dialogs: [],
    items: overlay
      ? [{ ref: 'promo-dismiss', role: 'button', name: '暂不需要', bounds: { x: 640, y: 520, width: 100, height: 36 } }]
      : [{ ref: 'end', role: 'div', name: '没有更多' }],
  })
  let current = makePage()
  const broker = {
    currentPage: () => current,
    inputRevision: 0,
    contextSnapshot: () => undefined,
    tools: [
      { name: 'browser_snapshot', inputSchema: { properties: { format: {}, viewportOnly: {} } }, execute: async () => { revision++; current = makePage(); return current } },
      { name: 'browser_click', inputSchema: { properties: { tabId: {}, snapshotId: {}, ref: {}, purpose: {} } }, execute: async args => { if (args.ref === 'promo-dismiss') overlay = false; broker.inputRevision++; revision++; current = makePage(); return { snapshot: current } } },
    ],
  }
  const driver = {
    recognizes: async () => true,
    prepareSearch: async () => {
      if (overlay) throw new Error('SOURCING_HANDOFF: search_header_not_visible')
      return { tabId: 1, snapshotId: current.snapshotId, ref: 'pos', mode: 'position', filters: [] }
    },
    cards: async () => [],
    advance: async () => ({ exhaustion: { tabId: 1, snapshotId: current.snapshotId, ref: 'end', quote: '没有更多' } }),
  }
  const operations = {
    state: () => ({ searchReady: false, needsGreeting: false }),
    captured: () => undefined,
    complete: () => complete,
    remaining: () => 1,
    recoveryTools: () => [],
    tools: [
      { name: 'sourcing_confirm_search', execute: async () => ({}) },
      { name: 'sourcing_finish', execute: async () => { complete = true } },
    ],
  }
  const res1 = await runSourcingWorkflow({ createSourcingDriver: () => driver },
    { broker, job: { requirements: { listCriteria: [], criteria: [] } }, signal }, operations,
    async () => { agentCalls++; return { status: 'stopped', message: 'unexpected', turns: 1, modelMs: 0, toolMs: 0 } },
    { system: '', goal: {}, tools: [], signal })
  assert.equal(res1.status, 'completed')
  assert.equal(agentCalls, 0)

  // Now simulate an unrecognized custom poster + a stacked safe guide popup underneath:
  // AI handles popup #1 in fast mode (never deep), then beforeTurn auto-dismisses popup #2.
  let stage = 2 // 2 = unrecognized poster, 1 = stacked "我知道了" guide, 0 = clean
  complete = false
  let seenMode, seenEscalate
  const makeStacked = () => ({
    tabId: 1, frameId: 0, snapshotId: `st${revision}`, documentId: 'doc-1',
    url: 'https://lpt.liepin.com/recommend', format: 'dom',
    viewport: { width: 1440, height: 800 },
    dialogs: [],
    items: stage === 2
      ? [{ ref: 'poster-cta', role: 'button', name: '立即抢购', bounds: { x: 640, y: 520, width: 120, height: 40 } }]
      : stage === 1
      ? [{ ref: 'guide-ok', role: 'button', name: '我知道了', bounds: { x: 640, y: 520, width: 100, height: 36 } }]
      : [{ ref: 'end', role: 'div', name: '没有更多' }],
  })
  current = makeStacked()
  const stackedBroker = {
    currentPage: () => current,
    inputRevision: 0,
    contextSnapshot: () => undefined,
    tools: [
      { name: 'browser_snapshot', inputSchema: { properties: { format: {}, viewportOnly: {} } }, execute: async () => { revision++; current = makeStacked(); return current } },
      { name: 'browser_click', inputSchema: { properties: { tabId: {}, snapshotId: {}, ref: {}, purpose: {} } }, execute: async args => { if (args.ref === 'guide-ok') stage = 0; stackedBroker.inputRevision++; revision++; current = makeStacked(); return { snapshot: current } } },
    ],
  }
  const stackedDriver = {
    recognizes: async () => true,
    prepareSearch: async () => {
      if (stage > 0) throw new Error('SOURCING_HANDOFF: search_header_not_visible')
      return { tabId: 1, snapshotId: current.snapshotId, ref: 'pos', mode: 'position', filters: [] }
    },
    cards: async () => [],
    advance: async () => ({ exhaustion: { tabId: 1, snapshotId: current.snapshotId, ref: 'end', quote: '没有更多' } }),
  }
  const res2 = await runSourcingWorkflow({ createSourcingDriver: () => stackedDriver },
    { broker: stackedBroker, job: { requirements: { listCriteria: [], criteria: [] } }, signal }, operations,
    async opts => {
      seenMode = opts.reasoningMode
      seenEscalate = opts.escalateReasoning
      // AI dismisses poster #1, revealing stacked guide #2
      stage = 1
      stackedBroker.inputRevision++
      revision++
      current = makeStacked()
      await opts.beforeTurn(signal)
      assert.equal(stage, 0, 'stacked safe popup should be auto-dismissed in beforeTurn')
      assert.equal(opts.isComplete(), true)
      return { status: 'completed', message: 'recovered', turns: 1, modelMs: 0, toolMs: 0 }
    },
    { system: '', goal: {}, tools: [], signal })
  assert.equal(res2.status, 'completed')
  assert.equal(seenMode, 'fast')
  assert.equal(seenEscalate, false)
})

test('job51 prepareSearch hands off immediately on un-dismissible startup dialog instead of waiting 7 seconds', async () => {
  const signal = new AbortController().signal
  const page = {
    tabId: 1, frameId: 0, snapshotId: 's1', documentId: 'doc-1',
    url: 'https://ehire.51job.com/Revision/talent/search-recommend', format: 'dom',
    viewport: { width: 1440, height: 800 },
    dialogs: [{ ref: 'd1', text: '升级会员立享特权', closeRef: 'x' }],
    items: [{ ref: 'x', role: 'button', name: '关闭', dialogRef: 'd1', bounds: { x: 900, y: 120, width: 24, height: 24 } }],
  }
  const broker = {
    currentPage: () => page,
    inspectRefs: async () => {},
    getInspection: () => undefined,
    tools: [
      { name: 'browser_snapshot', inputSchema: { properties: { format: {}, viewportOnly: {} } }, execute: async () => page },
      { name: 'browser_click', inputSchema: { properties: { tabId: {}, snapshotId: {}, ref: {}, purpose: {} } }, execute: async () => ({}) },
      { name: 'browser_inspect_element', inputSchema: { properties: {} }, execute: async () => ({}) },
    ],
  }
  const driver = new Job51SourcingDriver({
    broker,
    signal,
    job: { jobName: '测试岗位', platformJobs: { job51: [{ id: '1', name: '测试岗位' }] } },
  })
  const started = Date.now()
  await assert.rejects(() => driver.prepareSearch(), /job51_dialog_requires_interpretation/)
  assert.ok(Date.now() - started < 1500, 'must not burn 7s polling while blocked by a startup dialog')
})
