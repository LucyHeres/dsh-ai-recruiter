import type { TokenCounters, TokenModule } from '../shared/sourcing-dashboard.js'
import type { Store } from './store.js'

export interface ModelTokenEvent {
  taskId?: string
  syncJobId?: string
  loginCheck?: boolean
  platform?: string
  module: TokenModule
  model: string
  provider?: string
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
}

export interface StoredTokenModuleStats {
  totalTokens: number
  turns: number
  missingUsageTurns: number
}

export interface StoredTaskTokenUsage extends TokenCounters {
  taskId: string
  syncJobId?: string
  loginCheck?: boolean
  platform?: string
  updatedAt: string
  byModel: Record<string, TokenCounters>
  byModule: Record<string, StoredTokenModuleStats>
}

export const TOKEN_USAGE_PREFIX = 'token-usage-'

const safeCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0

export const emptyCounters = (): TokenCounters => ({
  inputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  turns: 0,
  missingUsageTurns: 0,
})

// 部分宿主会用全零占位。旧记录也要在汇总前识别，避免混入其他任务的有效用量。
function normalizeStoredUsage(row: StoredTaskTokenUsage): StoredTaskTokenUsage {
  for (const counters of [row, ...Object.values(row.byModel ?? {})]) {
    if (![counters.inputTokens, counters.cacheReadTokens, counters.cacheWriteTokens, counters.outputTokens].some(n => safeCount(n) > 0)) {
      counters.missingUsageTurns = counters.turns
    }
  }
  for (const stats of Object.values(row.byModule ?? {})) {
    if (!safeCount(stats.totalTokens)) stats.missingUsageTurns = stats.turns
  }
  return row
}

export function addEventToCounters(target: TokenCounters, event: ModelTokenEvent): number {
  const input = safeCount(event.inputTokens)
  const cacheRead = safeCount(event.cacheReadTokens)
  const cacheWrite = safeCount(event.cacheWriteTokens)
  const output = safeCount(event.outputTokens)
  const reasoning = safeCount(event.reasoningTokens)
  const total = input + cacheRead + cacheWrite + output
  target.turns += 1
  if (!total) {
    target.missingUsageTurns += 1
    return 0
  }
  target.inputTokens += input
  target.cacheReadTokens += cacheRead
  target.cacheWriteTokens += cacheWrite
  target.outputTokens += output
  target.reasoningTokens += reasoning
  return total
}

function validTaskId(taskId: string | undefined): taskId is string {
  return typeof taskId === 'string' && /^[a-zA-Z0-9_-]{1,70}$/.test(taskId)
}

/**
 * 串行持久化每个任务的 Token 消耗记录（`token-usage-<taskId>.json`）。
 * 写入失败不会阻断业务流程，也不会触发模型重试。
 */
export class TokenUsageTracker {
  private readonly cache = new Map<string, StoredTaskTokenUsage>()
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly store: Store) {}

  record(event: ModelTokenEvent): void {
    if (!validTaskId(event.taskId)) return
    const taskId = event.taskId
    this.queue = this.queue.then(async () => {
      let record = this.cache.get(taskId)
      if (!record) {
        record = await this.store.find<StoredTaskTokenUsage>(`${TOKEN_USAGE_PREFIX}${taskId}`) ?? {
          taskId,
          ...(event.loginCheck ? { loginCheck: true } : {}),
          ...(event.syncJobId ? { syncJobId: event.syncJobId } : {}),
          ...(event.platform ? { platform: event.platform } : {}),
          updatedAt: new Date().toISOString(),
          ...emptyCounters(),
          byModel: {},
          byModule: {},
        }
        this.cache.set(taskId, normalizeStoredUsage(record))
      }
      if (!record.platform && event.platform) record.platform = event.platform
      record.updatedAt = new Date().toISOString()

      const deltaTotal = addEventToCounters(record, event)
      const modelKey = event.model?.trim() || 'unknown'
      const modelCounters = record.byModel[modelKey] ?? emptyCounters()
      addEventToCounters(modelCounters, event)
      record.byModel[modelKey] = modelCounters

      const moduleKey = event.module
      const moduleStats = record.byModule[moduleKey] ?? { totalTokens: 0, turns: 0, missingUsageTurns: 0 }
      moduleStats.turns += 1
      if (deltaTotal > 0) moduleStats.totalTokens += deltaTotal
      else moduleStats.missingUsageTurns += 1
      record.byModule[moduleKey] = moduleStats

      await this.store.put(`${TOKEN_USAGE_PREFIX}${taskId}`, record)
    }).catch(() => {
      // 统计写入失败不影响主任务执行
    })
  }

  // 仅返回汇总计数，不把模型明细或统计字段写回业务任务。
  async withUsage<T extends { id: string }>(rows: T[]): Promise<(T & { tokenUsage?: TokenCounters })[]> {
    await this.flush()
    return Promise.all(rows.map(async row => {
      if (!validTaskId(row.id)) return row
      let usage = this.cache.get(row.id)
      if (!usage) {
        try { usage = await this.store.find<StoredTaskTokenUsage>(TOKEN_USAGE_PREFIX + row.id) ?? undefined }
        catch { return row }
        if (usage) normalizeStoredUsage(usage)
        if (usage && !this.cache.has(row.id)) this.cache.set(row.id, usage)
      }
      if (!usage?.turns) return row
      const tokenUsage = emptyCounters()
      for (const key of Object.keys(tokenUsage) as (keyof TokenCounters)[]) tokenUsage[key] = safeCount(usage[key])
      return { ...row, tokenUsage }
    }))
  }

  async flush(): Promise<void> {
    await this.queue
  }
}

export async function readTokenUsageMap(store: Store): Promise<Map<string, StoredTaskTokenUsage>> {
  if (typeof store?.list !== 'function') return new Map()
  const rows = await store.list<StoredTaskTokenUsage>(TOKEN_USAGE_PREFIX).catch(() => [] as StoredTaskTokenUsage[])
  const map = new Map<string, StoredTaskTokenUsage>()
  for (const row of rows) {
    if (row?.taskId) map.set(row.taskId, normalizeStoredUsage(row))
  }
  return map
}
