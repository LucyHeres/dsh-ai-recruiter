import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { buildSourcingDashboard } from '../lib/lib/sourcing-dashboard.js'
import { Workbench } from '../lib/lib/workbench.js'

const require = createRequire(import.meta.url)

function renderModule(entry, react) {
  const source = buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'text' },
    external: ['react', 'react/*'],
  }).outputFiles[0].text
  const mod = { exports: {} }
  runInNewContext(source, {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? react : require(name)),
    AbortController,
    AbortSignal,
  })
  return mod.exports
}

const NOW = new Date('2026-12-15T06:00:00.000Z') // 2026-12-15 14:00 Beijing

function makeCandidate(overrides = {}) {
  return {
    key: 'c1',
    name: '候选人',
    platform: 'boss',
    profileUrl: '',
    sourceUrl: '',
    collectedAt: '2026-12-14T04:00:00.000Z',
    scope: 'online',
    fields: [],
    resumeText: '',
    assessments: [],
    score: 85,
    coverage: 90,
    verdict: 'recommended',
    analysis: '',
    ...overrides,
  }
}

test('empty local state produces clean zeros, null ratios, and 28 heatmap cells', () => {
  const result = buildSourcingDashboard({ tasks: [], range: '7d', now: NOW })
  assert.equal(result.roi.rounds, 0)
  assert.equal(result.roi.savedHours, 0)
  assert.equal(result.roi.avgScore, null)
  assert.equal(result.roi.successRate, null)
  assert.equal(result.kpis.viewed, 0)
  assert.equal(result.kpis.qualifiedRate, null)
  assert.equal(result.roundBubbles.length, 0)
  assert.equal(result.heatmap.cells.length, 28)
  assert.equal(result.positions.length, 0)
})

test('aggregates multi-job sourcing, screening outcomes, radar, and single-job filter accurately', () => {
  const javaJob = {
    id: 'round-java-1',
    kind: 'talent_sourcing',
    jobId: 'job-java',
    jobName: '上海 Java 后端工程师',
    platform: 'boss',
    platforms: ['boss'],
    status: 'completed',
    createdAt: '2026-12-14T03:00:00.000Z',
    updatedAt: '2026-12-14T03:30:00.000Z',
    limit: 20,
    minimumScore: 80,
    scanned: 50,
    evaluatedCount: 20,
    listRejectedCount: 30,
    results: [],
    position: { id: 'job-java', name: '上海 Java 后端工程师', department: '基础架构部', city: '上海', description: '', fetchedAt: '2026-12-14T00:00:00.000Z' },
    candidates: [
      makeCandidate({ key: 'c1', score: 92, resumeReceived: true }),
      makeCandidate({ key: 'c2', score: 84 }),
      makeCandidate({ key: 'c3', score: 74, verdict: 'review' }),
    ],
    greetings: [
      { key: 'g1', candidateKey: 'c1', platform: 'boss', name: 'A', stage: 'succeeded', clickedAt: '2026-12-14T03:10:00.000Z', attemptedAt: '2026-12-14T03:10:00.000Z', updatedAt: '2026-12-14T03:10:00.000Z' },
      { key: 'g2', candidateKey: 'c2', platform: 'boss', name: 'B', stage: 'succeeded', clickedAt: '2026-12-14T03:12:00.000Z', attemptedAt: '2026-12-14T03:12:00.000Z', updatedAt: '2026-12-14T03:12:00.000Z' },
    ],
  }

  const feJob = {
    id: 'round-fe-1',
    kind: 'talent_sourcing',
    jobId: 'job-fe',
    jobName: '高级前端架构师',
    platform: 'liepin',
    platforms: ['liepin'],
    status: 'stopped',
    createdAt: '2026-12-13T05:00:00.000Z',
    updatedAt: '2026-12-13T05:20:00.000Z',
    limit: 20,
    minimumScore: 80,
    scanned: 30,
    evaluatedCount: 10,
    listRejectedCount: 20,
    results: [],
    position: { id: 'job-fe', name: '高级前端架构师', department: '核心交易部', city: '杭州', description: '', fetchedAt: '2026-12-13T00:00:00.000Z' },
    candidates: [
      makeCandidate({ key: 'f1', platform: 'liepin', score: 88, resumeReceived: true }),
    ],
    greetings: [
      { key: 'gf1', candidateKey: 'f1', platform: 'liepin', name: 'C', stage: 'succeeded', clickedAt: '2026-12-13T05:10:00.000Z', attemptedAt: '2026-12-13T05:10:00.000Z', updatedAt: '2026-12-13T05:10:00.000Z' },
    ],
  }

  const prevWeekJob = {
    ...javaJob,
    id: 'round-java-old',
    createdAt: '2026-12-05T03:00:00.000Z',
    updatedAt: '2026-12-05T03:20:00.000Z',
    scanned: 40,
  }

  const importTask = {
    id: 'imp-1',
    kind: 'resume_import',
    jobId: 'job-java',
    platform: 'boss',
    status: 'completed',
    createdAt: '2026-12-14T04:00:00.000Z',
    updatedAt: '2026-12-14T04:05:00.000Z',
    limit: 5,
    results: [{ key: 'r1', name: 'A', stage: 'succeeded', detail: 'ok', updatedAt: '2026-12-14T04:05:00.000Z' }],
  }

  const screenings = new Map([
    ['round-java-1', [
      { key: 's1', name: '', platform: 'boss', outcome: 'list_mismatch' },
      { key: 's2', name: '', platform: 'boss', outcome: 'list_mismatch' },
      { key: 's3', name: '', platform: 'boss', outcome: 'low_score', score: 72 },
      { key: 's4', name: '', platform: 'boss', outcome: 'hard_conflict', score: 55 },
      { key: 's5', name: '', platform: 'boss', outcome: 'insufficient', score: 66 },
      { key: 's6', name: '', platform: 'boss', outcome: 'assessment_timeout' },
    ]],
  ])

  const all = buildSourcingDashboard({
    tasks: [javaJob, feJob, prevWeekJob, importTask],
    screenings,
    range: '7d',
    now: NOW,
  })

  assert.equal(all.roi.rounds, 2)
  assert.equal(all.roi.imported, 1)
  assert.equal(all.roi.autoGreeted, 3)
  assert.equal(all.roi.avgScore, 88)
  assert.equal(all.roi.successRate, 50)
  assert.ok(all.roi.savedHours > 0)

  assert.equal(all.kpis.viewed, 80)
  assert.equal(all.kpis.viewedDeltaPct, 100) // 80 vs 40 prev week
  assert.equal(all.kpis.evaluated, 30)
  assert.equal(all.kpis.listRejected, 50)
  assert.equal(all.kpis.qualified, 3)
  assert.equal(all.kpis.qualifiedRate, 10)
  assert.equal(all.kpis.greeted, 3)
  assert.equal(all.kpis.resumes, 2)
  assert.equal(all.kpis.imported, 1)

  assert.equal(all.roundBubbles.length, 2)
  assert.equal(all.radarSeries.length, 2)
  assert.deepEqual(all.radarSeries.map(s => s.id), ['boss', 'liepin'])
  assert.equal(all.positions.length, 2)

  // Verify nested reject counts include screening outcomes
  const lowScoreSlice = all.rejectOuter.find(x => x.key === 'low_score')
  const timeoutSlice = all.rejectOuter.find(x => x.key === 'unreadable')
  assert.equal(lowScoreSlice?.count, 1)
  assert.equal(timeoutSlice?.count, 1)

  // Single job filter keeps positions list for cross-filtering but scopes KPIs
  const javaOnly = buildSourcingDashboard({
    tasks: [javaJob, feJob, prevWeekJob, importTask],
    screenings,
    range: '7d',
    jobId: 'job-java',
    now: NOW,
  })
  assert.equal(javaOnly.jobId, 'job-java')
  assert.equal(javaOnly.kpis.viewed, 50)
  assert.equal(javaOnly.kpis.qualified, 2)
  assert.equal(javaOnly.positions.length, 2)
})

test('excludes cleared talent tasks from live dashboard metrics', () => {
  const clearedJob = {
    id: 'round-cleared',
    kind: 'talent_sourcing',
    jobId: 'job-java',
    platform: 'boss',
    platforms: ['boss'],
    status: 'completed',
    talentCleared: true,
    createdAt: '2026-12-14T03:00:00.000Z',
    updatedAt: '2026-12-14T03:30:00.000Z',
    limit: 10,
    scanned: 99,
    results: [],
    candidates: [makeCandidate()],
  }
  const result = buildSourcingDashboard({ tasks: [clearedJob], range: 'all', now: NOW })
  assert.equal(result.roi.rounds, 0)
  assert.equal(result.kpis.viewed, 0)
})

test('Workbench.sourcingDashboard RPC and SourcingDashboard React view render all 6 chart panels', async () => {
  const service = Object.create(Workbench.prototype)
  service.initialize = async () => {}
  service.loadJobOptions = async () => []
  service.listJobs = async () => [{
    id: 'round-ui-1',
    kind: 'talent_sourcing',
    jobId: 'job-ui',
    jobName: '上海 Java 后端工程师',
    platform: 'boss',
    platforms: ['boss'],
    status: 'completed',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    limit: 20,
    minimumScore: 80,
    scanned: 40,
    evaluatedCount: 16,
    listRejectedCount: 24,
    results: [],
    candidates: [makeCandidate({ key: 'u1', score: 88, resumeReceived: true })],
    greetings: [{ key: 'gu1', candidateKey: 'u1', platform: 'boss', name: 'A', stage: 'succeeded', clickedAt: new Date().toISOString(), attemptedAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
  }]
  service.store = { find: async () => null }

  const dashboard = await service.sourcingDashboard({ range: '30d' })
  assert.equal(dashboard.roi.rounds, 1)
  assert.equal(dashboard.kpis.viewed, 40)

  const stateValues = ['30d', 'all', dashboard, false, '', 0, 'bubble', 'day', [], 4.0, null, null]
  let idx = 0
  const react = { ...require('react'), useEffect() {}, useState: () => [stateValues[idx++], () => {}] }
  const { SourcingDashboard } = renderModule('src/client/features/sourcing-dashboard.tsx', react)
  const tree = SourcingDashboard({ rpc: async () => dashboard, onStartSourcing() {}, onOpenPosition() {} })
  const walk = node => Array.isArray(node) ? node.flatMap(walk) : node && typeof node === 'object' ? [node, ...walk(node.props?.children)] : [node]
  const text = walk(tree).filter(item => typeof item === 'string').join(' ')
  assert.ok(text.includes('AI 寻聘数据看板'))
  assert.ok(text.includes('本期 AI 寻聘官累计人效回报'))
  assert.ok(text.includes('单轮寻聘效能气泡图'))
  assert.ok(text.includes('寻聘全链路转化漏斗'))
  assert.ok(text.includes('AI 星级分布与门槛试算'))
  assert.ok(text.includes('AI 筛除归因（双层环图）'))
  assert.ok(text.includes('三平台综合效能雷达'))
  assert.ok(text.includes('AI 功能渗透与健康度'))
  assert.ok(text.includes('Token 消耗趋势'))
})
