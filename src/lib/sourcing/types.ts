import type { AgentBrowserTools } from '../agent-browser-tools.js'
import type { BrowserAgentRunner } from '../host-browser-agent.js'
import type { BrowserAgentTool } from '../browser-agent.js'
import type { BossFeed, SourcingJob } from '../../shared/sourcing.js'
import type { PlatformCandidateIdentity } from '../../shared/workbench.js'
import type { z } from 'zod'
import type { sourcingSearchConfirmationSpec } from '../sourcing-search.js'
import type { sourcingGreetingSpec } from '../sourcing-greeting.js'
import type { SourcingPacer } from './safety-pacing.js'

export type CityFilterPolicy = 'expected_only' | 'fallback_current_city'
export type SearchConfirmation = z.infer<typeof sourcingSearchConfirmationSpec>
export type ResumeLocator = { tabId: number; snapshotId: string; identityRef: string; resumeRefs: string[] }
/** A source is immutable during assessment. Its key binds the model result to
 * one captured candidate, independently of changing browser refs. */
export type SourcingCard = { sourceTab?: BossFeed; sourceId: string; name: string; text: string; ref: string; openRef: string; greetingRef?: string; evidenceRefs: string[]; profileRef?: string; platformIdentity?: PlatformCandidateIdentity }
export type SourcingDriverContext = {
  broker: AgentBrowserTools; job: SourcingJob; signal: AbortSignal; progress?: (message: string) => Promise<void>; pacer?: SourcingPacer
  log?: (event: string, fields: Record<string, unknown>) => void
  openBackgroundTab?: (url: string) => Promise<number | undefined>
  closeTab?: (tabId: number) => Promise<void>
  readNetworkJson?: (tabId: number, urlPattern: RegExp, fields?: string[]) => Promise<{ url: string; data: any }[]>
  capturePageImage?: (page: { tabId: number; frameId?: number; url?: string }, signal?: AbortSignal) => Promise<{ data: Uint8Array; mediaType: 'image/png'; name?: string } | undefined>
}
export interface SourcingDriver {
  recognizes(): Promise<boolean>
  prepareSearch(): Promise<SearchConfirmation>
  /** Hard filter fields already enforced by the platform's own UI controls. */
  appliedUiFilters?(): readonly ('city' | 'education' | 'experience')[]
  /** 城市匹配口径：默认严格按期望工作地；若当前账号不展示期望城市，可降级按现居地核验。 */
  cityFilterPolicy?(): CityFilterPolicy
  batchLimit?(): number
  /** When remaining visible cards are all rich but low-relevance and more pages exist, allow scrolling ahead first. */
  shouldDeferCards?(unseen: SourcingCard[]): boolean
  /** True when a card has rich text but zero keyword relevance to the job's rubric criteria. */
  isLowRelevanceCard?(card: SourcingCard): boolean
  prepareBatch?(): Promise<SearchConfirmation | undefined>
  cards(options?: { refresh?: boolean }): Promise<SourcingCard[]>
  open(card: SourcingCard): Promise<ResumeLocator>
  /** 可选：串行预读同批已过初筛的后台详情页正文并保留标签页，供宿主并发完成纯文本评估后逐一复用。 */
  prefetchDetails?(cards: readonly SourcingCard[], beforeOpen: (card: SourcingCard) => Promise<void>): Promise<{ sourceId: string; name: string; tabId: number; text: string }[]>
  /** 关闭本批尚未被消费或因提前达标/中断遗留的预读后台标签页。 */
  releasePrefetched?(): Promise<void>
  resume(name: string): Promise<ResumeLocator>
  /** Task-owned detail, including Canvas frames without dialog metadata. */
  hasOpenResume?(name?: string): boolean
  /** 列表页无稳定 ID 时，驱动可在打开详情后从只读网络响应补齐已验证的平台身份。 */
  detailIdentity?(name: string, resumeText: string): PlatformCandidateIdentity | undefined
  returnToList(): Promise<SearchConfirmation | void>
  advance(): Promise<{ confirmation?: SearchConfirmation; exhaustion?: { tabId: number; snapshotId: string; ref: string; quote: string } }>
  greeting(name: string, candidateKey: string): Promise<z.infer<typeof sourcingGreetingSpec>>
}
export type SourcingOperations = {
  tools: BrowserAgentTool[]
  recoveryTools(agent: BrowserAgentRunner): BrowserAgentTool[]
  preview(card: SourcingCard, signal: AbortSignal): Promise<{ text: string; duplicate: boolean; candidateKey?: string }>
  onScreeningStart?(): void
  setAppliedUiFilters?(fields: readonly ('city' | 'education' | 'experience')[]): void
  setCityFilterPolicy?(policy: CityFilterPolicy): void
  skipGreeting?(candidateKey: string, error: unknown): Promise<boolean>
  setDetailIdentity?(identity: PlatformCandidateIdentity | undefined): void
  complete(): boolean
  remaining(): number
  progress?(message: string, phase?: 'evaluating'): Promise<void>
  state(): { searchReady: boolean; pending?: string; needsGreeting: boolean; candidateKey?: string;
    selectedCandidate?: { candidateKey: string; name: string; platformIdentity?: PlatformCandidateIdentity; verifiedListText?: string; listEvidenceHash?: string; resumeCharacters: number; stage: 'selected' | 'reading' | 'greeting' } }
  captured(): { name: string; text: string; scope: 'summary' | 'online' } | undefined
}
