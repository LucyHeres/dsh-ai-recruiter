import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fastModelCatalog, verifyFastModel, withFastScoring } from '../lib/lib/sourcing/fast-models.js'
import { Workbench } from '../lib/lib/workbench.js'
import { Store } from '../lib/lib/store.js'
import { readSourcingSettings } from '../lib/lib/sourcing-settings.js'

function fixture() {
  const selected = { provider: 'p', model: 'slow', reasoningEffort: 'high' }
  const requests = []
  const llm = {
    listProviders: () => [{ id: 'p', name: 'P' }, { id: 'other', name: 'Other' }, { id: 'offline' }],
    async listModels(provider) {
      if (provider === 'offline') throw Error('unavailable')
      return (provider === 'p' ? ['slow','fast','unreliable','image','unknown','fails'] : ['fast'])
        .map(id => ({ provider, id, name: id }))
    },
    async resolveModelInfo(provider, id) {
      if (id === 'fails') throw Error('model metadata unavailable')
      const efforts = id === 'slow' ? ['low','high'] : id === 'unknown' ? [] : provider === 'p' ? ['off','low'] : ['none']
      return { provider, id, inputModalities: [id === 'image' ? 'image' : 'text'], reasoning: { efforts: efforts.map(id => ({ id })) } }
    },
    async *stream(request) { requests.push(request); yield { type: 'finish', reason: { kind: 'stop' } } },
  }
  const ctx = { get: name => ({ llm, agentDefaultModel: { currentSelection: () => selected } })[name] }
  return { ctx, selected, requests, llm }
}
const route = { provider: 'p', model: 'fast' }

test('catalog ranks verified first-turn scores, separates providers and never runs inference', async () => {
  const { ctx, requests } = fixture()
  const lines = []
  for (const model of ['fast', 'unreliable']) for (const ms of [800, 200, 600]) {
    const tool = 'sourcing_submit_assessments'
    const common = { kind: 'talent_sourcing', callId: 'task', turn: 1 }
    lines.push(JSON.stringify({ ...common, event: 'browser_agent.model_turn', reasoningEffort: 'off', toolNames: [tool], durationMs: ms, provider: 'p', model }))
    lines.push(JSON.stringify({ ...common, event: model === 'fast' ? 'browser_agent.tool_finished' : 'browser_agent.tool_failed', tool }))
  }
  const c = await fastModelCatalog(ctx, {}, { read: async () => ({ lines }) })
  assert.equal(c.partial, true)
  assert.equal(c.current.effort, 'low')
  assert.deepEqual(c.choices.map(x => [x.provider, x.model, x.effort]), [['p','fast','off'], ['other','fast','none'], ['p','unreliable','off']])
  assert.deepEqual(c.choices[0].sample, { attempts: 3, accepted: 3, medianMs: 600 })
  assert.equal(c.choices[0].recommended, true)
  assert.equal(c.choices[2].sample.accepted, 0)
  assert.equal(c.choices[2].recommended, false)
  const slow = await fastModelCatalog(ctx, {}, { read: async () => ({ lines: lines.map(line => line.replace(/"durationMs":\d+/, '"durationMs":40000')) }) })
  assert.equal(slow.choices.some(c => c.recommended), false)
  assert.equal(requests.length, 0)
})

test('saved selection is position scoped, revalidated and resettable', async () => {
  const { ctx, llm } = fixture()
  const dir = await mkdtemp(join(tmpdir(), 'fast-model-'))
  try {
    const store = new Store(dir, 'local'); await store.init()
    const service = Object.assign(Object.create(Workbench.prototype), { store, hostCtx: ctx, browserAgentConfig: {} })
    assert.equal((await service.sourcingAssessmentModels({})).choices.length, 3)
    const save = fastModel => service.saveSourcingSettings({ jobId: 'sales', settings: { fastModel } })
    for (const model of ['slow','image','unknown','fake','fails']) await assert.rejects(save({ ...route, model }), /暂不可用/)
    await save(route)
    await service.saveSourcingSettings({ jobId: 'sales', settings: { limit: 4 } })
    assert.deepEqual((await readSourcingSettings(store, 'sales')).fastModel, route)
    assert.equal((await readSourcingSettings(store, 'ops')).fastModel, undefined)
    llm.listProviders = () => []
    await assert.rejects(verifyFastModel(ctx, route), /暂不可用/)
    await save(null)
    assert.equal((await readSourcingSettings(store, 'sales')).fastModel, null)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('only fast text assessment uses the selected route with explicit off; default remains untouched', async () => {
  const { ctx, requests, selected } = fixture()
  const signal = new AbortController().signal
  let baseCalls = 0
  const run = await withFastScoring(ctx, undefined, {}, async () => { baseCalls++ }, route, signal)
  const options = { system: 'test', goal: {}, signal, maxTurns: 1, reasoningMode: 'fast', modelPurpose: 'assessment',
    tools: [{ name: 'sourcing_submit_assessments', inputSchema: {}, description: 'test', readOnly: true }] }
  for (const change of [{ reasoningMode: 'deep' }, { modelPurpose: 'navigation' }, { inputImages: [{}] }, { imageAttachments: [{}] }, { tools: [{ name: 'define' }] }]) await run({ ...options, ...change })
  assert.equal(baseCalls, 5)
  await run(options)
  assert.deepEqual(requests.map(r => [r.provider,r.model,r.reasoningEffort]), [['p','fast','off']])
  assert.deepEqual(selected, { provider: 'p', model: 'slow', reasoningEffort: 'high' })
})
