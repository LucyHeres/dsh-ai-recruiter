import { SOURCING_RUBRIC_VERSION } from '../../shared/sourcing-score.js'
import { recruitmentMatchingSkill } from '../browser-skill.js'
import type { SourcingPosition } from '../../shared/sourcing.js'
import { fixedSourcingFields } from './requirement-policy.js'
import { deriveSourcingSearchFilters } from '../sourcing-search.js'

// Both isolated calls consume the packaged source; loading the main chat skill
// alone cannot make these instructions visible to the assessment model.
export const matchingInstructions = () => recruitmentMatchingSkill().content
// V4 and V5 use the frozen criteria. Omit rubric authoring and legacy grading instructions.
export function assessmentInstructions(version: number | undefined) {
  const skill = matchingInstructions()
  if (version !== 4 && version !== 5) return skill
  const start = skill.indexOf('## 提炼职位要求'), end = skill.indexOf('## 评估候选人')
  if (start < 0 || end <= start) return skill
  return skill.slice(0, start) + '沿用已确定的评分细则。补充要求优先于固定字段，固定字段优先于 JD。不要从 quote 恢复已被覆盖的门槛。\n'
    + skill.slice(end).replace(/^rubricVersion=(\d+) .*$/gm, (line, v) => Number(v) === version ? line : '')
}
export const supplementParts = (supplement: string) => supplement.split(/[\n；;。]+/).map(part => part.trim()).filter(Boolean)
export const requirementsGoal = (position: unknown, supplement: string, existingRequirements?: unknown) => ({
  rubricVersion: SOURCING_RUBRIC_VERSION, position, supplement, currentDate: new Date().toISOString().slice(0, 10), supplementParts: supplementParts(supplement), existingRequirements,
  requirementPriority: ['explicit_supplement', 'fixed_fields', 'jd'],
  ...(position && typeof position === 'object' ? { fixedFields: fixedSourcingFields(position as SourcingPosition),
    authoritativeBasicFilters: deriveSourcingSearchFilters(position as SourcingPosition, supplement) } : {}),
})
