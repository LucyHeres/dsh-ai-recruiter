import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, hash } from '../lib/lib/store.js'
import { Workbench } from '../lib/lib/workbench.js'
import { clearData, dataStorage } from '../lib/lib/data-management.js'
import { screeningWriter } from '../lib/lib/screening-review.js'
import { sourcingResults } from '../lib/lib/sourcing-review.js'

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'screening-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new Store(dir, 'demo')
  await store.init()
  const id = randomUUID(), jobId = 'sales', key = hash('first')
  const job = { id, jobId, kind: 'talent_sourcing', status: 'stopped', platform: 'boss', createdAt: new Date().toISOString(),
    platforms: ['boss', 'job51', 'liepin'], channels: [], limit: 2, minimumScore: 80, candidates: [], results: [], scanned: 1,
    viewedCandidates: [{ key, platform: 'boss' }] }
  await store.put('sourcing-' + id, job)
  const service = Object.assign(Object.create(Workbench.prototype), { store })
  return { job, store, service, query: { jobId, id }, key }
}

test('screening evidence stays local, scoped to one round and out of the talent list', async t => {
  const { job, store, service, query, key } = await fixture(t)
  const write = screeningWriter(store, job)
  const before = await dataStorage(store)
  const person = { key, platform: 'boss', name: '同名', outcome: 'pending' }
  await write(person)
  await write({ ...person, outcome: 'low_score', score: 73, coverage: 100, assessments: [
    { criterionId: 'a', state: 'partial', quote: '原文'.repeat(230), reason: '仅有部分证据' },
    { criterionId: 'b', state: 'unknown', quote: '未经核验', evidenceQuotes: ['未经核验'], reason: '未提及' },
  ] })
  await screeningWriter(store, job)({ ...person, key: hash('second'), platform: 'job51', outcome: 'list_mismatch' })
  const accepted = { ...person, key: hash('third'), platform: 'liepin' }
  await screeningWriter(store, job)(accepted)
  job.candidates.push({ ...accepted, score: 90, coverage: 100, fields: [], resumeText: '完整的简历正文', assessments: [] })
  await store.put('sourcing-' + job.id, job)
  const rows = await service.sourcingScreening(query)
  assert.deepEqual(rows.map(row => row.outcome), ['low_score', 'list_mismatch', 'qualified'])
  assert.doesNotMatch(JSON.stringify(rows), /完整的简历正文|原文/)
  assert.equal(rows[0].reason, '仅有部分证据')
  const detail = await service.sourcingScreening({ ...query, key })
  assert.equal(detail.assessments[0].quote.length, 401)
  assert.doesNotMatch(JSON.stringify(detail), /未经核验/)
  assert.doesNotMatch(JSON.stringify(await service.sourcingScreening({ ...query, key: accepted.key })), /完整的简历正文/)
  await assert.rejects(service.sourcingScreening({ ...query, jobId: 'other' }))
  await assert.rejects(service.sourcingScreening({ ...query, id: randomUUID() }))
  await assert.rejects(service.sourcingScreening({ ...query, key: hash('unknown') }))
  const results = sourcingResults([job], job.jobId, 'all', new Map())
  assert.deepEqual(results.candidates.map(row => row.key), [accepted.key])
  assert.ok((await dataStorage(store)).talents.bytes > before.talents.bytes)
  await clearData(store, 'tasks', async () => {})
  assert.equal((await service.sourcingScreening(query)).length, 3)
  await clearData(store, 'talents', async () => {})
  assert.equal(await store.find('screening-' + job.id), null)
  await assert.rejects(service.sourcingScreening(query))
})

test('older rounds only show logged scores bound to the same task, platform and candidate', async t => {
  const { job, key, service, query } = await fixture(t)
  const event = { event: 'sourcing.candidate_discarded', reason: 'final_score_below_minimum', candidateKey: key, platform: 'boss',
    taskId: job.id, score: 73, coverage: 100, name: '不应输出' }
  service.logger = { read: async () => ({ lines: [event, { ...event, taskId: 'other', score: 10 },
    { ...event, platform: 'liepin' }, { ...event, candidateKey: hash('other') }].map(item => JSON.stringify(item)) }) }
  const rows = await service.sourcingScreening(query)
  assert.deepEqual(rows, [{ key, platform: 'boss', name: '', historical: true, outcome: 'low_score', score: 73, coverage: 100 }])
  service.logger = undefined
  assert.deepEqual(await service.sourcingScreening(query), [])
})

test('BOSS feed survives both rejected and accepted review projections, old rows remain unlabeled', async t => {
  const { job, store, service, query, key } = await fixture(t)
  const write = screeningWriter(store, job)
  await write({ key, name: '甲', platform: 'boss', sourceTab: '最新', outcome: 'low_score', score: 79 })
  await write({ key: hash('old'), name: '乙', platform: 'boss', outcome: 'unreadable' })
  job.candidates.push({ key: hash('new'), name: '丙', platform: 'boss', sourceTab: '精选', score: 90, coverage: 100 })
  await store.put('sourcing-' + job.id, job)
  assert.deepEqual((await service.sourcingScreening(query)).map(x => x.sourceTab), ['最新', undefined, '精选'])
  assert.equal((await service.sourcingScreening({ ...query, key })).sourceTab, '最新')
})

test('screeningWriter clears abandoned pending rows on reload/duplicate and never keeps stale pending alongside a new candidate', async t => {
  const { job, store, service, query } = await fixture(t)
  const write = screeningWriter(store, job)
  const k1 = hash('zhao'), k2 = hash('wang'), k3 = hash('wu')
  await write({ key: k1, name: '赵先生', platform: 'liepin', outcome: 'pending' })
  await write.clearPending('liepin', k1)
  assert.deepEqual(await service.sourcingScreening(query), [])

  // Even if an earlier pending row was left behind without clearPending, a new pending candidate prunes it
  await write({ key: k1, name: '赵先生', platform: 'liepin', outcome: 'pending' })
  await write({ key: k2, name: '王先生', platform: 'liepin', outcome: 'pending' })
  const rows = await service.sourcingScreening(query)
  assert.deepEqual(rows.map(r => [r.name, r.outcome]), [['王先生', 'pending']])

  // Accepted candidates whose screening row was originally pending are still projected as qualified
  job.candidates.push({ key: k2, name: '王先生', platform: 'liepin', score: 86, coverage: 100 })
  await store.put('sourcing-' + job.id, job)
  await write({ key: k3, name: '吴先生', platform: 'liepin', outcome: 'pending' })
  const after = await service.sourcingScreening(query)
  assert.deepEqual(after.map(r => [r.name, r.outcome]), [['王先生', 'qualified'], ['吴先生', 'pending']])
})
