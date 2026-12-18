import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/lib/store.js'
import {
  clearResumeImportLedger,
  isChannelCandidateImported,
  isLocalFileImported,
  listChannelImportedCandidates,
  recordChannelCandidateImported,
  recordLocalFileImported,
} from '../lib/lib/resume-dedup-ledger.js'
import { matchOpenJobForAppliedPosition, normalizeJobTitle } from '../lib/lib/resume-job-matcher.js'
import { resumeStartSpec, localFilesStartSpec } from '../lib/lib/resume-import.js'

test('Plan A local dedup ledger persists channel and local file receipts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'air-ledger-'))
  try {
    const store = new Store(dir, 'test-company')
    assert.equal(await isChannelCandidateImported(store, 'job51', 'cand-1'), undefined)
    await recordChannelCandidateImported(store, { platform: 'job51', candidateKey: 'cand-1', name: '董首帅', jobId: 'job-1', resumeId: 'res-1' })
    await recordChannelCandidateImported(store, { platform: 'boss', candidateKey: 'cand-2', name: '张三', jobId: 'job-2' })

    const hit = await isChannelCandidateImported(store, 'job51', 'cand-1')
    assert.equal(hit?.name, '董首帅')
    assert.equal(hit?.resumeId, 'res-1')
    assert.equal(await isChannelCandidateImported(store, 'boss', 'cand-1'), undefined)
    assert.equal((await listChannelImportedCandidates(store, 'job51')).length, 1)

    assert.equal(await isLocalFileImported(store, 'job-1', 'abc123'), undefined)
    await recordLocalFileImported(store, { jobId: 'job-1', sha256: 'abc123', fileName: 'resume.pdf', resumeId: 'r-99' })
    assert.equal((await isLocalFileImported(store, 'job-1', 'abc123'))?.fileName, 'resume.pdf')
    assert.equal(await isLocalFileImported(store, 'job-2', 'abc123'), undefined)

    await clearResumeImportLedger(store)
    assert.equal(await isChannelCandidateImported(store, 'job51', 'cand-1'), undefined)
    assert.equal(await isLocalFileImported(store, 'job-1', 'abc123'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('auto-match job resolver matches by channel ad, normalized title, unique contains, and skips unmatched/ambiguous', () => {
  const openJobs = [
    { id: 'j1', label: 'SaaS 实施顾问 · 交付中心 · 北京' },
    { id: 'j2', label: '高级前端工程师 · 研发中心 · 北京' },
    { id: 'j3', label: 'Java 后端工程师 · 研发中心 · 上海' },
    { id: 'j4', label: 'Java 后端工程师 · 商业化 · 北京' },
  ]
  const adMap = new Map([[normalizeJobTitle('客户交付实施专家'), 'j1']])

  const byAd = matchOpenJobForAppliedPosition('客户交付实施专家', openJobs, adMap)
  assert.equal(byAd?.jobId, 'j1')
  assert.equal(byAd?.reason, 'channel_ad')

  const byExact = matchOpenJobForAppliedPosition('SaaS实施顾问', openJobs, adMap)
  assert.equal(byExact?.jobId, 'j1')
  assert.equal(byExact?.reason, 'exact_name')

  const byContains = matchOpenJobForAppliedPosition('资深高级前端工程师（北京）', openJobs, adMap)
  assert.equal(byContains?.jobId, 'j2')
  assert.equal(byContains?.reason, 'contains_name')

  // Ambiguous open jobs with the same base name must return null rather than guessing
  assert.equal(matchOpenJobForAppliedPosition('Java后端工程师', openJobs, adMap), null)
  // Unmatched closed/unknown job must return null (skip candidate)
  assert.equal(matchOpenJobForAppliedPosition('行政前台', openJobs, adMap), null)
  assert.equal(matchOpenJobForAppliedPosition('', openJobs, adMap), null)
})

test('resumeStartSpec preserves backward compatibility and supports multi-channel auto-match', () => {
  const legacy = resumeStartSpec.parse({
    id: '11111111-1111-4111-8111-111111111111',
    platform: 'job51',
    jobId: 'job-1',
    destination: '1:10',
    channel: '0',
    delivery: '1',
    limit: 10,
    confirmed: true,
  })
  assert.equal(legacy.jobMatchMode, 'manual')
  assert.equal(legacy.platform, 'job51')

  const autoMulti = resumeStartSpec.parse({
    id: '22222222-2222-4222-8222-222222222222',
    platforms: ['boss', 'liepin', 'job51'],
    jobMatchMode: 'auto',
    destination: '1:10',
    channel: '0',
    delivery: '1',
    limit: 20,
    confirmed: true,
  })
  assert.deepEqual(autoMulti.platforms, ['boss', 'liepin', 'job51'])
  assert.equal(autoMulti.jobId, undefined)

  assert.throws(() => resumeStartSpec.parse({
    id: '33333333-3333-4333-8333-333333333333',
    platform: 'boss',
    jobMatchMode: 'manual',
    destination: '1:10',
    channel: '0',
    delivery: '1',
    limit: 10,
    confirmed: true,
  }))

  const local = localFilesStartSpec.parse({
    id: '44444444-4444-4444-8444-444444444444',
    jobId: 'job-1',
    fileNames: ['a.pdf', 'b.docx'],
    resumeSource: 'local_files',
    confirmed: true,
  })
  assert.equal(local.fileNames.length, 2)
})
