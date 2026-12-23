import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../lib/lib/store.js'
import { SourcingAgent } from '../lib/lib/sourcing-agent.js'
import { defineRubric, rubricKey, validateIndependentCriteria } from '../lib/lib/sourcing/rubric.js'
import { evaluateSources } from '../lib/lib/sourcing/evaluator.js'
import { assessCandidate } from '../lib/lib/sourcing-policy.js'
import { sourcingCandidateQualified } from '../lib/shared/sourcing-score.js'
import { withSourcingJobDescription } from '../lib/shared/sourcing-settings.js'

const quote = '客户开发、商务谈判、合同签订、回款'
const text = '岗位职责：' + quote + '。企业软件销售经验。'
const criteria = ['客户开发','商务谈判','合同签订','回款','企业软件销售经验'].map((label,i) =>
  ({ label, guide:{full:'独立完成'+label,half:'协助'+label,zero:'明确未参与'+label}, id: 'c'+i, tier:'core', must:false, weight:[15,15,15,15,40][i], quote:i < 4 ? quote : label }))
const input = { keyword:'销售', criteria, listCriteria:[], supplementCoverage:[] }
const position = { id:'sales', name:'销售经理', platforms:['boss','job51','liepin'], city:'北京',
  basicRequirements:{ city:'北京', experience:'1–3年' }, description:text }
const sample = { criterionId:'c4', state:'partial', evidenceKind:'direct', confidence:'high', quote:'软件销售', reason:'仅负责部分产品' }

test('stable skills across channels and changed filters, with current list gates and full identity for duplicates', async t => {
  const dir = await mkdtemp(join(tmpdir(),'rubric-'))
  t.after(() => rm(dir,{ recursive:true,force:true }))
  const store = new Store(dir,'demo')
  async function prepare(p, platform, jd=text, supplement='') {
    const agent = new SourcingAgent(store,null,null,null,null,async()=>p)
    const job = agent.create({id:randomUUID(), jobId:p.id, platforms:[platform], limit:5, confirmed:true, jobDescription:jd, supplement})
    await agent.prepare(job,new AbortController().signal)
    return job
  }
  const first = await prepare(position,'boss')
  assert.equal(first.requirements, undefined)
  const saved = await defineRubric(store,first,input)
  assert.equal(saved.rubricVersion,5)
  const updated = { ...position, city:'上海', basicRequirements:{ city:'上海', experience:'3–5年', education:'本科' } }
  for (const platform of position.platforms) {
    const next = await prepare(updated,platform)
    assert.deepEqual(next.requirements.criteria,criteria)
    assert.notEqual(next.requirementVersion,first.requirementVersion)
    assert.deepEqual(next.requirements.basicFilters,next.searchFilters)
    assert.deepEqual(next.requirements.listCriteria.map(c=>c.requirement),['上海','3–5年','本科及以上'])
  }
  assert.equal((await prepare(updated,'boss',text+'新增售前咨询职责')).requirements,undefined)
  assert.equal((await prepare(updated,'boss',text,'优先有实施经验')).requirements,undefined)
  assert.notEqual(rubricKey(first.position,''),rubricKey({...first.position,id:'other'},''))
  assert.equal(rubricKey(first.position,''),rubricKey(withSourcingJobDescription(updated,text),''))
  // Removing fixed filters requires fresh list extraction, never old hard filters or new weights.
  const removed = await prepare({...position, city:'', basicRequirements:{}},'boss')
  assert.equal(removed.requirements,undefined)
  const refreshed = await defineRubric(store,removed,{...input,criteria:[{...criteria[0],weight:100}]})
  assert.deepEqual(refreshed.listCriteria,[])
  assert.deepEqual(refreshed.criteria,criteria)
})

test('independent responsibilities may share quotes, alternatives are not multiple mandatory skills',()=>{
  const combined = label=>[{...criteria[0],label,weight:100}]
  assert.throws(()=>validateIndependentCriteria(combined('独立完成客户开发到合同签订、回款的销售闭环能力')),/分别列为单项/)
  assert.throws(()=>validateIndependentCriteria([criteria[0],criteria[0]]),/重复计分/)
  assert.throws(()=>validateIndependentCriteria(combined('To B 软件销售从业年限与行业经验（OA/ERP/CRM/EHR等）')),/分开评价/)
  validateIndependentCriteria(criteria)
  validateIndependentCriteria(combined('客户开发或商务谈判经验'))
  validateIndependentCriteria(combined('企业软件（OA/ERP/CRM/EHR等）销售经验'))
})

test('partial credit depends on supported extent, not confidence alone, and preserves prior results',()=>{
  const score = (partial, v=3) => assessCandidate(criteria,criteria.map(c=>c.id==='c4' ? {...sample,...partial} :
    {criterionId:c.id,state:'match',quote,reason:'已证实'}),quote+' 软件销售',v)
  for (const [level,expected] of [['limited',70],['moderate',80],['substantial',90],[undefined,80]]) {
    const result = score({partialLevel:level})
    assert.equal(result.score,expected)
    assert.equal(result.scoring.version,3)
    assert.equal(sourcingCandidateQualified(result,80),expected>=80)
    assert.equal(score({partialLevel:level},2).score,80)
  }
  assert.equal(score({partialLevel:'substantial',evidenceKind:'inferred'}).score,80)
  assert.equal(score({partialLevel:'substantial',confidence:'low'}).score,80)
  assert.equal(score({partialLevel:'substantial',state:'mismatch'}).score,60)
  const unknown=score({state:'unknown',quote:''})
  assert.equal(unknown.coverage,60)
  assert.equal(sourcingCandidateQualified(unknown,80),false)
  assert.throws(()=>score({partialLevel:'substantial',quote:'伪造'}),/EVIDENCE_MISSING/)
})

test('splitting a workflow preserves verified stages and does not infer collections from signing',()=>{
  const rows = criteria.map((c,i)=>({criterionId:c.id,state:i===3?'unknown':'match',quote:i===3?'':c.label,reason:'分项核验'}))
  const result=assessCandidate(criteria,rows,'客户开发、商务谈判、合同签订、企业软件销售经验',3)
  assert.equal(result.coverage,85)
  assert.equal(result.score,100)
  const must={...criteria[3],tier:'must',weight:0,must:true}
  const hard=assessCandidate([...criteria.filter(c=>c.id!=='c3').map(c=>c.id==='c4'?{...c,weight:55}:c),must],rows,text,3)
  assert.equal(sourcingCandidateQualified(hard,80),false)
})

test('isolated evaluator accepts only named levels, validates excerpts and caps indirect matches', async()=>{
  const [judgement]=await evaluateSources(async opts=>{
    assert.match(opts.system,/partialLevel/)
    const submit=level=>opts.tools[0].execute({candidates:[{sourceId:'one',assessments:criteria.map((c,i)=>({
      criterionId:c.id,reason:'负责部分产品',evidenceId:0,confidence:'high',evidenceKind:i===3?'inferred':'direct',
      state:i===3?'match':'partial',partialLevel:level}))}]})
    await assert.rejects(submit('100%'))
    await submit('substantial')
    return {status:'completed',message:'done'}
  },{...input,rubricVersion:3},[{sourceId:'one',name:'测试',text}],new AbortController().signal)
  assert.equal(judgement.assessments[4].partialLevel,'substantial')
  assert.equal(judgement.assessments[3].state,'partial')
  assert.equal(judgement.assessments[3].partialLevel,undefined)
  assert.equal(assessCandidate(criteria,judgement.assessments,text,3).score,71)
})

test('v4 fixes distinct anchors before looking at resumes and rejects duplicate credit',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'guides-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const store=new Store(dir,'demo')
  const define=rows=>defineRubric(store,{position,supplement:''},{...input,criteria:rows})
  for(const guide of [undefined,{full:'独立成交',half:'独立成交',zero:'明确无关'}]){
    await assert.rejects(define([{...criteria[0],guide},...criteria.slice(1)]),/guide/)
  }
  await assert.rejects(define([...criteria,{...criteria[0],id:'extra',tier:'bonus',weight:5}]),/重复计分/)
})

test('v4 isolated assessment accepts 27/40 and fractional bonuses, rejects invalid points and evidence',async()=>{
  const rows=[...criteria,{...criteria[0],id:'extra',label:'新增业务',tier:'bonus',weight:5}]
  const [result]=await evaluateSources(async opts=>{
    assert.deepEqual(opts.goal.criteria[4].guide,criteria[4].guide)
    assert.doesNotMatch(opts.system,/## 提炼职位要求|rubricVersion=3 时/)
    assert.match(opts.system,/rubricVersion=4 时/)
    assert.equal(opts.goal.supplementCoverage,undefined)
    assert.deepEqual(opts.goal.criteria,rows)
    const submit=patch=>opts.tools[0].execute({candidates:[{sourceId:'one',assessments:rows.map((c,i)=>({
      criterionId:c.id,reason:'已参与软件销售，未独立负责',evidenceId:0,confidence:'high',evidenceKind:'direct',
      state:i<4?'match':'partial',...(i===4?{points:27,...patch}:i===5?{points:2.5}:{})}))}]})
    for(const patch of [{points:undefined},{points:0},{points:40},{points:41},{points:27.1},{state:'unknown'},
      {state:'mismatch'},{state:'match'},{state:'match',points:40,evidenceKind:'inferred'},{partialLevel:'limited'},
      {reason:' '},{evidenceId:99}]){
      await assert.rejects(submit(patch),/POINTS_INVALID|EVIDENCE_MISSING/)
    }
    await submit({})
    return {status:'completed',message:'done'}
  },{...input,criteria:rows,rubricVersion:4},[{sourceId:'one',name:'测试',text}],new AbortController().signal)
  const scored=assessCandidate(rows,result.assessments,text,4)
  assert.equal(scored.scoring.baseScore,87)
  assert.equal(scored.scoring.bonusScore,2.5)
  assert.equal(scored.score,90)
  const unknown={...result.assessments[4],state:'unknown',points:undefined,quote:''}
  const sparse=assessCandidate(criteria,[...result.assessments.slice(0,4),unknown],text,4)
  assert.equal(sparse.coverage,60)
  assert.equal(sourcingCandidateQualified(sparse,80),false)
  const must={...criteria[0],tier:'must',id:'gate',must:true,weight:0}
  const gated=assessCandidate([...rows,must],[...result.assessments,{...unknown,criterionId:'gate'}],text,4)
  assert.equal(sourcingCandidateQualified(gated,80),false)
})

test('v4 compact model output restores criterion IDs, evidence, confidence and identical points', async () => {
  const [result] = await evaluateSources(async opts => {
    const assessments = criteria.map((c, i) => ({ id: c.id, s: i === 4 ? 'partial' : 'match',
      e: 0, r: '有销售经验，缺独立签单', k: 'direct', c: 'high', ...(i === 4 ? { p: 27 } : {}) }))
    const submit = rows => opts.tools[0].execute({ candidates: [{ sourceId: 'a', assessments: rows }] })
    await assert.rejects(submit([{ ...assessments[0], e: 99 }, ...assessments.slice(1)]), /EVIDENCE_MISSING/)
    await assert.rejects(submit(assessments.slice(1)))
    await submit(assessments.reverse())
    return { status: 'completed', message: 'ok' }
  }, { ...input, rubricVersion: 4 }, [{ sourceId: 'a', name: '甲', text }], new AbortController().signal)
  assert.equal(assessCandidate(criteria, result.assessments, text, 4).score, 87)
  assert.equal(result.assessments[0].quote, text)
  assert.equal(result.assessments[0].confidence, 'high')
})

test('validateCriteria allows trailing preference clause in core quote and aggregates rubric errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rubric-agg-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new Store(dir, 'demo')
  const javaDesc = '扎实 Java 基础，熟悉面向对象、集合、多线程、IO、JVM 基础原理，理解 GC、类加载机制优先；人力资源行业背景加分'
  const javaPos = { id: 'java-1', name: 'Java开发', city: '武汉市', description: javaDesc, basicRequirements: { city: '武汉市', experience: '3-5年', education: '本科' } }
  const ok = await defineRubric(store, { position: javaPos, supplement: '' }, {
    keyword: 'Java',
    listCriteria: [],
    supplementCoverage: [],
    criteria: [
      { id: 'java', label: 'Java 基础与 JVM 原理', quote: '扎实 Java 基础，熟悉面向对象、集合、多线程、IO、JVM 基础原理，理解 GC、类加载机制优先', tier: 'core', must: false, weight: 100, guide: { full: '深入掌握 Java 核心与 JVM', half: '了解基础语法', zero: '无 Java 经验' } },
      { id: 'hr', label: '人力资源行业背景', quote: '人力资源行业背景加分', tier: 'bonus', must: false, weight: 5, guide: { full: '有人力资源行业经验', half: '接触过相关客户', zero: '无相关经验' } },
      { id: 'verify1', label: '沟通能力', quote: '扎实 Java 基础', tier: 'verify', must: false, weight: 0, guide: { full: '好', half: '中', zero: '差' } },
    ],
  })
  assert.equal(ok.criteria.length, 3)
  assert.equal(ok.criteria.find(c => c.id === 'verify1')?.guide, undefined)
  await assert.rejects(
    defineRubric(store, { position: { ...javaPos, id: 'java-2' }, supplement: '' }, {
      keyword: '不存在关键词',
      listCriteria: [],
      supplementCoverage: [],
      criteria: [
        { id: 'java', label: 'Java 基础与 JVM 原理', quote: '扎实 Java 基础，熟悉面向对象、集合、多线程、IO、JVM 基础原理，理解 GC、类加载机制优先', tier: 'core', must: false, weight: 80, guide: { full: '深入掌握 Java 核心与 JVM', half: '了解基础语法', zero: '无 Java 经验' } },
        { id: 'hr', label: '人力资源行业背景', quote: '人力资源行业背景加分', tier: 'core', must: false, weight: 10, guide: { full: '有人力资源行业经验', half: '接触过相关客户', zero: '无相关经验' } },
      ],
    }),
    err => {
      assert.match(err.message, /SOURCING_RUBRIC_INVALID/)
      assert.match(err.message, /当前90/)
      assert.match(err.message, /hr 明确优先或加分/)
      assert.match(err.message, /搜索关键词必须出自职位名称或要求/)
      return true
    },
  )
})
