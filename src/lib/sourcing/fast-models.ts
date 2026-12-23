import type { Context } from '@deepseek-ai/cordis'
import type { LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { FastModel, FastModelCatalog, FastModelChoice, ModelCatalogEntry } from '../../shared/sourcing-settings.js'
import { hostBrowserAgent, type BrowserAgentModelConfig, type BrowserAgentRunner } from '../host-browser-agent.js'
import type { DeveloperLog } from '../developer-log.js'

type CatalogService = {
  listProviders(): readonly LlmProviderInfo[]
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
  resolveModelInfo(provider: string, model: string, signal: AbortSignal): Promise<LlmResolvedModelInfo>
}
const key = (route: FastModel) => JSON.stringify([route.provider, route.model])
const offEffort = (info: LlmResolvedModelInfo) => (['off', 'none'] as const).find(id => info?.reasoning?.efforts?.some(e => e.id === id))
const textModel = (m: LlmModelInfo) => !m.inputModalities || m.inputModalities.includes('text')

async function bounded<T>(fn: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, ms = 1400): Promise<T> {
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), ms)
  const combined = AbortSignal.any([signal, stop.signal])
  combined.throwIfAborted()
  try {
    return await Promise.race([fn(combined), new Promise<never>((_, reject) => {
      combined.addEventListener('abort', () => reject(combined.reason), { once: true })
    })])
  } finally { clearTimeout(timer); stop.abort() }
}

// Measure only first-turn structured scoring calls. Tool acceptance measures
// format/evidence validation, not the quality of hiring decisions.
export function scoringSamples(lines: string[]) {
  const active = new Map<string, { route: string; ms: number }>()
  const samples = new Map<string, { accepted: number; times: number[] }>()
  for (const line of lines) {
    if (!line.includes('sourcing_submit_assessments')) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (row?.kind !== 'talent_sourcing' || !row.callId) continue
    if (row.event === 'browser_agent.model_turn') {
      active.delete(row.callId)
      if (row.turn === 1 && row.toolNames?.length === 1 && row.toolNames[0] === 'sourcing_submit_assessments'
        && ['off', 'none'].includes(row.reasoningEffort) && Number.isFinite(row.durationMs)) {
        active.set(row.callId, { route: key(row), ms: row.durationMs })
      }
    } else if (row.tool === 'sourcing_submit_assessments' && ['browser_agent.tool_finished', 'browser_agent.tool_failed'].includes(row.event)) {
      const call = active.get(row.callId)
      if (!call) continue
      active.delete(row.callId)
      const sample = samples.get(call.route) ?? { accepted: 0, times: [] as number[] }
      sample.times.push(call.ms)
      if (row.event === 'browser_agent.tool_finished') sample.accepted++
      samples.set(call.route, sample)
    }
  }
  return samples
}

function service(ctx: Context) {
  return ctx.get('llm') as CatalogService | undefined
}

export async function fastModelCatalog(ctx: Context, config: BrowserAgentModelConfig, logger?: DeveloperLog, signal?: AbortSignal): Promise<FastModelCatalog> {
  const llm = service(ctx)
  const defaults = ctx.get('agentDefaultModel') as { currentSelection(): FastModel } | undefined
  const selected = defaults?.currentSelection()
  const dedicated = config.assessmentProvider && config.assessmentModel
  const provider = (dedicated ? config.assessmentProvider : config.browserAgentProvider)?.trim() || selected?.provider
  const model = (dedicated ? config.assessmentModel : config.browserAgentModel)?.trim() || selected?.model
  const current = provider && model ? { provider, model } : undefined
  if (!llm?.listProviders || !llm.listModels || !llm.resolveModelInfo) return { choices: [], partial: true, current }
  const budget = AbortSignal.timeout(5500)
  const scope = signal ? AbortSignal.any([budget, signal]) : budget
  let partial = false
  const providers = [...llm.listProviders()].sort((a,b) => Number(b.id === provider) - Number(a.id === provider))
  const logs = logger?.read?.(undefined, 3000).catch(() => undefined)
  const catalogs = await Promise.all(providers.map(async p => {
    try {
      const models = await bounded(() => llm.listModels(p.id), scope, 2000)
      return models.filter(m => m.id && (!m.provider || m.provider === p.id) && textModel(m)).map(m => ({ p, m }))
    } catch { partial = true; return [] }
  }))
  const entries = [...new Map(catalogs.flat().map(entry => [key({ provider: entry.p.id, model: entry.m.id }), entry])).values()]
  const order = new Map(entries.map(({ p, m }, index) => [key({ provider: p.id, model: m.id }), index]))
  const choices: FastModelChoice[] = []
  const allModels: ModelCatalogEntry[] = []
  let next = 0, currentEffort: string | undefined
  async function worker() {
    while (next < entries.length && !scope.aborted) {
      const { p, m } = entries[next++]!
      try {
        const info = await bounded(s => llm!.resolveModelInfo(p.id, m.id, s), scope)
        if (!textModel(info)) continue
        const effort = offEffort(info)
        if (p.id === provider && m.id === model) currentEffort = effort ?? info.reasoning?.efforts[0]?.id
        const providerName = p.name || p.id, name = m.name || m.id
        allModels.push({ provider: p.id, providerName, model: m.id, name, supportsFast: !!effort, effort: effort ?? info.reasoning?.efforts[0]?.id })
        if (effort) choices.push({ provider: p.id, providerName, model: m.id, name, effort })
      } catch { partial = true }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, entries.length) }, worker))
  const samples = scoringSamples((await logs)?.lines ?? [])
  signal?.throwIfAborted()
  for (const choice of choices) {
    const sample = samples.get(key(choice))
    if (!sample) continue
    const times = sample.times.sort((a,b) => a-b)
    choice.sample = { attempts: times.length, accepted: sample.accepted, medianMs: Math.round((times[(times.length-1)>>1]! + times[times.length>>1]!) / 2) }
    choice.recommended = times.length >= 3 && sample.accepted / times.length >= 0.8 && choice.sample.medianMs <= 10_000
  }
  const rank = ({ sample, recommended }: FastModelChoice) => recommended ? 0 : !sample || sample.attempts < 3 ? 1 : 2
  choices.sort((a,b) => rank(a) - rank(b) || Number(b.provider === provider) - Number(a.provider === provider)
    || (a.sample?.medianMs ?? Infinity) - (b.sample?.medianMs ?? Infinity) || order.get(key(a))! - order.get(key(b))!)
  const recommendedSet = new Set(choices.filter(c => c.recommended).map(key))
  allModels.sort((a, b) => Number(b.supportsFast) - Number(a.supportsFast) || Number(recommendedSet.has(key(b))) - Number(recommendedSet.has(key(a))) || Number(b.provider === provider) - Number(a.provider === provider) || (order.get(key(a)) ?? 0) - (order.get(key(b)) ?? 0))
  for (const entry of allModels) if (recommendedSet.has(key(entry))) entry.recommended = true
  return { current: current && { ...current, effort: currentEffort }, choices, allModels, partial: partial || budget.aborted }
}

export async function verifyFastModel(ctx: Context, route: FastModel, signal = new AbortController().signal) {
  const llm = service(ctx)
  try {
    if (llm?.listProviders().some(p => p.id === route.provider)) {
      const models = await bounded(() => llm.listModels(route.provider), signal, 2500)
      if (models.some(m => m.id === route.model && (!m.provider || m.provider === route.provider) && textModel(m))) {
        const info = await bounded(s => llm.resolveModelInfo(route.provider, route.model, s), signal)
        const effort = offEffort(info)
        if (effort && textModel(info)) return effort
      }
    }
  } catch { signal.throwIfAborted() }
  throw new Error('所选快速评分模型暂不可用，请在寻聘设置中重新选择或恢复默认模型')
}

export async function withFastScoring(ctx: Context, logger: DeveloperLog | undefined, config: BrowserAgentModelConfig,
  base: BrowserAgentRunner, route: FastModel, signal: AbortSignal): Promise<BrowserAgentRunner> {
  const effort = await verifyFastModel(ctx, route, signal)
  const fast = hostBrowserAgent(ctx, logger, { ...config, assessmentProvider: route.provider, assessmentModel: route.model, assessmentReasoningEffort: effort })()
  return options => options.modelPurpose === 'assessment' && options.reasoningMode !== 'deep'
    && !options.inputImages?.length && !options.imageAttachments?.length
    && options.tools.some(t => ['sourcing_submit_assessments', 'sourcing_submit_quick_screen'].includes(t.name))
    ? fast(options) : base(options)
}
