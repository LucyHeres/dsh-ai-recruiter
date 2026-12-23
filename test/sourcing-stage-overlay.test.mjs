import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const source = buildSync({
  entryPoints: ['src/client/features/sourcing-stage-overlay.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  external: ['react', 'react/*'],
}).outputFiles[0].text

function elements(el) {
  if (Array.isArray(el)) return el.flatMap(elements)
  if (el == null || typeof el === 'boolean') return []
  return typeof el === 'object' ? [el, ...elements(el.props?.children)] : [el]
}
const text = el => elements(el).filter(item => typeof item !== 'object').join(' ')
const find = (tree, pred) => elements(tree).find(row => row?.props && pred(row))

function mountStage(props) {
  const states = []
  const refs = []
  let effects = []
  let idx = 0
  let refIdx = 0
  const react = {
    ...require('react'),
    useState: initial => {
      const i = idx++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useRef: value => {
      const i = refIdx++
      return refs[i] ??= { current: value }
    },
    useMemo: fn => fn(),
    useEffect: (effect, deps) => { effects.push({ effect, deps }) },
  }
  const module = { exports: {} }
  runInNewContext(source, {
    module,
    exports: module.exports,
    require: name => (name === 'react' ? react : require(name)),
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    document: { addEventListener: () => {}, removeEventListener: () => {} },
  })
  const render = () => {
    idx = 0
    refIdx = 0
    effects = []
    return module.exports.SourcingStageOverlay(props)
  }
  return { render, effects: () => effects }
}

test('SourcingStageOverlay renders split docks and labels core_cutoff as 淘汰 without 熔断', async () => {
  const rows = [
    { key: 'a', name: '甲', platform: 'boss', outcome: 'core_cutoff', score: 25, reason: '缺少核心经验' },
    { key: 'b', name: '乙', platform: 'boss', outcome: 'qualified', score: 90, reason: '全面匹配' },
  ]
  let minimized = false
  const run = {
    id: 'run-1',
    jobId: 'job-1',
    status: 'running',
    phase: 'evaluating',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    limit: 5,
    candidateCount: 1,
    minimumScore: 74,
    detail: '',
    channels: [{ platform: 'boss', status: 'running', detail: '', limit: 5, candidateCount: 1 }],
  }
  const rpc = async method => {
    assert.equal(method, 'sourcingScreening')
    return rows
  }
  const stage = mountStage({
    jobName: '大客户销售',
    run,
    phaseText: 'AI 正在评估匹配度',
    rpc,
    minimized: false,
    onMinimize: () => { minimized = true },
    onRestore: () => {},
    onClose: () => {},
    onOpenScreening: () => {},
    onStop: () => {},
  })

  // Trigger initial render and poll effect (in Node, reducedMotion() is false; test minimized pill & copy directly)
  const tree = stage.render()
  assert.doesNotMatch(text(tree), /熔断/)
  const rejectDock = find(tree, row => row.props['aria-label'] === '已淘汰候选人')
  const passDock = find(tree, row => row.props['aria-label'] === '已达标晋级池')
  assert.ok(rejectDock, 'left 已淘汰 dock is always rendered')
  assert.ok(passDock, 'right 已达标 dock is always rendered')
  const hero = find(tree, row => row.props.className?.split(' ').includes('air-stage-hero'))
  assert.equal(hero.props.onMouseEnter, undefined)
  assert.equal(hero.props.onMouseLeave, undefined)
  assert.match(text(find(tree, row => row.props.className === 'air-stage-hero-wrap is-scanning')), /AI 正在评估匹配度/)

  const minBtn = find(tree, row => row.type === 'button' && text(row).includes('收起后台'))
  assert.ok(minBtn)
  minBtn.props.onClick()
  assert.equal(minimized, true)

  // Minimized pill renders cleanly with expand affordance
  const miniStage = mountStage({
    jobName: '大客户销售',
    run,
    phaseText: 'AI 正在评估匹配度',
    rpc,
    minimized: true,
    onMinimize: () => {},
    onRestore: () => {},
    onClose: () => {},
    onOpenScreening: () => {},
  })
  const miniTree = miniStage.render()
  assert.match(text(miniTree), /AI 寻聘中.*展开/)
  assert.doesNotMatch(text(miniTree), /熔断/)
})

test('SourcingStageOverlay scrubs 熔断 from historical reason text', async () => {
  const rows = [
    { key: 'a', name: '甲', platform: 'boss', outcome: 'core_cutoff', score: 25, reason: '核心熔断跳过：缺少行业经验' },
  ]
  const run = {
    id: 'run-2',
    jobId: 'job-1',
    status: 'completed',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    limit: 5,
    candidateCount: 0,
    minimumScore: 74,
    detail: '',
    channels: [{ platform: 'boss', status: 'completed', detail: '', limit: 5, candidateCount: 0 }],
  }
  let cleanups = []
  const stage = mountStage({
    jobName: '销售经理',
    run,
    phaseText: '',
    rpc: async () => rows,
    minimized: true, // instant settle without animation timers
    onMinimize: () => {},
    onRestore: () => {},
    onClose: () => {},
    onOpenScreening: () => {},
  })
  stage.render()
  for (const eff of stage.effects()) {
    const c = eff.effect()
    if (typeof c === 'function') cleanups.push(c)
  }
  await new Promise(resolve => setImmediate(resolve))
  const settledMini = stage.render()
  assert.match(text(settledMini), /淘汰\s+1/)
  assert.doesNotMatch(text(settledMini), /熔断/)
  cleanups.forEach(fn => fn())
})

test('before the first screening, the overlay uses live preparation milestones without empty cards', () => {
  const props = { jobName: '销售经理', launch: { id: 'test', status: 'starting', platforms: ['liepin'], limit: 20 }, minimized: false }
  const stage = mountStage(props)
  const preparation = () => {
    const tree = stage.render()
    assert.ok(find(tree, row => row.props.className === 'air-stage-prep'))
    assert.equal(find(tree, row => /air-stage-hero|air-stage-dock|air-stage-pip/.test(row.props.className)), undefined)
    const current = find(tree, row => row.props['aria-current'] === 'step')
    assert.ok(current)
    const circles = elements(current).filter(row => row?.type === 'circle')
    assert.equal(circles.length, 2)
    const [track, arc] = circles.map(row => row.props)
    assert.equal(track.className, 'air-prep-track')
    assert.equal(track.strokeDasharray, undefined)
    assert.equal(arc.className, 'air-prep-arc')
    assert.equal(arc.strokeDasharray, '27 73')
    assert.deepEqual([track.cx, track.cy, track.r], [arc.cx, arc.cy, arc.r])
    return text(tree)
  }
  assert.match(preparation(), /正在读取职位要求/)
  props.launch.status = 'confirming'
  assert.match(preparation(), /无需重复点击/)
  props.run = { id: 'test', status: 'running', phase: 'connecting', channels: [{ platform: 'liepin', status: 'running' }],
    limit: 20, searchFilters: { city: '武汉市', education: '本科' }, requirements: { criteria: [{ label: '销售' }] } }
  assert.match(preparation(), /正在连接浏览器/)
  props.run.phase = 'searching'
  assert.match(preparation(), /正在为销售经理寻聘.*已读取职位要求.*1 个匹配维度.*武汉市 · 本科.*正在核对猎聘职位和筛选条件/)
  props.run.phase = 'reading'
  props.run.detail = '推荐职位已确认，正在按本轮要求初筛'
  assert.match(preparation(), /正在读取首批候选人/)
  props.run.detail = '正在对当前可见的 3 位候选人进行列表初筛'
  assert.ok(find(stage.render(), row => row.props['aria-label'] === '已达标晋级池'))
  props.run.detail = '正在寻找下一批候选人'
  props.run.scanned = 1
  assert.ok(find(stage.render(), row => row.props['aria-label'] === '已淘汰候选人'))
})

test('launch failures and finished empty runs keep their original recovery screens', () => {
  const props = { jobName: '销售经理', launch: { id: 'test', status: 'failed', platforms: ['boss'], error: '失败' } }
  assert.match(text(mountStage(props).render()), /本轮寻聘启动失败/)
  props.run = { id: 'test', channels: [], status: 'completed', limit: 5, detail: '' }
  assert.match(text(mountStage(props).render()), /本轮暂无达标人选/)
})

test('each platform prepares independently despite earlier results, events and elapsed time', () => {
  const channels = ['liepin', 'boss', 'job51'].map(platform => ({ platform, status: 'queued', candidateCount: 0 }))
  const run = { id: 'multi', jobId: 'job', channels, status: 'running', limit: 5, scanned: 0, candidateCount: 0,
    phase: 'searching', events: [], createdAt: new Date(Date.now() - 100000).toISOString() }
  const stage = mountStage({ run, jobName: '销售经理', minimized: false })
  for (const [index, label] of ['猎聘', 'BOSS 直聘', '前程无忧'].entries()) {
    const channel = channels[index]
    Object.assign(channel, { status: 'running', startedAt: new Date().toISOString(), screeningStarted: false })
    run.detail = '正在准备推荐人才'
    const prep = stage.render()
    assert.ok(text(prep).replaceAll(' ', '').includes('正在核对' + label.replaceAll(' ', '') + '职位和筛选条件'))
    assert.match(text(prep), new RegExp('第\\s*' + (index + 1) + '\\s*/\\s*3'))
    assert.doesNotMatch(text(prep), /平台页面还在确认中/)
    if (index) assert.match(text(prep), /沿用本轮职位要求.*已完成，1 人达标/)
    assert.equal(find(prep, row => row.props.className === 'air-stage-main'), undefined)
    channel.screeningStarted = true
    assert.ok(find(stage.render(), row => row.props.className === 'air-stage-main'))
    run.events.push({ message: '正在对当前可见的 2 位候选人进行列表初筛' })
    run.scanned += 2
    run.candidateCount++
    channel.candidateCount = 1
    channel.status = 'completed'
  }
})

test('slow model banner stays visible until dismissed and triggers stop-and-settings', async () => {
  const rows = [
    { key: 'a', name: '甲', platform: 'boss', outcome: 'assessment_timeout', reason: '评估超时' },
  ]
  const run = {
    id: 'run-slow',
    jobId: 'job-1',
    status: 'running',
    phase: 'evaluating',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    limit: 5,
    candidateCount: 0,
    minimumScore: 74,
    detail: '',
    channels: [{ platform: 'boss', status: 'running', detail: '', limit: 5, candidateCount: 0, screeningStarted: true }],
  }
  let openedSettings = false
  const props = {
    jobName: '高级前端',
    run,
    phaseText: '正在评估',
    rpc: async () => rows,
    minimized: false,
    slowModelHint: true,
    slowModelName: 'deepseek-v4.1-flash',
    onMinimize: () => {},
    onRestore: () => {},
    onClose: () => {},
    onOpenScreening: () => {},
    onStopAndOpenSettings: () => { openedSettings = true },
  }
  const stage = mountStage(props)
  const cleanups = []
  const flushEffects = () => {
    for (const item of stage.effects()) {
      const cleanup = item.effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }
  }
  try {
    stage.render()
    flushEffects()
    await new Promise(resolve => setImmediate(resolve))
    stage.render()
    flushEffects()
    const tree = stage.render()
    const banner = find(tree, row => row.props.className === 'air-stage-slow-banner')
    assert.ok(banner)
    assert.match(text(banner).replaceAll(' ', ''), /当前模型（deepseek-v4\.1-flash）暂不支持快速模式，评估耗时可能较长。如需提升评估速度，可前往「寻聘设置」切换快速模型。/)
    const actionBtn = find(banner, row => row.props.className === 'air-stage-slow-action')
    assert.equal(text(actionBtn), '停止并去设置')
    actionBtn.props.onClick()
    assert.equal(openedSettings, true)

    // Still visible when the run completes unless manually dismissed
    props.run = { ...run, status: 'completed' }
    const afterComplete = stage.render()
    const persistent = find(afterComplete, row => row.props.className === 'air-stage-slow-banner')
    assert.ok(persistent)
    assert.equal(text(find(persistent, row => row.props.className === 'air-stage-slow-action')), '去设置')

    // Minimizing and restoring keeps identical hook count (prevents React white-screen)
    const expandedEffects = stage.effects().length
    props.minimized = true
    stage.render()
    assert.equal(stage.effects().length, expandedEffects)
    props.minimized = false
    stage.render()
    assert.equal(stage.effects().length, expandedEffects)

    // Dismissing hides the banner
    find(persistent, row => row.props.className === 'air-stage-slow-close').props.onClick()
    assert.equal(find(stage.render(), row => row.props.className === 'air-stage-slow-banner'), undefined)
  } finally {
    cleanups.forEach(fn => fn())
  }
})

test('SourcingStageOverlay displays the latest pending candidate instead of an older stale pending row', async () => {
  const rows = [
    { key: 'old-zhao', name: '赵先生', platform: 'liepin', outcome: 'pending' },
    { key: 'settled-chen', name: '陈女士', platform: 'liepin', outcome: 'core_cutoff', score: 40 },
    { key: 'active-wu', name: '吴先生', platform: 'liepin', outcome: 'pending' },
  ]
  const run = {
    id: 'run-latest-pending',
    jobId: 'job-1',
    status: 'running',
    phase: 'evaluating',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    limit: 5,
    candidateCount: 0,
    minimumScore: 74,
    detail: '',
    events: [
      { message: '候选人[赵先生]列表初筛通过，准备打开简历详情' },
      { message: '候选人[吴先生]已读取简历详情 4000 字，正在分析匹配度' },
    ],
    channels: [{ platform: 'liepin', status: 'running', detail: '', limit: 5, candidateCount: 0, screeningStarted: true }],
  }
  const cleanups = []
  const stage = mountStage({
    jobName: 'Python开发',
    run,
    phaseText: 'AI 正在评估匹配度',
    rpc: async () => rows,
    minimized: false,
    onMinimize: () => {},
    onRestore: () => {},
    onClose: () => {},
    onOpenScreening: () => {},
  })
  try {
    stage.render()
    for (const eff of stage.effects()) {
      const c = eff.effect()
      if (typeof c === 'function') cleanups.push(c)
    }
    await new Promise(resolve => setImmediate(resolve))
    const tree = stage.render()
    const center = find(tree, row => row.props.className === 'air-stage-center')
    const content = text(center)
    assert.match(content, /吴先生/)
    assert.match(content, /已读取简历详情 4000 字/)
    assert.doesNotMatch(content, /赵先生/)
  } finally {
    cleanups.forEach(fn => fn())
  }
})

test('preparation uses the full run event stream and follows updates only while at the bottom', () => {
  const events = Array.from({ length: 9 }, (_, i) => ({
    at: new Date(1700000000000 + i * 1000).toISOString(), source: i % 2 ? 'model' : 'host', message: '进度消息' + i,
  }))
  const run = { id: 'progress', status: 'running', phase: 'searching', events, limit: 10,
    channels: [{ platform: 'boss', status: 'running' }], requirements: { criteria: [
      { id: 'core', label: '商务谈判', tier: 'core' }, { id: 'legacy', label: '客户开发', must: true },
    ] } }
  const stage = mountStage({ run, jobName: '销售经理', minimized: false })
  const tree = stage.render()
  const feed = find(tree, el => el.props.role === 'log')
  assert.deepEqual(elements(feed).filter(el => typeof el === 'string'), events.map(event => event.message))
  assert.doesNotMatch(text(tree), /开始候选人初筛|查看全部进度|收起进度/)
  const dialog = find(tree, el => el.type === 'dialog')
  assert.match(text(dialog), /硬性要求.*客户开发.*核心要求.*商务谈判/)
  const node = feed.ref.current = { dataset: {}, scrollHeight: 600, clientHeight: 176, scrollTop: 0 }
  const follow = () => stage.effects().find(e => e.deps?.includes(events.at(-1).at)).effect()
  follow()
  assert.equal(node.scrollTop, 600)
  node.scrollTop = 40
  feed.props.onScroll({ currentTarget: node })
  events.push({ at: 'later', message: '重试中' })
  stage.render()
  follow()
  assert.equal(node.scrollTop, 40)
  node.scrollTop = 424
  feed.props.onScroll({ currentTarget: node })
  node.scrollHeight += 30
  follow()
  assert.equal(node.scrollTop, 630)
})
