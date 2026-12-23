import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyCounters, TokenUsageTracker, readTokenUsageMap } from '../lib/lib/token-usage.js'

test('all-zero usage is missing while partial and cache-only counts are retained', async () => {
  let saved
  const tracker = new TokenUsageTracker({ find: async () => null, put: async (_, row) => { saved = row } })
  const base = { taskId: 'run', model: 'deepseek-flash', module: 'browser_agent' }
  tracker.record({ ...base, inputTokens: 0, outputTokens: 0 })
  tracker.record(base)
  tracker.record({ ...base, cacheReadTokens: 42 })
  tracker.record({ ...base, outputTokens: 5, reasoningTokens: 2 })
  await tracker.flush()
  assert.equal(saved.missingUsageTurns, 2)
  assert.equal(saved.byModel[base.model].missingUsageTurns, 2)
  assert.deepEqual(saved.byModule.browser_agent, { totalTokens: 47, turns: 4, missingUsageTurns: 2 })
})

test('historical zero counters are treated as unknown in task records and dashboard', async () => {
  const counters = { ...emptyCounters(), turns: 8 }
  const old = { ...counters, taskId: 'run', byModel: { flash: counters },
    byModule: { browser_agent: { totalTokens: 0, turns: 8, missingUsageTurns: 0 } } }
  const store = { find: async () => structuredClone(old), list: async () => [structuredClone(old)] }
  const [task] = await new TokenUsageTracker(store).withUsage([{ id: 'run' }])
  assert.equal(task.tokenUsage.missingUsageTurns, 8)
  const row = (await readTokenUsageMap(store)).get('run')
  for (const stats of [row, row.byModel.flash, row.byModule.browser_agent]) {
    assert.equal(stats.missingUsageTurns, 8)
  }
})
