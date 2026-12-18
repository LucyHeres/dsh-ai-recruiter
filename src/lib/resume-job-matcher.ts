export interface MatchableJob {
  id: string
  label: string
}

export interface MatchedJobResult {
  jobId: string
  jobLabel: string
  jobName: string
  reason: 'channel_ad' | 'exact_name' | 'contains_name'
}

/** 归一化职位名：忽略空格、常见标点、括号内城市/薪资后缀，统一小写。 */
export function normalizeJobTitle(raw: string): string {
  return raw
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/[【\[][^】\]]*[】\]]/g, ' ')
    .replace(/[\s·\-_/|,，。.;；:：]+/g, '')
    .toLowerCase()
    .trim()
}

/** 从薪人薪事职位 label（如 "SaaS 实施顾问 · 交付中心 · 北京"）提取主职位名。 */
export function baseJobName(label: string): string {
  return label.split('·')[0]?.trim() || label.trim()
}

/**
 * 将候选人在招聘平台投递的职位名自动关联到薪人薪事在招职位。
 * 优先级：
 *  1. 渠道发布映射（jobAds 返回的平台职位名 → jobId）精确命中；
 *  2. 归一化职位名精确命中；
 *  3. 唯一强包含匹配（如平台名带城市后缀或简称，且仅命中 1 个在招职位）。
 * 无法唯一匹配时返回 null（调用方按约定跳过该候选人，不乱挂职位）。
 */
export function matchOpenJobForAppliedPosition(
  appliedJobName: string | undefined,
  openJobs: readonly MatchableJob[],
  platformAdMap?: ReadonlyMap<string, string>,
): MatchedJobResult | null {
  const raw = appliedJobName?.trim()
  if (!raw || !openJobs.length) return null

  const normalizedApplied = normalizeJobTitle(raw)
  if (!normalizedApplied) return null

  // 1. 渠道发布映射精确匹配
  if (platformAdMap?.size) {
    const mappedJobId = platformAdMap.get(normalizedApplied)
    if (mappedJobId) {
      const hit = openJobs.find(job => job.id === mappedJobId)
      if (hit) return { jobId: hit.id, jobLabel: hit.label, jobName: baseJobName(hit.label), reason: 'channel_ad' }
    }
  }

  // 2. 归一化职位名精确匹配（必须唯一）
  const exactHits = openJobs.filter(job => normalizeJobTitle(baseJobName(job.label)) === normalizedApplied)
  if (exactHits.length === 1) {
    const hit = exactHits[0]!
    return { jobId: hit.id, jobLabel: hit.label, jobName: baseJobName(hit.label), reason: 'exact_name' }
  }

  // 3. 唯一强包含匹配（至少 3 个字符，避免泛词误匹配）
  if (normalizedApplied.length >= 3) {
    const containsHits = openJobs.filter(job => {
      const candidate = normalizeJobTitle(baseJobName(job.label))
      return candidate.length >= 3 && (candidate.includes(normalizedApplied) || normalizedApplied.includes(candidate))
    })
    if (containsHits.length === 1) {
      const hit = containsHits[0]!
      return { jobId: hit.id, jobLabel: hit.label, jobName: baseJobName(hit.label), reason: 'contains_name' }
    }
  }

  return null
}
