import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SourcingPacer, SourcingSafetyLimitError, isSourcingSafetyLimit } from '../lib/lib/sourcing/safety-pacing.js'
import { assertPlatformPageLogin, isPlatformRiskControl, platformPageRiskReason } from '../lib/lib/platform-login.js'
import { LiepinSourcingDriver } from '../lib/lib/platforms/liepin/sourcing-driver.js'
import { runSourcingWorkflow } from '../lib/lib/sourcing/fast-runner.js'

test('SourcingPacer deducts elapsed model time and triggers batch pause with readable progress', async () => {
  let now = 1000
  const sleeps = [], messages = []
  const pacer = new SourcingPacer('liepin', 10, {
    openResumeIntervalMs: [5000, 5000],
    openResumeBatchSize: [2, 2],
    openResumeBatchPauseMs: [25000, 25000],
    maxOpenedResumes: 3,
  }, {
    now: () => now,
    sleep: async ms => { sleeps.push(ms); now += ms },
    random: min => min,
  })
  const signal = new AbortController().signal
  const progress = async msg => { messages.push(msg) }

  // 1st open: immediate
  await pacer.beforeOpenResume(signal, progress)
  assert.deepEqual(sleeps, [])

  // Simulate 3s spent in LLM assessment -> only waits remaining 2s
  now += 3000
  await pacer.beforeOpenResume(signal, progress)
  assert.deepEqual(sleeps, [2000])
  assert.match(messages.at(-1), /2 秒/)

  // 2nd open completed the batch (size=2) -> 3rd open waits batch pause minus elapsed time
  now += 5000
  await pacer.beforeOpenResume(signal, progress)
  assert.deepEqual(sleeps, [2000, 20000])
  assert.match(messages.at(-1), /20 秒/)

  // 4th open exceeds maxOpenedResumes=3
  await assert.rejects(
    pacer.beforeOpenResume(signal, progress),
    error => isSourcingSafetyLimit(error) && error instanceof SourcingSafetyLimitError && error.kind === 'opened_resumes',
  )
})

test('SourcingPacer enforces greeting interval and batch pause', async () => {
  let now = 10000
  const sleeps = []
  const pacer = new SourcingPacer('liepin', 5, {
    greetingIntervalMs: [12000, 12000],
    greetingBatchSize: [2, 2],
    greetingBatchPauseMs: [40000, 40000],
  }, {
    now: () => now,
    sleep: async ms => { sleeps.push(ms); now += ms },
    random: min => min,
  })
  const signal = new AbortController().signal

  await pacer.beforeGreeting(0, 5000, signal)
  assert.deepEqual(sleeps, [])
  pacer.recordGreetingDispatched()

  now += 4000
  await pacer.beforeGreeting(10000, 5000, signal)
  assert.deepEqual(sleeps, [8000])
  pacer.recordGreetingDispatched()

  now += 10000
  await pacer.beforeGreeting(now - 10000, 5000, signal)
  assert.deepEqual(sleeps, [8000, 30000])
})

test('platformPageRiskReason detects in-page captcha/rate-limit dialogs without false-positiving on resumes', () => {
  assert.equal(platformPageRiskReason({
    url: 'https://lpt.liepin.com/recommend',
    dialogs: [{ ref: 'd1', text: '安全验证 请向右滑动完成拼图' }],
  }), '弹窗提示“安全验证”')

  assert.equal(platformPageRiskReason({
    url: 'https://lpt.liepin.com/search',
    items: [{ ref: 't1', role: 'alert', name: '操作过于频繁，请稍后再试', states: [] }],
  }), '页面提示“操作过于频繁”')

  // Resume dialog containing security keywords MUST NOT trigger risk control
  assert.equal(platformPageRiskReason({
    url: 'https://lpt.liepin.com/recommend',
    dialogs: [{ ref: 'd2', text: '张先生 32岁 工作经历：负责登录安全验证、反爬风控与异常处理系统架构' }],
  }), undefined)

  assert.throws(
    () => assertPlatformPageLogin({
      url: 'https://lpt.liepin.com/recommend',
      dialogs: [{ ref: 'd3', text: '检测到异常访问，请完成人机验证' }],
    }, 'liepin'),
    error => isPlatformRiskControl(error) && /猎聘触发风控保护/.test(error.message),
  )
})

test('LiepinSourcingDriver stays at current scroll position when closing resume on same document', async () => {
  const scrolls = []
  let dialogOpen = true
  const makePage = () => ({
    tabId: 1, snapshotId: dialogOpen ? 's1' : 's2', documentId: 'doc-1', format: 'dom',
    url: 'https://lpt.liepin.com/recommend',
    viewport: { width: 1440, height: 700, scrollY: 1800 },
    dialogs: dialogOpen ? [{ ref: 'dlg', text: '张先生 30岁 工作经历：后端开发工程师' }] : [],
    items: dialogOpen ? [
      { ref: 'dlg', role: 'dialog', name: '张先生', bounds: { x: 100, y: 50, width: 800, height: 600 } },
      { ref: 'close', role: 'button', name: '关闭', dialogRef: 'dlg', bounds: { x: 860, y: 60, width: 24, height: 24 } },
    ] : [],
  })
  let current = makePage()
  const broker = {
    currentPage: () => current,
    inspectRefs: async () => {},
    getInspection: (_page, ref) => ref === 'close' ? { element: { attributes: { class: 'closeBtn--abc' } }, ancestors: [] } : undefined,
    tools: [
      { name: 'browser_click', execute: async () => { dialogOpen = false; current = makePage(); return {} } },
      { name: 'browser_snapshot', execute: async () => { current = makePage(); return current } },
      { name: 'browser_scroll', execute: async args => { scrolls.push(args); return {} } },
    ],
  }
  const driver = new LiepinSourcingDriver({ broker, job: { sourceMode: 'recommend' }, signal: new AbortController().signal })
  driver.listDocument = 'doc-1'
  const returned = await driver.returnToList()
  assert.equal(returned, undefined)
  assert.equal(scrolls.length, 0, 'closing a same-document resume drawer must not scroll back to top')
})

test('runSourcingWorkflow stops immediately on risk control without AI recovery and gracefully stops on safety limit', async () => {
  const requirements = { keyword: 'Java', listCriteria: [{ field: 'education', requirement: '本科', quote: '本科' }], criteria: [{ id: 'java', label: 'Java', quote: 'Java开发', weight: 100, must: true }] }
  let fallbackCalls = 0
  const finished = []
  const skipped = []

  // Case 1: risk control error must never trigger AI fallback
  const riskPage = { tabId: 1, snapshotId: 's1', url: 'https://lpt.liepin.com/recommend', dialogs: [{ ref: 'd1', text: '安全验证 拖动下方滑块' }], items: [] }
  await assert.rejects(
    runSourcingWorkflow(
      { createSourcingDriver: () => ({ recognizes: async () => true, prepareSearch: async () => ({ tabId: 1, snapshotId: 's1', ref: 'p', mode: 'position', filters: [] }), cards: async () => [], open: async () => { throw new Error('unexpected') }, resume: async () => { throw new Error('unexpected') }, returnToList: async () => {}, advance: async () => ({}), greeting: async () => { throw new Error('unexpected') } }) },
      { broker: { currentPage: () => riskPage, tools: [] }, job: { requirements, candidates: [], searchFilters: {}, jobName: 'Java', limit: 2 }, signal: new AbortController().signal },
      { tools: [], recoveryTools: () => [], preview: async () => ({ text: '', duplicate: false }), complete: () => false, remaining: () => 2, state: () => ({ searchReady: true, needsGreeting: false }), captured: () => undefined },
      async () => { fallbackCalls++; return { status: 'completed', message: '', turns: 1, modelMs: 1, toolMs: 1 } },
      { system: '', goal: {}, tools: [], signal: new AbortController().signal, maxTurns: 2 },
    ),
    error => isPlatformRiskControl(error),
  )
  assert.equal(fallbackCalls, 0, 'risk control must halt immediately without handing off to AI recovery')

  // Case 2: safety limit on opened resumes skips pending candidate and finishes cleanly
  let done = false, pending
  const pacer = new SourcingPacer('liepin', 5, {
    openResumeIntervalMs: [0, 0],
    closeResumePauseMs: [0, 0],
    maxOpenedResumes: 0,
  }, { sleep: async () => {} })
  const cards = [{ sourceId: '1', name: '陈先生', text: '本科 Java开发', ref: 'c1', openRef: 'c1', evidenceRefs: ['c1'] }]
  const okPage = { tabId: 1, snapshotId: 's1', url: 'https://lpt.liepin.com/recommend', dialogs: [], items: [] }
  const result = await runSourcingWorkflow(
    { createSourcingDriver: () => ({
      recognizes: async () => true,
      prepareSearch: async () => ({ tabId: 1, snapshotId: 's1', ref: 'p', mode: 'position', filters: [] }),
      cards: async () => cards,
      open: async () => { throw new Error('must not open resume past safety limit') },
      resume: async () => { throw new Error('unexpected') },
      returnToList: async () => {},
      advance: async () => ({}),
      greeting: async () => { throw new Error('unexpected') },
    }) },
    { broker: { currentPage: () => okPage, tools: [] }, job: { requirements, candidates: [], searchFilters: {}, jobName: 'Java', limit: 2 }, signal: new AbortController().signal, pacer },
    {
      tools: [
        { name: 'sourcing_confirm_search', readOnly: false, description: '', inputSchema: {}, execute: async () => ({ searchReady: true }) },
        { name: 'sourcing_select_candidate', readOnly: false, description: '', inputSchema: {}, execute: async () => { pending = '陈先生'; return { qualified: true, duplicate: false } } },
        { name: 'sourcing_skip_candidate', readOnly: false, description: '', inputSchema: {}, execute: async args => { skipped.push(args.reason); pending = undefined; return { skipped: true } } },
        { name: 'sourcing_finish', readOnly: false, description: '', inputSchema: {}, execute: async args => { finished.push(args); done = true; return {} } },
      ],
      recoveryTools: () => [],
      preview: async card => ({ text: card.text, duplicate: false, candidateKey: card.sourceId }),
      complete: () => done,
      remaining: () => 2,
      state: () => ({ searchReady: true, pending, needsGreeting: false }),
      captured: () => undefined,
    },
    async opts => {
      await opts.tools[0].execute({ candidates: [{ sourceId: '1', listAssessments: [{ field: 'education', state: 'match', evidenceId: 0, reason: '本科' }] }] }, opts.signal)
      return { status: 'completed', message: 'ok', turns: 1, modelMs: 1, toolMs: 1 }
    },
    { system: '', goal: {}, tools: [], signal: new AbortController().signal, maxTurns: 2 },
  )
  assert.equal(result.status, 'completed')
  assert.equal(skipped.length, 1)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].status, 'stopped')
  assert.match(finished[0].reason, /保护账号安全/)
})
