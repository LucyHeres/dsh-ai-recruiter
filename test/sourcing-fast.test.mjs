import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateSources, numberEvidence } from '../lib/lib/sourcing/evaluator.js'
import { runSourcingWorkflow } from '../lib/lib/sourcing/fast-runner.js'
import { SourcingPacer } from '../lib/lib/sourcing/safety-pacing.js'
import { SourcingHandoff } from '../lib/lib/sourcing/browser.js'
import { recruitmentMatchingSkill } from '../lib/lib/browser-skill.js'
import { hash } from '../lib/lib/store.js'
import { runBrowserAgent } from '../lib/lib/browser-agent.js'

const requirements = { keyword: 'Java', listCriteria: [{ field: 'education', requirement: '本科', quote: '本科' }], criteria: [{ id: 'java', label: 'Java', quote: 'Java开发', weight: 100, must: true }] }
const judgement = (source, state = 'match') => ({ sourceId: source.sourceId, fields: [], assessments: [{ criterionId: 'java', state, evidenceId: state === 'unknown' ? null : 0, reason: '原文证据' }] })
const done = { status: 'completed', message: 'done', turns: 1, modelMs: 10, toolMs: 1 }
const signal = () => new AbortController().signal

test('numbered evidence preserves the entire source, exact text and unicode boundaries', () => {
  const text = ('Java开发负责订单与数据维护。' + '证据'.repeat(80) + '🙂\n').repeat(12)
  const evidence = numberEvidence(text)
  assert.equal(evidence.map(e => e.text).join(''), text)
  assert.ok(evidence.every((e, i) => e.id === i && e.text.length <= 240 && !/[\uD800-\uDBFF]$/.test(e.text)))
})

test('assessment conversation is isolated and rejects cross-person evidence, duplicated IDs; ungrounded optional fields are omitted', async () => {
  const sources = [{ sourceId: 'one', name: '陈先生', text: 'Java开发' }, { sourceId: 'two', name: '李先生', text: 'Python开发' }]
  const agent = async options => {
    assert.deepEqual(options.tools.map(t => t.name), ['sourcing_submit_assessments'])
    assert.equal(options.initialToolResults, undefined)
    assert.deepEqual(options.goal.candidates.map(c => c.evidence.map(e => e.text).join('')), sources.map(s => s.text))
    const submit = args => options.tools[0].execute({ candidates: args.candidates.map(({ listAssessments, ...row }) => row) })
    const unknown = judgement(sources[1], 'unknown')
    unknown.assessments[0].evidenceId = 99 // harmless surplus metadata is discarded
    const valid = { candidates: [judgement(sources[0]), unknown] }
    await assert.rejects(submit({ candidates: [judgement(sources[0]), judgement(sources[0])] }), /SOURCE_MISMATCH/)
    await assert.rejects(submit({ candidates: [judgement(sources[0]), { ...judgement(sources[1]), assessments: [{ ...judgement(sources[1]).assessments[0], evidenceId: 99 }] }] }), /EVIDENCE_MISSING/)
    assert.equal(options.isComplete(), false)
    await submit({ candidates: [{ ...valid.candidates[0], fields: [{ label: '期望薪资', value: '30-50K' }] }, valid.candidates[1]] })
    assert.equal(options.isComplete(), true)
    return done
  }
  const result = await evaluateSources(agent, requirements, sources, signal())
  assert.equal(result.length, 2)
  assert.deepEqual(result[0].fields, [], 'invented salary never persists or triggers another assessment')
  assert.equal(result[0].assessments[0].quote, sources[0].text)
  assert.equal(result[1].assessments[0].quote, '')
})

test('incomplete assessment never becomes an accepted result and cancellation is respected', async () => {
  const sources = [{ sourceId: 'one', name: '陈先生', text: 'Java开发' }]
  await assert.rejects(evaluateSources(async () => ({ ...done, status: 'budget' }), requirements, sources, signal()), /ASSESSMENT_INCOMPLETE/)
  const controller = new AbortController()
  const agent = async options => { await options.tools[0].execute({ candidates: [judgement(sources[0])] }); controller.abort(new Error('cancelled')); return done }
  await assert.rejects(evaluateSources(agent, requirements, sources, controller.signal), /cancelled/)
})

test('recovery reuses only exactly equal task-local assessment inputs, even when source refs/IDs change', async () => {
  let calls = 0
  const agent = async opts => {
    calls++
    await opts.tools[0].execute({ candidates: opts.goal.candidates.map(source => {
      const row = judgement(source)
      if (opts.goal.mode === 'preview') { delete row.fields; delete row.assessments; row.listAssessments = [{ field: 'education', state: 'match', evidenceId: 0, reason: '原文证据' }] }
      return row
    }) }, opts.signal)
    return done
  }
  const source = { sourceId: 'old-ref', name: '陈先生', text: 'Java开发' }
  const first = await evaluateSources(agent, requirements, [source], signal(), undefined, 'preview')
  first[0].listAssessments[0].reason = 'caller mutation'
  const recovered = await evaluateSources(agent, requirements, [{ ...source, sourceId: 'new-ref' }], signal(), undefined, 'preview')
  assert.equal(calls, 1)
  assert.equal(recovered[0].sourceId, 'new-ref')
  assert.notEqual(recovered[0].listAssessments[0].reason, 'caller mutation')
  await evaluateSources(agent, requirements, [{ ...source, text: 'Java开发与架构设计' }], signal(), undefined, 'preview')
  await evaluateSources(agent, requirements, [source], signal(), undefined, 'detail')
  assert.equal(calls, 3, 'changed text and detail mode require their own assessments')
  const aborted = new AbortController(); aborted.abort()
  await assert.rejects(evaluateSources(agent, requirements, [source], aborted.signal, undefined, 'preview'))
})

function fixture(overrides = {}) {
  let revision = 0, pending = overrides.pending, current, recorded = 0, needsGreeting = false, fallbackCalls = 0, assessmentCalls = 0, searchReady = overrides.searchReady ?? true
  const events = [], assessedBatches = [], selections = []
  let cardReads = 0
  const cards = [1, 2, 3].map(i => ({ sourceId: String(i), name: `陈${i}先生`, text: 'Java开发', ref: `name${i}`, evidenceRefs: [`card${i}`] }))
  const job = { requirements, candidates: [], searchFilters: {}, jobName: 'Java', limit: 2 }
  const page = () => ({ tabId: 1, snapshotId: `s${revision}`, items: overrides.pageItems?.() ?? [] })
  const broker = { currentPage: page, tools: [{ name: 'browser_snapshot', execute: async () => { revision++; return page() } }] }
  const driver = {
    recognizes: async () => true,
    prepareSearch: async () => ({ tabId: 1, snapshotId: 's0', ref: 'position', mode: 'position', filters: [] }),
    cards: async () => { revision++; cardReads++; return cards.map(c => ({ ...c, text: overrides.cardText?.(cardReads) ?? c.text, ref: `${c.ref}-s${revision}` })) },
    open: async card => { events.push('open:' + card.sourceId); current = card; return locator() },
    resume: async () => { revision++; return locator() },
    returnToList: async () => { events.push('return') },
    greeting: async (name, candidateKey) => ({ candidateKey, name }),
    advance: async () => { throw new SourcingHandoff('end_unverified') },
    ...overrides.driver,
  }
  const locator = () => ({ tabId: 1, snapshotId: `s${revision}`, identityRef: 'resume', resumeRefs: ['resume'] })
  const hooks = {
    sourcing_confirm_search: async () => { searchReady = true; return { searchReady } },
    sourcing_select_candidate: async args => {
      assert.equal(args.snapshotId, page().snapshotId)
      assert.match(args.ref, new RegExp(`-s${revision}$`), 'old model refs are never reused')
      selections.push(structuredClone(args))
      if (overrides.rejected?.includes(args.name)) return { qualified: false }
      pending = args.name
      events.push('select:' + args.name)
      return { qualified: true }
    },
    sourcing_read_resume: async () => ({ capturedCharacters: 6 }),
    sourcing_skip_candidate: async () => { events.push('skip:' + pending); pending = undefined },
    sourcing_record_candidate: async args => {
      assert.equal(args.snapshotId, page().snapshotId)
      assert.equal(args.fields.length, 0)
      if (overrides.changedAtCommit?.(pending)) throw Error('CANDIDATE_EVIDENCE_CHANGED: 图片变化')
      events.push('record:' + pending); recorded++; pending = undefined; needsGreeting = !!overrides.autoGreet
      return { needsGreeting, candidateKey: current.sourceId }
    },
    sourcing_greet_candidate: async args => { events.push('greet:' + args.candidateKey); needsGreeting = false },
    ...overrides.hooks,
  }
  const tools = Object.entries(hooks).map(([name, execute]) => ({ name, execute }))
  const ops = { tools, recoveryTools: () => tools, preview: overrides.preview ?? (async card => ({ text: card.text, duplicate: false })), remaining: () => (overrides.limit ?? 2) - recorded, complete: () => recorded >= (overrides.limit ?? 2) && !needsGreeting,
    progress: async message => { events.push('progress:' + message) },
    state: () => ({ searchReady, pending, needsGreeting, selectedCandidate: pending ? overrides.selectedCandidate?.(pending) : undefined }),
    captured: () => pending ? { name: pending, text: 'Java开发', scope: 'online' } : undefined }
  const agent = async options => {
    if (options.tools.length === 1 && options.tools[0].name === 'sourcing_define_requirements') {
      overrides.onDefine?.(options)
      await options.tools[0].execute(requirements, options.signal)
      return done
    }
    if (options.tools[0]?.name !== 'sourcing_submit_assessments') {
      if (overrides.directFallback) {
        fallbackCalls++; events.push('fallback')
        return overrides.fallback?.(options, ops) ?? { ...done, status: 'stopped' }
      }
      const collect = options.tools.find(tool => tool.name === 'sourcing_collect')
      try {
        await collect.execute({}, options.signal)
        return done
      } catch (error) {
        if (/OUTCOME_UNKNOWN|RESULT_UNKNOWN|TASK_STORAGE_UNAVAILABLE/.test(String(error))) throw error
        const recovery = await collect.recover(error, {}, options.signal)
        fallbackCalls++; events.push('fallback')
        return overrides.fallback?.({ ...options, goal: { ...options.goal, ...recovery } }, ops) ?? { ...done, status: 'stopped' }
      }
    }
    if (options.goal.mode === 'detail' && overrides.detailResponse) {
      const response = overrides.detailResponse(options)
      if (response) return response
    }
    assessmentCalls++
    assessedBatches.push(options.goal.candidates.map(s => s.sourceId))
    await options.tools[0].execute({ candidates: options.goal.candidates.map(s => { const row = judgement(s); if (options.goal.mode === 'preview') { delete row.fields; delete row.assessments; row.listAssessments = [{ field: 'education', state: 'match', evidenceId: 0, reason: '原文证据' }] }; return row }) }, options.signal)
    return done
  }
  return { run: () => runSourcingWorkflow({ createSourcingDriver: () => driver }, { broker, job, pacer: overrides.pacer, signal: signal(), ...(overrides.capturePageImage ? { capturePageImage: overrides.capturePageImage } : {}) }, ops, agent,
    { system: 'fallback', goal: {}, tools, signal: signal() }), driver, job, events, assessedBatches, selections, counts: () => ({ recorded, assessmentCalls, fallbackCalls }) }
}

function ownDetails(f) {
  let opened
  const open = f.driver.open, close = f.driver.returnToList
  f.driver.open = async card => { const locator = await open(card); opened = card.name; return locator }
  f.driver.hasOpenResume = name => !!opened && (!name || name === opened)
  f.driver.returnToList = async () => { const result = await close(); opened = undefined; return result }
}

for (const code of ['RESUME_IMAGE_UNREADABLE', 'RESUME_IMAGE_INCOMPLETE', 'RESUME_TEXT_INCOMPLETE']) test(`a single ${code} owned resume is skipped and the next candidate can complete the quota`, async () => {
  let reads = 0
  const f = fixture({ limit: 1, hooks: { sourcing_read_resume: async () => {
    if (++reads === 1) throw Error(`${code}: 当前图片未完整识别`)
    return { capturedCharacters: 6 }
  } } })
  ownDetails(f)
  assert.equal((await f.run()).status, 'completed')
  assert.equal(f.counts().recorded, 1)
  assert.equal(f.counts().fallbackCalls, 0)
  assert.ok(f.events.indexOf('skip:陈1先生') < f.events.indexOf('select:陈2先生'))
})

for (const code of ['RESUME_IMAGE_UNREADABLE', 'RESUME_IMAGE_INCOMPLETE']) test(`three consecutive ${code} owned resumes stop explicitly without navigation inference or recounting them`, async () => {
  const f = fixture({ hooks: { sourcing_read_resume: async () => { throw Error(`${code}: 当前图片未完整识别`) } } })
  ownDetails(f)
  await assert.rejects(f.run(), /RESUME_IMAGE_REPEATED_UNREADABLE/)
  assert.equal(f.counts().recorded, 0)
  assert.equal(f.counts().fallbackCalls, 0)
  assert.equal(f.events.filter(event => event.startsWith('skip:')).length, 3)
  assert.equal(f.events.filter(event => event === 'return').length, 3)
})

test('a missing vision model is a configuration failure and cannot skip through the whole candidate list', async () => {
  const f = fixture({ hooks: { sourcing_read_resume: async () => { throw Error('RESUME_VISION_MODEL_REQUIRED: 当前模型不支持图片') } } })
  ownDetails(f)
  await assert.rejects(f.run(), /RESUME_VISION_MODEL_REQUIRED/)
  assert.equal(f.events.filter(event => event.startsWith('skip:')).length, 0)
  assert.equal(f.events.filter(event => event.startsWith('open:')).length, 1)
})

test('fixed-flow requirement extraction loads the bundled skill independently of the main conversation', async () => {
  let calls = 0
  const f = fixture({ onDefine: opts => {
    calls++
    assert.ok(opts.system.includes(recruitmentMatchingSkill().content))
    assert.deepEqual(opts.goal.supplementParts, ['优先上一段任职超过2年'])
    assert.equal(opts.goal.position.description, 'Java开发')
  }, hooks: { sourcing_define_requirements: async input => { f.job.requirements = input } } })
  f.job.requirements = undefined
  f.job.position = { name: 'Java开发', description: 'Java开发' }
  f.job.supplement = '优先上一段任职超过2年'
  assert.equal((await f.run()).status, 'completed')
  assert.equal(calls, 1)
})

test('one batch preview and one assessment per accepted candidate, with fresh refs and serial greeting', async () => {
  const f = fixture({ autoGreet: true })
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.deepEqual(f.counts(), { recorded: 2, assessmentCalls: 3, fallbackCalls: 0 })
  assert.equal(f.assessedBatches[0].length, 3)
  assert.ok(f.events.indexOf('greet:1') < f.events.indexOf('select:陈2先生'))
  assert.ok(f.events.some(event => event.includes('列表初筛：候选人[陈1先生]、候选人[陈2先生]、候选人[陈3先生]')))
})

test('returning to a different visible window leaves unselected assessed cards for later instead of handing off', async () => {
  let returned = false
  const card = i => ({ sourceId: String(i), name: `陈${i}先生`, text: 'Java开发', ref: `name${i}-s0`, evidenceRefs: [`card${i}`] })
  const f = fixture({ driver: {
    cards: async () => returned ? [card(3)] : [card(1), card(2)],
    resume: async () => ({ tabId: 1, snapshotId: 's0', identityRef: 'resume', resumeRefs: ['resume'] }),
    returnToList: async () => { returned = true },
  } })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(f.counts().recorded, 2)
  assert.equal(f.counts().fallbackCalls, 0)
  assert.ok(f.events.includes('select:陈1先生'))
  assert.ok(f.events.includes('select:陈3先生'))
  assert.equal(f.events.includes('select:陈2先生'), false)
})

test('unknown browser input and storage errors stop without handing off or replaying', async () => {
  for (const code of ['BROWSER_WRITE_OUTCOME_UNKNOWN', 'TASK_STORAGE_UNAVAILABLE']) {
    const f = fixture({ driver: { open: async () => { throw Error(code) } } })
    await assert.rejects(f.run(), new RegExp(code))
    assert.equal(f.counts().fallbackCalls, 0)
    assert.equal(f.events.filter(e => e.startsWith('select:')).length, 1)
  }
})

test('changed details hand off with the same pending candidate rather than restarting search', async () => {
  const f = fixture({ driver: { open: async () => { throw new SourcingHandoff('unknown_modal') } }, fallback: async options => {
    assert.equal(options.goal.hostState.pending, '陈1先生')
    assert.equal(options.goal.hostState.searchReady, true)
    assert.equal(options.goal.requirements, requirements)
    return { ...done, status: 'stopped' }
  } })
  assert.equal((await f.run()).status, 'stopped')
  assert.equal(f.counts().fallbackCalls, 1)
})

test('an AI-selected pending candidate resumes from the canonical key and full verified evidence rather than raw card text or a truncated quote', async () => {
  const verified = 'Java开发，本科，负责订单与支付服务。'.repeat(180)
  const f = fixture({ limit: 1, pending: '陈1先生',
    selectedCandidate: name => ({ name, candidateKey: 'canonical-key', verifiedListText: verified.slice(0, 2400), listEvidenceHash: hash(verified), resumeCharacters: 0, stage: 'selected' }),
    preview: async () => ({ text: verified, candidateKey: 'canonical-key', duplicate: false }) })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(f.counts().fallbackCalls, 0)
  assert.equal(f.counts().recorded, 1)
  assert.equal(f.events.filter(event => event.startsWith('select:')).length, 0)
  assert.deepEqual(f.events.filter(event => event.startsWith('open:')), ['open:1'])
})

test('identical masked names and text never allow a different canonical candidate key to be opened', async () => {
  const f = fixture({ limit: 1, pending: '陈先生',
    selectedCandidate: name => ({ name, candidateKey: 'person-two', verifiedListText: 'Java开发', listEvidenceHash: hash('Java开发'), resumeCharacters: 0, stage: 'selected' }),
    driver: { cards: async () => [1, 2].map(i => ({ sourceId: String(i), name: '陈先生', text: 'Java开发', ref: 'name' + i, evidenceRefs: ['card' + i] })) },
    preview: async card => ({ text: card.text, candidateKey: card.sourceId === '2' ? 'person-two' : 'person-one', duplicate: false }) })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(f.counts().fallbackCalls, 0)
  assert.deepEqual(f.events.filter(event => event.startsWith('open:')), ['open:2'])
})

for (const reason of ['different-key', 'changed-text', 'missing-card']) test(`a ${reason} selection is explicitly abandoned without saving or opening an unverified person`, async () => {
  const selectedName = reason === 'missing-card' ? '消失的先生' : '陈1先生'
  const f = fixture({ limit: 1, pending: selectedName, rejected: ['陈1先生'],
    selectedCandidate: name => ({ name, candidateKey: 'expected-key', verifiedListText: 'Java开发', listEvidenceHash: hash('Java开发'), resumeCharacters: 0, stage: 'selected' }),
    preview: async card => ({ text: reason === 'changed-text' && card.sourceId === '1' ? 'Java开发，已变更的履历' : 'Java开发',
      candidateKey: reason === 'different-key' ? 'different-key' : 'expected-key', duplicate: false }) })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(f.counts().fallbackCalls, 0)
  assert.equal(f.counts().recorded, 1)
  assert.ok(f.events.indexOf('skip:' + selectedName) >= 0)
  assert.ok(f.events.indexOf('skip:' + selectedName) < f.events.indexOf('open:2'))
  assert.equal(f.events.includes('open:1'), false)
})

test('low-score cards never open, and incomplete batches never change browser/host candidate state', async () => {
  const f = fixture({ hooks: { sourcing_select_candidate: async () => ({ qualified: false }) } })
  await f.run()
  assert.equal(f.events.some(e => e.startsWith('open:')), false)
  assert.equal(f.counts().recorded, 0)
})

test('candidate condition judgements preserve source-bound evidence and fill omitted fields as unknown', async () => {
  const sources = [{ sourceId: 'candidate', name: 'Example', text: 'Java开发；期望工作城市：武汉；学历：本科' }]
  let calls = 0
  const runner = async options => {
    calls++
    assert.deepEqual(options.goal.candidateFilters, { city: '武汉', education: '本科' })
    assert.match(options.system, /不能把现居城市当作工作意向/)
    const candidate = { ...judgement(sources[0]), filterAssessments: [
      { field: 'city', state: 'match', evidenceId: 0, reason: 'Explicit desired city' },
      { field: 'education', state: 'match', evidenceId: 0, reason: 'Explicit education' },
    ] }
    delete candidate.fields
    await assert.rejects(options.tools[0].execute({ candidates: [{ ...candidate, filterAssessments: [candidate.filterAssessments[0], candidate.filterAssessments[0]] }] }), /FILTER_ASSESSMENT_REQUIRED/)
    await assert.rejects(options.tools[0].execute({ candidates: [{ ...candidate, filterAssessments: candidate.filterAssessments.map(row => ({ ...row, evidenceId: 99 })) }] }), /FILTER_EVIDENCE_MISSING/)
    await options.tools[0].execute({ candidates: [candidate] })
    return done
  }
  const result = await evaluateSources(runner, requirements, sources, signal(), undefined, 'detail', { city: '武汉', education: '本科' })
  assert.equal(calls, 1)
  assert.equal(result[0].filterAssessments.length, 2)
  assert.equal(result[0].filterAssessments[0].quote, sources[0].text)
})

test('omitted condition decisions do not force a second assessment turn or count as verified matches', async () => {
  const sources = [{ sourceId: 'one', name: '陈先生', text: 'Java开发' }]
  const result = await evaluateSources(async options => {
    await options.tools[0].execute({ candidates: [judgement(sources[0])] })
    assert.equal(options.isComplete(), true)
    return done
  }, requirements, sources, signal(), undefined, 'detail', { city: '武汉', education: '本科' })
  assert.deepEqual(result[0].filterAssessments.map(row => [row.field, row.state, row.quote]), [['city', 'unknown', ''], ['education', 'unknown', '']])
})

test('the same agent explicitly resumes collection after preparing the page, without replaying candidate or greeting actions', async () => {
  let preparations = 0
  const f = fixture({ searchReady: false, driver: { prepareSearch: async () => {
    if (++preparations === 1) throw new SourcingHandoff('unknown_startup_dialog')
    return { tabId: 1, snapshotId: 's0', ref: 'position', mode: 'position', filters: [] }
  } }, fallback: async options => {
    await options.tools.find(tool => tool.name === 'sourcing_confirm_search').execute({})
    assert.equal(options.isComplete(), false, 'preparing a page is not completion of the candidate quota')
    await options.tools.find(tool => tool.name === 'sourcing_collect').execute({}, options.signal)
    assert.equal(options.isComplete(), true)
    return done
  } })
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.equal(preparations, 2)
  assert.deepEqual(f.counts(), { recorded: 2, assessmentCalls: 3, fallbackCalls: 1 })
  assert.equal(result.turns, 4)
})

test('an unknown fallback outcome never resumes the fast driver even after preparation became ready', async () => {
  let preparations = 0
  const f = fixture({ searchReady: false, driver: { prepareSearch: async () => { preparations++; throw new SourcingHandoff('startup_dialog') } }, fallback: async options => {
    await options.tools.find(tool => tool.name === 'sourcing_confirm_search').execute({})
    return { ...done, status: 'stopped', message: 'BROWSER_WRITE_OUTCOME_UNKNOWN' }
  } })
  await assert.rejects(f.run(), /OUTCOME_UNKNOWN/)
  assert.equal(preparations, 1)
  assert.equal(f.counts().assessmentCalls, 0)
})


test('the final vacancy still screens three visible cards together and never saves over quota', async () => {
  const f = fixture({ limit: 1, rejected: ['陈1先生', '陈2先生'] })
  assert.equal((await f.run()).status, 'completed')
  assert.deepEqual(f.assessedBatches[0], ['1', '2', '3'])
  assert.equal(f.counts().assessmentCalls, 2, 'one batch screening plus the accepted resume')
  assert.equal(f.counts().recorded, 1)
  assert.equal(f.counts().fallbackCalls, 0)
  assert.deepEqual(f.events.filter(event => event.startsWith('open:')), ['open:3'])
})

test('changed card evidence is reassessed against fresh text without a navigation handoff or stale quotes', async () => {
  for (const updated of ['Java开发 本周活跃', 'Java开发 学历：硕士']) {
    const f = fixture({ limit: 1, cardText: reads => reads === 1 ? 'Java开发' : updated })
    assert.equal((await f.run()).status, 'completed')
    assert.equal(f.counts().fallbackCalls, 0)
    assert.equal(f.counts().assessmentCalls, 3, 'batch, changed source, detail')
    assert.equal(f.selections[0].listAssessments[0].quote, updated)
    assert.equal(f.counts().recorded, 1)
  }
})

test('continuously changing evidence has bounded reassessment and never selects with stale evidence', async () => {
  const f = fixture({ cardText: reads => `Java开发 变动${reads}` })
  assert.equal((await f.run()).status, 'stopped')
  assert.equal(f.counts().assessmentCalls, 3)
  assert.equal(f.counts().fallbackCalls, 1)
  assert.deepEqual(f.selections, [])
  assert.equal(f.counts().recorded, 0)
})


test('navigation budget reports the last fixed-route failure instead of hiding it behind a generic turn limit', async () => {
  const f = fixture({ driver: { open: async () => { throw new SourcingHandoff('candidate_detail_unknown') } },
    fallback: async () => ({ ...done, status: 'budget', message: 'BROWSER_AGENT_TURN_BUDGET: 已达到本次推理轮数上限' }) })
  const result = await f.run()
  assert.equal(result.status, 'budget')
  assert.match(result.message, /BROWSER_AGENT_TURN_BUDGET.*最近固定流程问题：candidate_detail_unknown/)
  assert.equal(f.counts().recorded, 0)
})

test('fixed collection can recover twelve times with new screening progress and complete the final candidate', async () => {
  let ready = false, pageNumber = 0, screened = 0, recorded = false, pending = false
  const page = () => ({ tabId: 1, snapshotId: `s${pageNumber}`, documentId: 'doc', url: 'https://lpt.liepin.com/recommend', items: [] })
  const scroll = { name: 'browser_scroll', description: 'Restore the candidate list', inputSchema: { type: 'object', properties: {} },
    execute: async () => { pageNumber++; broker.inputRevision++; ready = true; return {} } }
  const broker = { inputRevision: 0, currentPage: page, tools: [{ name: 'browser_snapshot', execute: async () => page() }] }
  const locator = () => ({ tabId: 1, snapshotId: page().snapshotId, identityRef: 'resume', resumeRefs: ['resume'] })
  const driver = { recognizes: async () => true, prepareSearch: async () => ({}),
    cards: async () => {
      if (!ready) throw new SourcingHandoff('list_no_progress')
      return [{ sourceId: `person-${pageNumber}`, name: '陈先生', ref: 'name', evidenceRefs: ['name'], text: 'Java开发，本科' }]
    },
    advance: async () => { throw new SourcingHandoff('list_no_progress') },
    open: async () => locator(), resume: async () => locator(), returnToList: async () => {},
  }
  const hooks = {
    sourcing_confirm_search: async () => ({}),
    sourcing_select_candidate: async () => { screened++; ready = false; pending = screened === 12; return { qualified: pending } },
    sourcing_read_resume: async () => ({}),
    sourcing_record_candidate: async () => { recorded = true; pending = false; return {} },
  }
  // Rebinding an already captured card after inference still uses the same page.
  const cards = driver.cards
  driver.cards = async () => ready || pending ? [{ sourceId: `person-${pageNumber}`, name: '陈先生', ref: 'name', evidenceRefs: ['name'], text: 'Java开发，本科' }] : cards()
  const tools = Object.entries(hooks).map(([name, execute]) => ({ name, execute }))
  const operations = { tools, recoveryTools: () => [scroll, ...tools], preview: async card => ({ text: card.text, duplicate: false }),
    complete: () => recorded, remaining: () => recorded ? 0 : 1,
    state: () => ({ searchReady: true, pending: pending ? '陈先生' : undefined, needsGreeting: false }),
    captured: () => pending ? { name: '陈先生', text: 'Java开发，本科', scope: 'online' } : undefined }
  const llm = { async *stream() {
    const block = { type: 'tool-call', id: `restore-${pageNumber}`, name: 'browser_scroll', arguments: '{}' }
    yield { type: 'block-start', index: 0, blockType: block.type }
    yield { type: 'block-end', index: 0, block }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  } }
  const agent = async options => {
    if (options.tools[0]?.name !== 'sourcing_submit_assessments') return runBrowserAgent(llm, { provider: 'test', model: 'test' }, options)
    await options.tools[0].execute({ candidates: options.goal.candidates.map(source => options.goal.mode === 'preview'
      ? { sourceId: source.sourceId, listAssessments: [{ field: 'education', state: 'match', evidenceId: 0, reason: '本科' }] }
      : judgement(source)) }, options.signal)
    return done
  }
  const result = await runSourcingWorkflow({ createSourcingDriver: () => driver }, { broker, job: { requirements, searchFilters: {} }, signal: signal() }, operations, agent,
    { system: 'Recover the list', goal: {}, tools, signal: signal(), maxTurns: 20 })
  assert.equal(result.status, 'completed', result.message)
  assert.equal(screened, 12); assert.equal(recorded, true); assert.equal(pageNumber, 12)
})

test('changed image at commit abandons only the owned person and never greets them', async () => {
  const f = fixture({ limit: 1, autoGreet: true, changedAtCommit: name => name === '陈1先生' })
  ownDetails(f)
  assert.equal((await f.run()).status, 'completed')
  assert.deepEqual(f.events.filter(e => /^(skip|record):/.test(e)), ['skip:陈1先生','record:陈2先生'])
  assert.equal(f.events.filter(e => e.startsWith('greet:')).length, 1)
})
test('repeated changes at commit are bounded and an unowned detail cannot be skipped', async () => {
  const f = fixture({ changedAtCommit: () => true })
  ownDetails(f)
  await assert.rejects(f.run(), /RESUME_IMAGE_REPEATED_UNREADABLE/)
  assert.equal(f.events.filter(e => e.startsWith('skip:')).length, 3)
  const other = fixture({ changedAtCommit: () => true })
  await assert.rejects(other.run(), /CANDIDATE_EVIDENCE_CHANGED/)
  assert.equal(other.events.filter(e => e.startsWith('skip:')).length, 0)
})

const timedOut = { ...done, status: 'stopped', message: 'BROWSER_AGENT_MODEL_TURN_TIMEOUT: model=demo' }
test('detail scoring retries once on the same evidence, never reopening or greeting twice', async () => {
  const attempts = []
  const f = fixture({ limit: 1, autoGreet: true, detailResponse: opts => {
    assert.equal(opts.modelTurnTimeoutMs, 180000)
    assert.equal(opts.maxDurationMs, 180000)
    assert.equal(opts.slowModelThresholdMs, 0)
    attempts.push(opts.goal)
    return attempts.length === 1 ? timedOut : undefined
  } })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[0], attempts[1])
  for (const action of ['open:', 'record:', 'greet:']) assert.equal(f.events.filter(e => e.startsWith(action)).length, 1)
  assert.equal(f.events.filter(e => e.includes('评分超时，正在重试一次')).length, 1)
})

test('a second detail timeout skips just that candidate and continues with the next', async () => {
  let attempts = 0
  const f = fixture({ limit: 1, autoGreet: true, detailResponse: () => ++attempts <= 2 ? timedOut : undefined })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(attempts, 3)
  assert.deepEqual(f.events.filter(e => /^(skip|record|greet):/.test(e)), ['skip:陈1先生','record:陈2先生','greet:2'])
  assert.equal(f.counts().fallbackCalls, 0)
})

test('single candidate assessment turn-budget skips that candidate and stops only after three consecutive failures', async () => {
  const turnBudget = { ...done, status: 'budget', message: 'BROWSER_AGENT_TURN_BUDGET: 已达到本次推理轮数上限' }
  let seenMaxTurns = 0, calls = 0
  const f = fixture({ limit: 1, autoGreet: true, detailResponse: opts => {
    seenMaxTurns = opts.maxTurns
    return ++calls === 1 ? turnBudget : undefined
  } })
  assert.equal((await f.run()).status, 'completed')
  assert.equal(seenMaxTurns, 3)
  assert.deepEqual(f.events.filter(e => /^(skip|record|greet):/.test(e)), ['skip:陈1先生','record:陈2先生','greet:2'])

  const broken = fixture({ limit: 2, detailResponse: () => turnBudget })
  await assert.rejects(broken.run(), /SOURCING_ASSESSMENT_REPEATED_INVALID/)
  assert.equal(broken.events.filter(e => e.startsWith('skip:')).length, 3)
})

test('stop during timeout never retries, and invalid evidence or unknown browser results are not treated as timeouts', async () => {
  const control = new AbortController()
  let calls = 0
  await assert.rejects(evaluateSources(async () => {
    calls++
    control.abort()
    return timedOut
  }, requirements, [{sourceId:'one',name:'候选人',text:'Java开发'}], control.signal), /abort/i)
  assert.equal(calls, 1)
  for (const reason of ['SOURCING_ASSESSMENT_EVIDENCE_MISSING','TOOL_CALL_OUTCOME_UNKNOWN']) {
    let attempted = 0
    await assert.rejects(evaluateSources(async () => {
      attempted++
      throw Error(reason)
    }, requirements, [{sourceId:'one',name:'候选人',text:'Java开发'}], signal()),new RegExp(reason))
    assert.equal(attempted,1)
  }
})

test('two bounded scoring attempts cancel actual model streams before moving on', async()=>{
  const streams=[]
  const llm={async *stream(request){streams.push(request.signal);await new Promise(()=>{});yield {}}}
  const agent=opts=>runBrowserAgent(llm,{provider:'test',model:'test'},{
    ...opts,modelTurnTimeoutMs:25,maxDurationMs:25,
  })
  await assert.rejects(evaluateSources(agent,requirements,[{sourceId:'one',name:'候选人',text:'Java开发'}],signal()), /评分重试后仍超时/)
  assert.equal(streams.length,2)
  assert.ok(streams.every(s=>s.aborted))
})

test('V4 compact assessment fills omitted k/c on unknown verify rows and ignores extra UI-enforced filter fields', async () => {
  const v4Req = {
    keyword: '销售',
    rubricVersion: 4,
    criteria: [
      { id: 'core_sales', label: 'B端销售', quote: 'B端销售', tier: 'core', must: false, weight: 100 },
      { id: 'soft_verify', label: '沟通逻辑（面试核实）', quote: '沟通逻辑', tier: 'verify', must: false, weight: 0 },
    ],
    listCriteria: [],
    supplementCoverage: [],
  }
  let seenCriteriaIds
  const rows = await evaluateSources(async opts => {
    seenCriteriaIds = opts.goal.criteria.map(c => c.id)
    await opts.tools[0].execute({
      candidates: [{
        sourceId: 'one',
        candidateName: '',
        fields: [{ label: '当前职位', value: 'B端软件销售' }, { label: '年龄', value: '26岁' }],
        assessments: [
          { id: 'core_sales', s: 'match', e: 0, r: '有3年B端软件销售', k: 'direct', c: 'high', p: null, q: '', more: [] },
        ],
        filterAssessments: [
          { field: 'city', state: 'match', reason: '北京', evidenceId: 0 },
          { field: 'education', state: 'match', reason: '本科', evidenceId: 0 },
        ],
      }],
    })
    return { status: 'completed', message: 'done', turns: 1, modelMs: 0, toolMs: 0 }
  }, v4Req, [{ sourceId: 'one', name: '田鸿飞', text: '北京 3年 本科 负责B端软件销售' }], signal(), undefined, 'detail', { education: '本科' })
  assert.deepEqual(seenCriteriaIds, ['core_sales'])
  assert.equal(rows[0].assessments.length, 2)
  assert.equal(rows[0].assessments[1].criterionId, 'soft_verify')
  assert.equal(rows[0].assessments[1].state, 'unknown')
  assert.equal(rows[0].assessments[1].evidenceKind, 'inferred')
  assert.equal(rows[0].assessments[1].confidence, 'low')
  assert.deepEqual(rows[0].filterAssessments.map(f => f.field), ['education'])
})

test('V4 fast core cutoff skips secondary dimensions when upper bound cannot reach minimumScore', async () => {
  const v4Req = {
    keyword: '销售',
    rubricVersion: 4,
    criteria: [
      { id: 'c1', label: 'To B 软件销售', quote: 'To B 软件销售', tier: 'core', must: false, weight: 30 },
      { id: 'c2', label: '客户开发', quote: '客户开发', tier: 'core', must: false, weight: 25 },
      { id: 'c3', label: '商务谈判', quote: '商务谈判', tier: 'core', must: false, weight: 15 },
      { id: 'c4', label: '合同签订', quote: '合同签订', tier: 'core', must: false, weight: 10 },
      { id: 'c5', label: '回款跟进', quote: '回款跟进', tier: 'core', must: false, weight: 10 },
      { id: 'c6', label: '客户维护', quote: '客户维护', tier: 'core', must: false, weight: 10 },
      { id: 'b1', label: 'HR行业背景', quote: 'HR行业背景', tier: 'bonus', must: false, weight: 5 },
    ],
    listCriteria: [],
    supplementCoverage: [],
  }
  let calls = 0
  const [cut] = await evaluateSources(async opts => {
    calls++
    assert.deepEqual(opts.goal.criteria.map(c => c.id), ['c1', 'c2'])
    await opts.tools[0].execute({
      candidates: [{
        sourceId: 'low',
        assessments: [
          { id: 'c1', s: 'mismatch', e: 0, r: '仅做过门店零售', k: 'direct', c: 'high' },
          { id: 'c2', s: 'mismatch', e: 0, r: '无B端客户开发', k: 'direct', c: 'high' },
        ],
      }],
    })
    return { status: 'completed', message: 'done', turns: 1, modelMs: 0, toolMs: 0 }
  }, v4Req, [{ sourceId: 'low', name: '王思楠', text: '3年门店导购与个人消费品零售' }], signal(), undefined, 'detail', {}, undefined, 'expected_only', undefined, 74)
  assert.equal(calls, 1, 'should stop after primary core criteria without calling LLM for secondary criteria')
  assert.equal(cut.fastCutoff, true)
  assert.equal(cut.assessments.length, 7)
  assert.equal(cut.assessments.find(a => a.criterionId === 'c3').state, 'unknown')
})

test('V4 static math gate evaluates flat-weight positions in one LLM call', async () => {
  const flatReq = {
    keyword: 'SaaS实施顾问',
    rubricVersion: 4,
    criteria: [
      { id: 'c1', label: 'SaaS实施交付', quote: 'SaaS实施交付', tier: 'core', must: false, weight: 16 },
      { id: 'c2', label: '项目进度控制', quote: '项目进度控制', tier: 'core', must: false, weight: 13 },
      { id: 'c3', label: '需求分析', quote: '需求分析', tier: 'core', must: false, weight: 12 },
      { id: 'c4', label: '企业软件经验', quote: '企业软件经验', tier: 'core', must: false, weight: 10 },
      { id: 'c5', label: '人事业务方案', quote: '人事业务方案', tier: 'core', must: false, weight: 10 },
      { id: 'c6', label: '系统配置', quote: '系统配置', tier: 'core', must: false, weight: 8 },
      { id: 'c7', label: '客户沟通', quote: '客户沟通', tier: 'core', must: false, weight: 8 },
      { id: 'c8', label: '案例总结', quote: '案例总结', tier: 'core', must: false, weight: 8 },
      { id: 'c9', label: '文字表达', quote: '文字表达', tier: 'core', must: false, weight: 8 },
      { id: 'c10', label: '用户培训', quote: '用户培训', tier: 'core', must: false, weight: 7 },
    ],
    listCriteria: [],
    supplementCoverage: [],
  }
  let calls = 0
  const [res] = await evaluateSources(async opts => {
    calls++
    assert.equal(opts.goal.criteria.length, 10)
    await opts.tools[0].execute({
      candidates: [{
        sourceId: 'flat-1',
        assessments: flatReq.criteria.map(c => ({ id: c.id, s: 'match', e: 0, r: '经验匹配', k: 'direct', c: 'high' })),
      }],
    })
    return { status: 'completed', message: 'done', turns: 1, modelMs: 0, toolMs: 0 }
  }, flatReq, [{ sourceId: 'flat-1', name: '张女士', text: '5年SaaS实施交付与项目管理经验' }], signal(), undefined, 'detail', {}, undefined, 'expected_only', undefined, 60)
  assert.equal(calls, 1, 'flat-weight low-threshold position should skip two-stage split')
  assert.equal(res.assessments.length, 10)
})

test('V4 runtime adaptive breaker switches to single-stage after low cutoff rate', async () => {
  const concentratedReq = {
    keyword: '销售',
    rubricVersion: 4,
    criteria: [
      { id: 'c1', label: 'To B 软件销售', quote: 'To B 软件销售', tier: 'core', must: false, weight: 30 },
      { id: 'c2', label: '客户开发', quote: '客户开发', tier: 'core', must: false, weight: 25 },
      { id: 'c3', label: '商务谈判', quote: '商务谈判', tier: 'core', must: false, weight: 15 },
      { id: 'c4', label: '合同签订', quote: '合同签订', tier: 'core', must: false, weight: 10 },
      { id: 'c5', label: '回款跟进', quote: '回款跟进', tier: 'core', must: false, weight: 10 },
      { id: 'c6', label: '客户维护', quote: '客户维护', tier: 'core', must: false, weight: 10 },
    ],
    listCriteria: [],
    supplementCoverage: [],
  }
  const perCandidateCalls = []
  let activeCalls = 0
  const agent = async opts => {
    activeCalls++
    await opts.tools[0].execute({
      candidates: [{
        sourceId: opts.goal.candidates[0].sourceId,
        assessments: opts.goal.criteria.map(c => ({ id: c.id, s: 'match', e: 0, r: '完全符合', k: 'direct', c: 'high' })),
      }],
    })
    return { status: 'completed', message: 'done', turns: 1, modelMs: 0, toolMs: 0 }
  }
  for (let i = 0; i < 5; i++) {
    activeCalls = 0
    await evaluateSources(agent, concentratedReq, [{ sourceId: `p-${i}`, name: `候选人${i}`, text: `8年ToB软件销售经验，独立开发大客户#${i}` }], signal(), undefined, 'detail', {}, undefined, 'expected_only', undefined, 74)
    perCandidateCalls.push(activeCalls)
  }
  assert.deepEqual(perCandidateCalls, [2, 2, 2, 2, 1], 'first 4 passing candidates run 2-stage; 5th switches to single-stage')
})

test('batch prefetch evaluates multiple qualified resumes concurrently and reuses cached results without duplicate LLM calls', async () => {
  let released = 0, inFlight = 0, maxInFlight = 0, detailCalls = 0
  const prefetched = []
  const f = fixture({
    limit: 2,
    detailResponse: options => {
      detailCalls++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      return (async () => {
        await new Promise(resolve => setTimeout(resolve, 30))
        await options.tools[0].execute({
          candidates: options.goal.candidates.map(s => judgement(s)),
        }, options.signal)
        inFlight--
        return done
      })()
    },
  })
  f.driver.prefetchDetails = async (cards, beforeOpen) => {
    const out = []
    for (const card of cards) {
      await beforeOpen(card)
      prefetched.push(card.sourceId)
      out.push({ sourceId: card.sourceId, name: card.name, tabId: 100 + out.length, text: 'Java开发' })
    }
    return out
  }
  f.driver.releasePrefetched = async () => { released++ }
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.equal(prefetched.length, 2)
  assert.equal(maxInFlight, 2, 'detail evaluations should run concurrently')
  assert.equal(detailCalls, 2, 'cache hit must prevent duplicate detail LLM calls during serial recording')
  assert.equal(released, 1, 'releasePrefetched must always run after each batch')
})

test('long sha256 sourceId is shortened on the wire and mapped back without causing source mismatch retries', async () => {
  const realHash = 'a'.repeat(64)
  let seenWireId
  const [res] = await evaluateSources(async opts => {
    seenWireId = opts.goal.candidates[0].sourceId
    // Simulate a model slightly truncating/mistyping the single candidate's sourceId.
    await opts.tools[0].execute({
      candidates: [{
        sourceId: 'truncated-typo',
        assessments: [{ criterionId: 'java', state: 'match', evidenceId: 0, reason: '经验匹配' }],
      }],
    })
    return { status: 'completed', message: 'done', turns: 1, modelMs: 0, toolMs: 0 }
  }, requirements, [{ sourceId: realHash, name: '陈先生', text: 'Java开发' }], signal(), undefined, 'detail')
  assert.equal(seenWireId, 'c0')
  assert.equal(res.sourceId, realHash)
})

test('filter handoff credits unique page state progress and resumes cleanly after more than 8 filter steps', async () => {
  let preparations = 0, currentItems = [{ role: 'button', name: '筛选', states: [] }]
  const f = fixture({
    searchReady: false,
    directFallback: true,
    pageItems: () => currentItems,
    driver: {
      prepareSearch: async () => {
        if (++preparations === 1) throw new SourcingHandoff('boss_filters_not_applied')
        return { tabId: 1, snapshotId: 's0', ref: 'position', mode: 'position', filters: [] }
      },
    },
    fallback: async options => {
      assert.equal(options.maxTurnsWithoutProgress, 8)
      const seenKeys = new Set()
      // Simulate 10 distinct filter clicks (more than 8) without stalling.
      for (let step = 1; step <= 10; step++) {
        currentItems = [{ role: 'option', name: `条件${step}`, states: ['selected'] }]
        await options.beforeTurn(options.signal)
        seenKeys.add(options.progressKey())
      }
      assert.ok(seenKeys.size >= 10, `each unique filter state must advance progressKey, got ${seenKeys.size}`)
      await options.tools.find(t => t.name === 'sourcing_confirm_search').execute({})
      await options.beforeTurn(options.signal)
      assert.equal(options.isComplete(), true)
      return done
    },
  })
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.equal(f.counts().recorded, 2)
})

test('filter handoff degrades gracefully to per-candidate screening when AI stalls without aborting the run', async () => {
  let preparations = 0
  const f = fixture({
    searchReady: false,
    directFallback: true,
    driver: {
      prepareSearch: async () => {
        if (++preparations === 1) throw new SourcingHandoff('boss_filters_not_applied')
        return { tabId: 1, snapshotId: 's0', ref: 'position', mode: 'position', filters: [] }
      },
    },
    fallback: async options => {
      // Simulate AI stalling with unchanged page state across 5 turns; beforeTurn must degrade and finish via fixed route.
      for (let turn = 0; turn < 5 && !options.isComplete(); turn++) {
        await options.beforeTurn(options.signal)
      }
      assert.equal(options.isComplete(), true, 'stalled filter handoff must degrade cleanly and complete sourcing')
      return done
    },
  })
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.equal(preparations, 2)
  assert.equal(f.counts().recorded, 2)
  assert.ok(f.events.some(e => e.includes('页面筛选未能自动应用，已自动改用逐人原文初筛继续寻聘')))
})

test('recovery attaches an optional screenshot for AI vision fallback and ignores capture errors', async () => {
  const png = new Uint8Array([137, 80, 78, 71])
  let seenImages, seenOptional
  const f1 = fixture({
    searchReady: false,
    directFallback: true,
    capturePageImage: async () => ({ data: png, mediaType: 'image/png', name: 'recovery-page.png' }),
    driver: { prepareSearch: async () => { throw new SourcingHandoff('boss_filters_not_applied') } },
    fallback: async options => {
      seenImages = options.inputImages
      seenOptional = options.optionalInputImages
      return done
    },
  })
  await f1.run()
  assert.equal(seenOptional, true)
  assert.equal(seenImages?.length, 1)
  assert.deepEqual(seenImages[0].data, png)

  let fallbackRan = false
  const f2 = fixture({
    searchReady: false,
    directFallback: true,
    capturePageImage: async () => { throw new Error('CAPTURE_FAILED') },
    driver: { prepareSearch: async () => { throw new SourcingHandoff('boss_filters_not_applied') } },
    fallback: async options => {
      fallbackRan = true
      assert.equal(options.inputImages, undefined)
      return done
    },
  })
  await f2.run()
  assert.equal(fallbackRan, true)
})

test('dialog_requires_interpretation enters obstruction recovery with dialog-first guidance', async () => {
  let seenRecovery
  const f = fixture({
    directFallback: true,
    driver: { prepareSearch: async () => { throw new SourcingHandoff('recommendation_dialog_requires_interpretation') } },
    fallback: async options => {
      const seed = options.initialToolResults?.find(item => item.name === 'sourcing_collect')
      seenRecovery = seed?.value?.recovery
      return done
    },
  })
  await f.run()
  assert.ok(seenRecovery?.obstruction, 'expected obstruction context for dialog handoff')
  assert.match(String(seenRecovery?.next ?? ''), /识别并处理遮挡/)
  assert.doesNotMatch(String(seenRecovery?.next ?? ''), /processedCandidateKeys/)
})

test('paced sourcing skips list mismatches immediately and holds each detail before recording or greeting', async () => {
  let now = 0
  const pacer = new SourcingPacer('job51', 2, { closeResumePauseMs: [0, 0] }, {
    now: () => now, sleep: async ms => { now += ms },
  })
  const f = fixture({ pacer, rejected: ['陈1先生'], autoGreet: true })
  const times = []
  f.driver.prefetchDetails = async () => assert.fail('must not open other details during review')
  for (const method of ['open', 'resume', 'greeting']) {
    const original = f.driver[method]
    f.driver[method] = async (...args) => { times.push([method, now]); return original(...args) }
  }
  const result = await f.run()
  assert.equal(result.status, 'completed')
  assert.deepEqual(times, [['open', 0], ['resume', 10000], ['greeting', 10000],
    ['open', 10000], ['resume', 20000], ['greeting', 20000]])
})

test('unreadable details cannot be closed early even when assessment is skipped', async () => {
  let now = 0
  const pacer = new SourcingPacer('boss', 1, { closeResumePauseMs: [0, 0] }, {
    now: () => now, sleep: async ms => { now += ms },
  })
  let reads = 0
  const closed = []
  const f = fixture({ pacer, limit: 1, driver: { returnToList: async () => { closed.push(now) } },
    hooks: { sourcing_read_resume: async () => {
      if (++reads === 1) throw Error('RESUME_IMAGE_UNREADABLE: 图片未能识别')
      return { capturedCharacters: 6 }
    } } })
  ownDetails(f)
  assert.equal((await f.run()).status, 'completed')
  assert.deepEqual(closed, [10000])
  assert.equal(now, 20000)
})

test('V4 compact assessment maps tiered partial levels (high/mid/low) to proportional points', async () => {
  const req = {
    keyword: '销售经理',
    rubricVersion: 4,
    criteria: [
      { id: 'c1', label: 'To B企业软件销售', quote: 'To B企业软件销售', tier: 'core', must: false, weight: 40 },
      { id: 'c2', label: 'To B客户开发', quote: 'To B客户开发', tier: 'core', must: false, weight: 40 },
      { id: 'c3', label: '客户关系维护', quote: '客户关系维护', tier: 'core', must: false, weight: 20 },
    ],
    listCriteria: [],
    supplementCoverage: [],
  }
  const [res] = await evaluateSources(async opts => {
    await opts.tools[0].execute({
      candidates: [{
        sourceId: 'tier-1',
        assessments: [
          { id: 'c1', s: 'partial', l: 'high', e: 0, r: '相近企业IT系统销售', k: 'direct', c: 'high' },
          { id: 'c2', s: 'partial', l: 'mid', e: 0, r: '配合客户开发', k: 'direct', c: 'medium' },
          { id: 'c3', s: 'partial', l: 'low', e: 0, r: '仅边缘售后支持', k: 'inferred', c: 'medium' },
        ],
      }],
    })
    return { status: 'completed', message: 'done', turns: 1, modelMs: 0, toolMs: 0 }
  }, req, [{ sourceId: 'tier-1', name: '何先生', text: '负责企业IT系统销售与客户开发维护' }], signal())
  assert.equal(res.assessments.find(a => a.criterionId === 'c1').points, 30)
  assert.equal(res.assessments.find(a => a.criterionId === 'c2').points, 20)
  assert.equal(res.assessments.find(a => a.criterionId === 'c3').points, 5)
  assert.equal(res.assessments.every(a => a.partialLevel === undefined), true)
})

test('the next scored candidate follows the current page after returning from a detail', async () => {
  const f = fixture({ limit: 2 })
  const read = f.driver.cards
  f.driver.cards = async (...args) => {
    const cards = await read(...args)
    return f.events.includes('return') ? cards.reverse() : cards
  }
  assert.equal((await f.run()).status, 'completed')
  assert.deepEqual(f.events.filter(e => e.startsWith('open:')), ['open:1', 'open:3'])
})
