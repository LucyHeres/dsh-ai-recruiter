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
