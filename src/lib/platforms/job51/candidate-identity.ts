import type { PlatformCandidateIdentity } from '../../../shared/workbench.js'
import { readCandidate } from '../../candidate-entry.js'
import { normalized } from '../../page-actions.js'

const greetingLabels = ['立即Hi聊', '立即HI聊', 'Hi聊', '回复', '立即沟通', '继续沟通', '打招呼', '已沟通']
const trailingControl = /(?:^|\s)(?:立即Hi聊|立即HI聊|Hi聊|回复|立即沟通|继续沟通|打招呼|已沟通|合适|不合适|年龄不符|学历不符|电话沟通|拨打电话)$/

/** 从 51job 简历详情 URL 或页面正文中提取稳定的平台 resumeId。 */
export function job51ResumeIdFromUrl(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string' || !rawUrl) return
  try {
    const url = new URL(rawUrl)
    if (url.origin !== 'https://ehire.51job.com') return
    const id = url.searchParams.get('resumeId')?.trim()
    if (id && /^[A-Za-z0-9_-]{4,64}$/.test(id)) return id
  } catch { /* ignore */ }
}

export function job51DetailCandidateIdentity(page: any): PlatformCandidateIdentity | undefined {
  const id = job51ResumeIdFromUrl(page?.url)
  return id ? { kind: 'resume', id, source: 'detail_url' } : undefined
}

/** 卡片文本身份规范化：剥离易变的活跃度、距离与按钮状态文案，保留稳定履历主体。 */
export function job51CandidateTextIdentity(text: string) {
  const raw = normalized(text)
  const stable = readCandidate(raw, 'button').candidate?.identity ?? raw
  const stripVolatile = (value: string) => value
    .replace(/（距离:[^）]{1,24}）/g, '')
    .replace(/(?:刚刚活跃|\d+小时前活跃|24小时内活跃|\d+日内活跃|\d+周内活跃|\d+个?月内活跃|回复快|急切求职|近期有企业电话沟通过|3日内投递[^\s]{1,30}|来源于推荐)/g, '')
    .replace(/(?:电话沟通|拨打电话|立即Hi聊|立即HI聊|回复|合适|不合适)/g, '')
    .replace(trailingControl, '')
    .replace(/\s+/g, ' ')
    .trim()
  const canonical = stripVolatile(stable) || stable.replace(trailingControl, '').trim()
  const bodies = new Set([raw.replace(trailingControl, '').trim(), stable.replace(trailingControl, '').trim(), canonical].filter(Boolean))
  return {
    canonical,
    aliases: [...new Set([raw, stable, ...[...bodies].flatMap(body => [body, ...greetingLabels.map(label => `${body} ${label}`)])])],
  }
}
