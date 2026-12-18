import type { SourcingRequirements, SourcingPosition, SourcingJob, SourcingCriterion } from '../../shared/sourcing.js'
import { SOURCING_RUBRIC_VERSION } from '../../shared/sourcing-score.js'
import { normalized } from '../page-actions.js'
import { hash, type Store } from '../store.js'
import { sourcingSource, validateCriteria, validateSupplementCoverage } from '../sourcing-policy.js'
import { fixedSourcingFields, withFixedListCriteria } from './requirement-policy.js'
import { validateListCriteria } from './list-screening.js'
import { deriveSourcingSearchFilters } from '../sourcing-search.js'

// The structured filters are appended to description by the position reader.
// They must not cause unrelated capability weights to be regenerated.
export function rubricKey(position: SourcingPosition, supplement: string) {
  const text = position.jobDescription?.text ?? position.description
  return 'criteria-' + hash({ version: SOURCING_RUBRIC_VERSION, id: position.id, name: normalized(position.name),
    text: normalized(text), supplement: supplement.trim() })
}

type CachedRubric = {
  fixed: ReturnType<typeof fixedSourcingFields>
  salary?: string
  requirements: SourcingRequirements
}

// Keep separate actions separate even if the model copied a whole workflow
// into a single label. Never split alternatives or infer duties from a title.
const stages = [
  /客户开发|开发客户|拓客/, /商务谈判|合同谈判/, /签约|签单|签订合同|合同签订/, /回款|收款/,
]
export function validateIndependentCriteria(criteria: SourcingCriterion[]) {
  const labels = new Set<string>()
  for (const item of criteria) {
    if (item.tier !== 'core') continue
    const label = normalized(item.label)
    if (labels.has(label)) throw new Error('SOURCING_RUBRIC_INVALID: 同一核心能力不可重复计分，请合并重复项并保持核心总权重100')
    labels.add(label)
    if (/或|任选|任一|其中之一/.test(label)) continue
    if (/(?:年限|工龄).*(?:行业|产品|领域)|(?:行业|产品|领域)经验.*(?:年限|工龄)/.test(label))
      throw new Error(`SOURCING_RUBRIC_INVALID: “${label}”请分开评价相关年限和业务经验，总工龄只作基础条件核验`)
    const matched = stages.filter(stage => stage.test(item.quote) && (stage.test(label) || /销售闭环|销售全流程/.test(label)))
    if (matched.length > 1) throw new Error(`SOURCING_RUBRIC_INVALID: “${label}”捆绑独立职责，请把${matched.map(stage => item.quote.match(stage)![0]).join('、')}分别列为单项，在原权重内分配，核心合计100。同一原文可以重复引用。`)
  }
}

function resolved(job: SourcingJob, prior: SourcingRequirements): SourcingRequirements {
  const position = job.position!, source = sourcingSource(position, job.supplement)
  const listCriteria = withFixedListCriteria(position, job.supplement, prior.listCriteria ?? [])
  const requirements: SourcingRequirements = { ...prior, rubricVersion: SOURCING_RUBRIC_VERSION,
    basicFilters: job.searchFilters ?? deriveSourcingSearchFilters(position, job.supplement), listCriteria }
  validateCriteria(requirements.criteria, source)
  validateIndependentCriteria(requirements.criteria)
  const scored = new Set<string>()
  for (const { id, tier, guide, label } of requirements.criteria) {
    if (!tier) throw new Error('SOURCING_RUBRIC_INVALID: 必须明确分层')
    if (tier !== 'core' && tier !== 'bonus') {
      if (guide) throw new Error(`SOURCING_RUBRIC_INVALID: ${id} 不计分，请省略guide`)
      continue
    }
    const key = normalized(label).toLowerCase().replace(/\s/g, '')
    if (scored.has(key)) throw new Error('SOURCING_RUBRIC_INVALID: 核心能力与加分项不能重复计分')
    scored.add(key)
    const anchors = [guide?.full, guide?.half, guide?.zero].map(value => normalized(value ?? ''))
    if (anchors.some(value => value.length < 2 || /性别|年龄|婚育|婚姻|民族|宗教|照片|颜值|星座/.test(value)) || new Set(anchors).size !== 3)
      throw new Error(`SOURCING_RUBRIC_INVALID: ${id} 须提供不同的岗位能力评分依据 guide.full、half、zero`)
  }
  validateListCriteria(listCriteria, source)
  validateSupplementCoverage(requirements, job.supplement)
  if (!normalized(source).toLowerCase().includes(normalized(requirements.keyword).toLowerCase())) throw new Error('搜索关键词必须出自职位名称或要求')
  return requirements
}

async function cachedRubric(store: Store, job: SourcingJob) {
  const cached = await store.find<CachedRubric>(rubricKey(job.position!, job.supplement))
  if (cached?.requirements?.rubricVersion !== SOURCING_RUBRIC_VERSION) return
  const source = normalized(sourcingSource(job.position!, job.supplement))
  if (cached.requirements.criteria.some(item => !source.includes(normalized(item.quote)))) return
  return cached
}

export async function reuseRubric(store: Store, job: SourcingJob) {
  const cached = await cachedRubric(store, job)
  if (!cached) return
  const fixed = fixedSourcingFields(job.position!)
  // Removing a fixed filter can uncover a previously overridden JD condition.
  // Re-extract the list in that case. The host still pins the cached weights.
  if (cached.salary !== job.position!.basicRequirements?.salary ||
      (Object.keys(fixed) as (keyof typeof fixed)[]).some(field => cached.fixed[field] && !fixed[field])) return
  try { return resolved(job, cached.requirements) } catch { return }
}

export async function defineRubric(store: Store, job: SourcingJob, input: SourcingRequirements) {
  const position = job.position!
  const prior = (await cachedRubric(store, job))?.requirements
  const requirements = resolved(job, prior ? { ...input, criteria: prior.criteria, supplementCoverage: prior.supplementCoverage } : input)
  const cache: CachedRubric = { fixed: fixedSourcingFields(position), salary: position.basicRequirements?.salary, requirements }
  await store.put(rubricKey(position, job.supplement), cache)
  return requirements
}
