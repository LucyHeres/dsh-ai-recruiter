import type { CandidateHistorySummary, CandidateListProfile } from '../../../shared/sourcing.js'

const date = '(?:19|20)\\d{2}(?:[./年-]\\d{1,2}月?)?'
const periodSource = `(${date})\\s*[-~～至到—–]\\s*(${date}|至今|现在)(?:\\s*[（(][^）)]{1,20}[）)])?`
const periodPattern = new RegExp(periodSource)
const clean = (text: string) => text.replace(/^[•·●\s]+/, '').replace(/\s+/g, ' ').trim()
const school = /(?:大学|学院|学校|中学)(?:[（(][^）)]{1,20}[）)])?$/
const periodText = (match: RegExpMatchArray) => `${match[1]} - ${match[2]}`
const append = (rows: CandidateHistorySummary[], row: CandidateHistorySummary) => {
  if (!rows.some(old => old.organization === row.organization && old.period === row.period)) rows.push(row)
}

function parseCardHistory(text: string): Pick<CandidateListProfile, 'work' | 'education'> {
  const rows: Pick<CandidateListProfile, 'work' | 'education'> = { work: [], education: [] }
  const source = text.slice(0, 30000).replace(/\s+/g, ' ')
  const periods = [...source.matchAll(new RegExp(periodSource, 'g'))]
  for (let index = 0; index < periods.length; index++) {
    const period = periods[index]!
    const body = source.slice(period.index! + period[0].length, periods[index + 1]?.index ?? source.length)
      .replace(/\s+(?:立即Hi聊|立即HI聊|回复|合适|不合适|技能&经验|优势|985|211|双一流|QS前\d+)(?:\s|$)[\s\S]*$/, '').trim()
    const parts = body.split(/\s*[•·|｜]\s*/).map(clean).filter(Boolean)
    const organization = parts[0]
    if (!organization || organization.length > 90 || /[:：。；]/.test(organization)) continue
    const description = parts.slice(1).join(' / ')
    const row: CandidateHistorySummary = {
      organization,
      ...(description && description.length <= 100 ? { description } : {}),
      period: periodText(period),
    }
    const kind = school.test(organization) ? 'education' : 'work'
    append(rows[kind], row)
  }
  return rows
}

function parseExpectation(text: string): CandidateListProfile['expectation'] {
  const match = text.slice(0, 30000).match(/求职意向\s*[:：]\s*([^\n\r]+)/)
  if (!match) return undefined
  const raw = clean(match[1]!)
    .replace(/（距离:[^）]+）/g, '')
    .replace(/\d+(?:\.\d+)?\s*[-~～]\s*\d+(?:\.\d+)?\s*[万千kKwW].*$/, '')
    .trim()
  const parts = raw.split(/\s+/).filter(Boolean)
  if (parts.length >= 2 && parts[0]!.length <= 40 && parts[1]!.length <= 60) {
    return { city: parts[0]!, role: parts[1]! }
  }
  return undefined
}

/** 51job 卡片与简历详情的结构化摘要提取。 */
export function job51ListProfile(resumeText: string, listText: string): Pick<CandidateListProfile, 'work' | 'education' | 'expectation'> {
  const card = parseCardHistory(listText)
  const resume = parseCardHistory(resumeText)
  const expectation = parseExpectation(listText) ?? parseExpectation(resumeText)
  return {
    ...(expectation ? { expectation } : {}),
    work: (card.work.length ? card.work : resume.work).slice(0, 2),
    education: (card.education.length ? card.education : resume.education).slice(0, 2),
  }
}
