import type { SourcingRequirements, SourcingPosition, SourcingJob, SourcingCriterion } from '../../shared/sourcing.js'
import { SOURCING_RUBRIC_VERSION } from '../../shared/sourcing-score.js'
import { normalized } from '../page-actions.js'
import { hash, type Store } from '../store.js'
import { sourcingSource, validateCriteria, validateSupplementCoverage } from '../sourcing-policy.js'
import { fixedSourcingFields, withFixedListCriteria } from './requirement-policy.js'
import { validateListCriteria } from './list-screening.js'
import { deriveSourcingSearchFilters } from '../sourcing-search.js'

// Bump when rubric authoring guidance changes materially so cached rubrics regenerate cleanly.
const RUBRIC_POLICY_VERSION = 2

// The structured filters are appended to description by the position reader.
// They must not cause unrelated capability weights to be regenerated.
export function rubricKey(position: SourcingPosition, supplement: string) {
  const text = position.jobDescription?.text ?? position.description
  return 'criteria-' + hash({ version: SOURCING_RUBRIC_VERSION, policyVersion: RUBRIC_POLICY_VERSION, id: position.id, name: normalized(position.name),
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
export function collectIndependentCriteriaErrors(criteria: SourcingCriterion[]): string[] {
  const errors: string[] = []
  const labels = new Set<string>()
  for (const item of criteria) {
    if (item.tier !== 'core') continue
    const label = normalized(item.label)
    if (labels.has(label)) {
      errors.push(`“${label}”同一核心能力不可重复计分，请合并重复项并保持核心总权重100`)
      continue
    }
    labels.add(label)
    if (/或|任选|任一|其中之一/.test(label)) continue
    if (/(?:年限|工龄).*(?:行业|产品|领域)|(?:行业|产品|领域)经验.*(?:年限|工龄)/.test(label)) {
      errors.push(`“${label}”请分开评价相关年限和业务经验，总工龄只作基础条件核验`)
    }
    const matched = stages.filter(stage => stage.test(item.quote) && (stage.test(label) || /销售闭环|销售全流程/.test(label)))
    if (matched.length > 1) {
      errors.push(`“${label}”捆绑独立职责，请把${matched.map(stage => item.quote.match(stage)![0]).join('、')}分别列为单项，在原权重内分配，核心合计100。同一原文可以重复引用。`)
    }
  }
  return errors
}

export function validateIndependentCriteria(criteria: SourcingCriterion[]) {
  const errors = collectIndependentCriteriaErrors(criteria)
  if (errors.length) throw new Error(`SOURCING_RUBRIC_INVALID: ${errors.join('；')}`)
}

// Compare each condition with its own cited requirement, not unrelated numbers elsewhere in the JD.
export function unsupportedRequirements(item: SourcingCriterion): string[] {
  const normalize = (s: string) => normalized(s.normalize('NFKC')).replace(/\s+/g, '').toLowerCase()
  const source = normalize(item.quote)
  const conditions = [item.label, item.guide?.full, item.guide?.half].filter(Boolean).join('；')
  const quantities = /(?:\d+(?:\.\d+)?|[一二三四五六七八九十百千]+)(?:[-~至到](?:\d+|[一二三四五六七八九十百千]+))?(?:万|亿|千|百)?(?:年|个月|人|家|名|项|次|个|元|%|倍|单|万|亿)/g
  const digit = (v: string) => '零一二三四五六七八九'.indexOf(v)
  const limits = (s: string) => (normalize(s).match(quantities) ?? []).map(value =>
    value.replace(/[一二三四五六七八九十]+/g, n => {
      const [a, b] = n.split('十')
      if (b === undefined) return n.length === 1 ? String(digit(n)) : n
      return String((a ? digit(a) : 1) * 10 + (b ? digit(b) : 0))
    })).filter(value => !/^1[个项次]$/.test(value))
  const allowed = new Set(limits(source))
  const extra = limits(conditions).filter(v => !allowed.has(v))
  for (const word of ['主导', '独立负责', '精通']) {
    if ([item.label, item.guide?.full].join('；').replace(/(?:不要求|无须|无需|未)(主导|独立负责|精通)/g, '').includes(word) && !source.includes(word)) extra.push(word)
  }
  return [...new Set(extra)]
}

function resolved(job: SourcingJob, prior: SourcingRequirements): SourcingRequirements {
  const position = job.position!, source = sourcingSource(position, job.supplement)
  const listCriteria = withFixedListCriteria(position, job.supplement, prior.listCriteria ?? [])
  const requirements: SourcingRequirements = { ...prior, rubricVersion: SOURCING_RUBRIC_VERSION,
    basicFilters: job.searchFilters ?? deriveSourcingSearchFilters(position, job.supplement), listCriteria }
  const rubricErrors: string[] = []
  try { validateCriteria(requirements.criteria, source) }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!message.startsWith('SOURCING_RUBRIC_INVALID:')) throw error
    rubricErrors.push(message.replace(/^SOURCING_RUBRIC_INVALID:\s*/, ''))
  }
  rubricErrors.push(...collectIndependentCriteriaErrors(requirements.criteria))
  const scored = new Set<string>()
  const normalizedCriteria: SourcingCriterion[] = []
  for (const criterion of requirements.criteria) {
    const { id, tier, guide, label } = criterion
    const extra = unsupportedRequirements(criterion)
    if (extra.length) rubricErrors.push(`${id} 引文未支持「${extra.join('、')}」，请删除额外限制或引用明确要求`)
    if (!tier) { rubricErrors.push(`${id} 必须明确分层`); normalizedCriteria.push(criterion); continue }
    if (tier !== 'core' && tier !== 'bonus') {
      const { guide: _ignored, ...rest } = criterion
      normalizedCriteria.push(rest)
      continue
    }
    normalizedCriteria.push(criterion)
    const key = normalized(label).toLowerCase().replace(/\s/g, '')
    if (scored.has(key)) rubricErrors.push(`${id} 核心能力与加分项不能重复计分`)
    scored.add(key)
    const anchors = [guide?.full, guide?.half, guide?.zero].map(value => normalized(value ?? ''))
    if (anchors.some(value => value.length < 2 || /性别|年龄|婚育|婚姻|民族|宗教|照片|颜值|星座/.test(value)) || new Set(anchors).size !== 3) {
      rubricErrors.push(`${id} 须提供不同的岗位能力评分依据 guide.full、half、zero`)
    }
  }
  if (!normalized(source).toLowerCase().includes(normalized(requirements.keyword).toLowerCase())) {
    rubricErrors.push('搜索关键词必须出自职位名称或要求')
  }
  if (rubricErrors.length) throw new Error(`SOURCING_RUBRIC_INVALID: ${rubricErrors.join('；')}`)
  const cleanedRequirements: SourcingRequirements = { ...requirements, criteria: normalizedCriteria }
  validateListCriteria(listCriteria, source)
  validateSupplementCoverage(cleanedRequirements, job.supplement)
  return cleanedRequirements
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
