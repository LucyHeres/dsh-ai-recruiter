import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluateSources, partialTierPoints } from '../lib/lib/sourcing/evaluator.js'
import { unsupportedRequirements } from '../lib/lib/sourcing/rubric.js'
import { assessCandidate } from '../lib/lib/sourcing-policy.js'

const criteria = [60, 40].map((weight, i) => ({
  weight, tier: 'core', must: false, id: String(i), label: ['项目交付', '客户维护'][i], quote: ['项目交付', '客户维护'][i],
}))
const text = '参与项目交付和客户维护。'.repeat(20) + '独立交付同等规模项目，负责验收。'
const check = { e: 1, l: 'near', r: '独立负责同规模交付，仅流程不同' }
async function score(min, override = {}) {
  let calls = 0
  const [result] = await evaluateSources(async opts => {
    calls++
    assert.equal(opts.goal.minimumScore, undefined)
    assert.match(opts.system, /rubricVersion=5/)
    assert.doesNotMatch(opts.system, /rubricVersion=4/)
    await opts.tools[0].execute({ candidates: [{ sourceId: opts.goal.candidates[0].sourceId, assessments: [
      { id: '0', s: 'partial', e: 0, l: 'high', r: '参与项目交付', k: 'direct', c: 'high', check, ...override },
      { id: '1', s: 'partial', e: 0, l: 'mid', r: '参与客户维护', k: 'direct', c: 'medium' },
    ] }] })
    return { status: 'completed' }
  }, { keyword: '交付', rubricVersion: 5, criteria }, [{ sourceId: 'sample', name: '测试', text }],
  new AbortController().signal, undefined, 'detail', {}, undefined, 'expected_only', undefined, min)
  assert.equal(calls, 1)
  return assessCandidate(criteria, result.assessments, text, 5).score
}
test('V5 uses only existing call within 1–5 points below configured cutoff, including downgrades', async () => {
  for (const min of [66, 70]) assert.equal(await score(min), 74)
  for (const min of [65, 71]) assert.equal(await score(min), 65)
  assert.equal(await score(66, { check: { ...check, l: 'mid', r: '仅参与部分交付' } }), 50)
})
test('V5 ignores invalid or repeated evidence and requires direct evidence for near', async () => {
  for (const e of [0, 999, null]) assert.equal(await score(66, { check: { ...check, e } }), 65)
  assert.equal(await score(66, { l: 'near', k: 'inferred' }), 65)
  assert.equal(await score(66, { l: 'near', c: 'low' }), 65)
  assert.equal(await score(66, { l: 'near', check: undefined }), 74)
  assert.equal(partialTierPoints(30, 'near'), 27)
})
test('V5 rejects inflated thresholds and responsibility without changing equivalent quantities', () => {
  const quote = '参与交付三年'
  assert.deepEqual(unsupportedRequirements({quote, label:'参与交付3年'}), [])
  assert.deepEqual(unsupportedRequirements({quote, label:'主导交付5年'}), ['5年', '主导'])
})
test('V5 respects hard conflicts and continues an existing split only when supported by evidence', async () => {
  const dims = [30,25,15,10,10,10].map((weight, i) => ({ ...criteria[0], id: String(i), weight }))
  for (const mode of ['split', 'single', 'conflict', 'noEvidence']) {
    let calls = 0
    const all = mode === 'conflict' ? [...dims, { ...criteria[0], id: 'must', tier: 'must', must: true, weight: 0 }] : dims
    const [row] = await evaluateSources(async opts => {
      calls++
      const assessments = opts.goal.criteria.map(({id}) => ({
        id, e: 0, k: 'direct', c: 'high', r: '对应经历',
        s: id === '0' ? 'partial' : ['1','must'].includes(id) ? 'mismatch' : 'match',
        ...(id === '0' ? {l:'high', check: mode === 'noEvidence' ? undefined : check} : {}),
      }))
      await opts.tools[0].execute({candidates:[{sourceId:opts.goal.candidates[0].sourceId, assessments}]})
      return {status:'completed'}
    }, { keyword:'交付', rubricVersion:5, criteria:all }, [{sourceId:'sample',name:'测试',text}],
    new AbortController().signal, undefined, 'detail', {}, undefined, 'expected_only', undefined, 70, undefined, mode !== 'single')
    assert.equal(calls, mode === 'split' ? 2 : 1)
    if (['conflict','noEvidence'].includes(mode)) assert.equal(row.fastCutoff, true)
    else assert.equal(assessCandidate(all, row.assessments, text, 5).score, 72)
  }
})
test('legacy V4 fractional scores are preserved and V5 validates explicit points', () => {
  const rows = [{criterionId:'0',state:'partial',points:46.5,reason:'部分交付',quote:text,evidenceKind:'direct',confidence:'high'}]
  assert.equal(assessCandidate(criteria.slice(0,1), rows, text, 4).score, 78)
  assert.throws(() => assessCandidate(criteria.slice(0,1), rows, text, 5), /POINTS_INVALID/)
})
