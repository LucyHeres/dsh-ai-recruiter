import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LiveList } from '../lib/lib/live-list.js'

const id = row => row.id
const version = row => String(row.revision)
const rows = names => [...names].map(id => ({ id, ref: Symbol(id) }))

test('uses current order across reorder, disappearance and new arrivals using only current refs', () => {
  const list = new LiveList(id)
  const [first] = list.observe(rows('ABC'))
  list.done(first)
  assert.deepEqual(list.observe(rows('DCA')).map(id), ['D','C'])
  const latest = rows('DCBA')
  assert.deepEqual(list.observe(latest), latest.slice(0,3))
  assert.equal(new LiveList(id).observe([first]).length, 1)
})

test('rebind requires one current match and never replays an error or cancellation', async () => {
  const list = new LiveList(id, version)
  const controller = new AbortController()
  const target = { id: 'a', revision: 1 }
  let reads = 0
  const current = { ...target, ref: 'new' }
  assert.equal(await list.rebind(target, async () => ++reads === 1 ? [] : [current], controller.signal), current)
  assert.equal(await list.rebind(target, async () => [target,current], controller.signal), undefined)
  assert.equal(await list.rebind(target, async () => [{ ...current, revision: 2 }], controller.signal), undefined)
  await assert.rejects(list.rebind(target, async () => { reads++; throw Error('login') }, controller.signal), /login/)
  assert.equal(reads, 3)
  controller.abort()
  await assert.rejects(list.rebind(target, async () => { reads++; return [] }, controller.signal), { name: 'AbortError' })
  assert.equal(reads, 3)
})

test('a changed message is eligible while repeated results are ignored', () => {
  const list = new LiveList(id, version)
  const a = { id: 'A', revision: 1 }, updated = { ...a, revision: 2 }
  list.done(a)
  assert.deepEqual(list.observe([updated, a, updated]), [updated])
  list.done(updated)
  assert.deepEqual(list.observe([a, updated]), [])
})
