import { platformDefinition } from '../platforms/catalog.js'
import { randomInt } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { PLATFORMS, type Platform } from '../../shared/workbench.js'

export interface SourcingSafetyPolicy {
  /** 随机区间（毫秒）：两次打开在线简历详情的最小间隔（会自动扣减模型评估等已耗时）。 */
  openResumeIntervalMs: [number, number]
  /** 连续打开若干份简历后进入一次呼吸式批冷却。 */
  openResumeBatchSize: [number, number]
  openResumeBatchPauseMs: [number, number]
  /** 关闭简历弹窗回到列表后的轻量停顿。 */
  closeResumePauseMs: [number, number]
  /** 两次翻页或滚动推进的最小间隔（自动扣减已耗时）。 */
  advanceIntervalMs: [number, number]
  /** 筛选/搜索条件连续点击之间的轻量停顿。 */
  filterClickPauseMs: [number, number]
  /** 两次打招呼之间的随机最小间隔（自动扣减已耗时）。 */
  greetingIntervalMs: [number, number]
  /** 连续打招呼若干次后的批冷却。 */
  greetingBatchSize: [number, number]
  greetingBatchPauseMs: [number, number]
  /** 单轮最多打开的在线简历份数（防筛选严格时为凑达标人数把账号刷爆）。 */
  maxOpenedResumes: number
  /** 单轮最多翻页/滚动次数。 */
  maxAdvances: number
  /** 宏观工作—休息节律：连续工作若干分钟后自动休息一段时间，再继续执行。 */
  workCycleMs: [number, number]
  restCycleMs: [number, number]
}

export class SourcingSafetyLimitError extends Error {
  readonly code = 'SOURCING_SAFETY_LIMIT_REACHED'
  constructor(readonly kind: 'opened_resumes' | 'advances', readonly limit: number, platform: Platform) {
    const label = PLATFORMS[platform].label
    const detail = kind === 'opened_resumes'
      ? `本轮已在${label}查看 ${limit} 份在线简历，为保护账号安全已自动暂停，已找到的候选人已保留`
      : `本轮已在${label}连续翻页/滚动 ${limit} 次，为保护账号安全已自动暂停，已找到的候选人已保留`
    super(`SOURCING_SAFETY_LIMIT_REACHED: ${detail}`)
    this.name = 'SourcingSafetyLimitError'
  }
}

export const isSourcingSafetyLimit = (error: unknown) =>
  error instanceof SourcingSafetyLimitError || (error as { code?: unknown })?.code === 'SOURCING_SAFETY_LIMIT_REACHED'

export function defaultSourcingSafetyPolicy(platform: Platform, quota: number): SourcingSafetyPolicy {
  const safeQuota = Math.max(1, quota)
  return {
    openResumeIntervalMs: [2500, 5000],
    openResumeBatchSize: [8, 12],
    openResumeBatchPauseMs: [15000, 25000],
    closeResumePauseMs: [800, 1600],
    advanceIntervalMs: [1500, 3000],
    filterClickPauseMs: [400, 900],
    greetingIntervalMs: [8000, 15000],
    greetingBatchSize: [6, 8],
    greetingBatchPauseMs: [25000, 45000],
    maxOpenedResumes: Math.min(400, Math.max(30, safeQuota * 4)),
    maxAdvances: Math.min(200, Math.max(35, Math.ceil(safeQuota * 1.5))),
    workCycleMs: [20 * 60_000, 40 * 60_000],
    restCycleMs: [2 * 60_000, 10 * 60_000],
    ...platformDefinition(platform).sourcingSafetyPolicy?.(safeQuota),
  }
}

export interface SourcingPacerTiming {
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  random?: (min: number, maxInclusive: number) => number
}

/**
 * 自动寻聘防风控节奏控制器。
 *
 * 设计原则：
 * 1. 基于 `nextAllowedAt` 扣减模型推理与页面加载已耗时间，不额外制造呆板卡顿；
 * 2. 所有关键动作带自然随机抖动，并按批次插入短休眠；
 * 3. 对“打开简历详情”和“连续翻页”实施独立硬上限，防止高筛除率下无限刷接口；
 * 4. 每次等待均响应 AbortSignal 并汇报可读进度。
 */
export class SourcingPacer {
  readonly policy: SourcingSafetyPolicy
  private readonly clock: () => number
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly rand: (min: number, maxInclusive: number) => number
  // Start only once a detail is available. Re-reading the same page must not reset the timer.
  readonly minimumDetailMs = 10_000
  private detailUntil?: number

  beginDetail() {
    this.detailUntil ??= this.clock() + this.minimumDetailMs
  }

  async waitForDetail(signal: AbortSignal, progress?: (message: string) => Promise<void>) {
    if (this.detailUntil === undefined) return
    await this.waitUntil(this.detailUntil, signal, progress, seconds => `简历详情至少停留 ${this.minimumDetailMs / 1000} 秒，还需等待 ${seconds} 秒`)
    this.detailUntil = undefined
  }

  private nextOpenAt = 0
  private nextAdvanceAt = 0
  private nextGreetAt = 0
  private openedResumes = 0
  private openedSincePause = 0
  private openBatchTarget: number
  private advances = 0
  private greetedSincePause = 0
  private greetBatchTarget: number
  private workCycleStartedAt = 0
  private workCycleTargetMs: number
  private restCycles = 0

  constructor(
    readonly platform: Platform,
    quota: number,
    overrides: Partial<SourcingSafetyPolicy> = {},
    timing: SourcingPacerTiming = {},
  ) {
    this.policy = { ...defaultSourcingSafetyPolicy(platform, quota), ...overrides }
    this.clock = timing.now ?? Date.now
    this.sleepFn = timing.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }))
    this.rand = timing.random ?? ((min, max) => (max <= min ? min : randomInt(min, max + 1)))
    this.openBatchTarget = this.pick(this.policy.openResumeBatchSize)
    this.greetBatchTarget = this.pick(this.policy.greetingBatchSize)
    this.workCycleTargetMs = this.pick(this.policy.workCycleMs)
  }

  stats() {
    return {
      openedResumes: this.openedResumes,
      maxOpenedResumes: this.policy.maxOpenedResumes,
      advances: this.advances,
      maxAdvances: this.policy.maxAdvances,
      restCycles: this.restCycles,
    }
  }

  private pick([min, max]: [number, number]) {
    return this.rand(min, max)
  }

  private async waitUntil(targetAt: number, signal: AbortSignal, progress?: (message: string) => Promise<void>, reason?: (seconds: number) => string) {
    signal.throwIfAborted()
    const remaining = targetAt - this.clock()
    if (remaining <= 0) return
    if (progress && reason && remaining >= 2000) {
      await progress(reason(Math.ceil(remaining / 1000)))
    }
    await this.sleepFn(remaining, signal)
    signal.throwIfAborted()
  }

  async beforeFilterClick(signal: AbortSignal) {
    signal.throwIfAborted()
    const ms = this.pick(this.policy.filterClickPauseMs)
    if (ms > 0) await this.sleepFn(ms, signal)
  }

  private async maybeRest(signal: AbortSignal, progress?: (message: string) => Promise<void>) {
    signal.throwIfAborted()
    if (this.policy.workCycleMs[0] <= 0 || this.policy.restCycleMs[1] <= 0) return
    const current = this.clock()
    if (!this.workCycleStartedAt) {
      this.workCycleStartedAt = current
      return
    }
    const elapsed = current - this.workCycleStartedAt
    if (elapsed < this.workCycleTargetMs) return
    const restMs = this.pick(this.policy.restCycleMs)
    if (restMs > 0) {
      const label = PLATFORMS[this.platform].label
      const workMinutes = Math.max(1, Math.round(elapsed / 60_000))
      const restText = restMs >= 60_000 ? `${Math.max(1, Math.round(restMs / 60_000))} 分钟` : `${Math.ceil(restMs / 1000)} 秒`
      await progress?.(`已在${label}连续寻聘 ${workMinutes} 分钟，为保护账号安全，自动休息 ${restText}后继续`)
      await this.sleepFn(restMs, signal)
      signal.throwIfAborted()
      this.restCycles++
    }
    this.workCycleStartedAt = this.clock()
    this.workCycleTargetMs = this.pick(this.policy.workCycleMs)
  }

  async beforeOpenResume(signal: AbortSignal, progress?: (message: string) => Promise<void>) {
    signal.throwIfAborted()
    if (this.openedResumes >= this.policy.maxOpenedResumes) {
      throw new SourcingSafetyLimitError('opened_resumes', this.policy.maxOpenedResumes, this.platform)
    }
    await this.maybeRest(signal, progress)
    const label = PLATFORMS[this.platform].label
    await this.waitUntil(
      this.nextOpenAt,
      signal,
      progress,
      seconds => `为保护${label}账号安全，等待 ${seconds} 秒后查看下一份简历`,
    )
    this.openedResumes++
    this.openedSincePause++
    if (this.openedSincePause >= this.openBatchTarget) {
      this.openedSincePause = 0
      this.openBatchTarget = this.pick(this.policy.openResumeBatchSize)
      this.nextOpenAt = this.clock() + this.pick(this.policy.openResumeBatchPauseMs)
    } else {
      this.nextOpenAt = this.clock() + this.pick(this.policy.openResumeIntervalMs)
    }
  }

  async afterCloseResume(signal: AbortSignal) {
    signal.throwIfAborted()
    const ms = this.pick(this.policy.closeResumePauseMs)
    if (ms > 0) await this.sleepFn(ms, signal)
  }

  async beforeAdvance(signal: AbortSignal, progress?: (message: string) => Promise<void>) {
    signal.throwIfAborted()
    if (this.advances >= this.policy.maxAdvances) {
      throw new SourcingSafetyLimitError('advances', this.policy.maxAdvances, this.platform)
    }
    await this.maybeRest(signal, progress)
    const label = PLATFORMS[this.platform].label
    await this.waitUntil(
      this.nextAdvanceAt,
      signal,
      progress,
      seconds => `为保护${label}账号安全，等待 ${seconds} 秒后继续浏览列表`,
    )
    this.advances++
    this.nextAdvanceAt = this.clock() + this.pick(this.policy.advanceIntervalMs)
  }

  async beforeGreeting(lastClickAtMs: number, minFloorMs: number, signal: AbortSignal, progress?: (message: string) => Promise<void>) {
    signal.throwIfAborted()
    await this.maybeRest(signal, progress)
    const floorTarget = lastClickAtMs > 0 ? lastClickAtMs + minFloorMs : 0
    const targetAt = Math.max(this.nextGreetAt, floorTarget)
    const label = PLATFORMS[this.platform].label
    await this.waitUntil(
      targetAt,
      signal,
      progress,
      seconds => `为保护${label}账号安全，等待 ${seconds} 秒后发送下一次招呼`,
    )
  }

  recordGreetingDispatched() {
    this.greetedSincePause++
    if (this.greetedSincePause >= this.greetBatchTarget) {
      this.greetedSincePause = 0
      this.greetBatchTarget = this.pick(this.policy.greetingBatchSize)
      this.nextGreetAt = this.clock() + this.pick(this.policy.greetingBatchPauseMs)
    } else {
      this.nextGreetAt = this.clock() + this.pick(this.policy.greetingIntervalMs)
    }
  }
}
