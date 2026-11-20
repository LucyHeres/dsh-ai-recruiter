import type { SourcingListAssessment, SourcingListCriterion } from '../../shared/sourcing.js'

export const SALARY_MATCHING_PROMPT = '薪资须区分招聘预算和对候选人薪资的明确限制：普通职位预算10-15K与期望8-13K、9-10K、15-20K均有可协商金额，应通过薪资初筛；期望7-8K低于预算也不构成淘汰理由；期望最低18K而预算最高15K才明确不符。不能要求候选人期望区间完整包含或完整落入职位预算。明确指定当前薪资、最低薪资或严格区间时按原要求判断。月薪、年薪、币种及薪数须可比，不擅自猜测或换算，依据不足用unknown。'

type Salary = { minimum: number; maximum: number; period: 'month' | 'year'; instalments?: number }

/** Only unambiguous cash ranges are resolved by code. Compound packages,
 * currencies and explicit lower-bound/current-pay constraints stay with the
 * source-bound assessor rather than silently changing their meaning. */
function salaryRange(text: string, budget = false): Salary | undefined {
  const normalized = text.normalize('NFKC')
  if (/美元|美金|港币|港元|欧元|英镑|USD|HKD|EUR|GBP|\$|底薪|提成|奖金|股权|时薪|日薪|周薪|不高于|不超过|不低于|以上|以下|至少|至多|左右|面议|可谈|可议/i.test(normalized)) return
  const ranges = [...normalized.matchAll(/(\d+(?:\.\d+)?)\s*([kK千万]?)\s*(?:[-–—~～至]\s*(\d+(?:\.\d+)?)\s*([kK千万]?))?\s*(元)?\s*(?:(?:\/|每)\s*(月|年))?/g)]
    .filter(row => row[2] || row[4] || row[5] || row[6] || budget && Number(row[1]) >= 1000)
  if (ranges.length !== 1) return
  const range = ranges[0]!, unit = range[4] || range[2]
  const factor = (value: string) => /k|千/i.test(value) ? 1000 : value === '万' ? 10000 : 1
  const minimum = Number(range[1]) * factor(range[2] || unit), maximum = Number(range[3] ?? range[1]) * factor(unit)
  if (minimum <= 0 || maximum < minimum) return
  const annual = /年薪|年收入|年度|年包/.test(normalized) || range[6] === '年'
  const monthly = /月薪|月收入/.test(normalized) || range[6] === '月'
  if (annual && monthly) return
  // K is the monthly convention on platform list cards; 万 without a period
  // is ambiguous and must not turn a possible annual package into monthly pay.
  if (!annual && !monthly && unit === '万') return
  const instalments = /(?:[·*×x]|全年)\s*(\d{1,2})\s*薪/.exec(normalized)?.[1]
  return { minimum, maximum, period: annual ? 'year' : 'month', ...(instalments ? { instalments: Number(instalments) } : {}) }
}

export function resolveSalaryAssessment(criterion: SourcingListCriterion, assessment: SourcingListAssessment, text: string): SourcingListAssessment {
  if (criterion.field !== 'salary' || /当前|现薪|现有|最低|至少|不低于|不少于|以上|以下|高于|低于|严格|必须|完全|范围内|区间内/.test(criterion.requirement + criterion.quote)) return assessment
  const budget = salaryRange(criterion.requirement, true)
  if (!budget) return assessment
  // A labeled expectation is independent of the candidate's current pay.
  const expectation = /(?:期望|期待|意向)(?:薪资|工资|月薪|年薪|收入)\s*[：:]?\s*([^\n；;。]{0,100})/.exec(text)?.[0]
  const source = expectation ?? (!/当前|目前|现薪|现有薪资|历史薪资/.test(text) && /期望|期待|意向|薪资|薪酬/.test(text) ? text : '')
  const expected = salaryRange(source)
  if (!expected) return assessment
  if (budget.period !== expected.period) return { field: 'salary', state: 'unknown', quote: '', reason: '职位预算与期望薪资的月薪/年薪周期不同，尚无法直接比较' }
  if (budget.instalments && expected.instalments && budget.instalments !== expected.instalments) return { field: 'salary', state: 'unknown', quote: '', reason: '职位预算与期望薪资的薪数不同，尚需核实总薪酬' }
  // Reject only a minimum expectation above the available budget. A lower
  // expectation does not make someone unaffordable, and endpoint overlap counts.
  return { field: 'salary', state: expected.minimum <= budget.maximum ? 'match' : 'mismatch',
    quote: source, reason: expected.minimum <= budget.maximum ? '期望薪资与职位预算有可协商金额，或期望低于预算' : '期望薪资下限高于职位预算上限' }
}
