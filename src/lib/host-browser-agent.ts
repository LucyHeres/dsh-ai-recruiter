import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, ImageBlock, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import { runBrowserAgent, type BrowserAgentOptions, type BrowserAgentResult } from './browser-agent.js'
import type { DeveloperLog } from './developer-log.js'
import { assertHostModelProvider } from './host-model-provider.js'

export type BrowserAgentRunner = (options: BrowserAgentOptions) => Promise<BrowserAgentResult>
export type BrowserAgentModelConfig = {
  browserAgentProvider?: string
  browserAgentModel?: string
  /** auto-low selects the fastest adapter-advertised effort (none/off/minimal/low); inherit preserves the host selection. */
  browserAgentReasoningEffort?: string
  /** Optional dedicated route for pure-text assessment/screening calls. */
  assessmentProvider?: string
  assessmentModel?: string
  assessmentReasoningEffort?: string
}
export type AssessmentModelInfo = { model: string; supportsThinkingOff: boolean; lowestEffort?: string; availableEfforts?: string[] }
/** Read the active assessment model's advertised reasoning efforts without starting inference. */
export async function inspectAssessmentModelInfo(ctx: Context | undefined, config: BrowserAgentModelConfig = {}, signal?: AbortSignal): Promise<AssessmentModelInfo | undefined> {
  if (!ctx?.get) return undefined
  const llm = ctx.get('llm') as { resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<LlmResolvedModelInfo> } | undefined
  const defaults = ctx.get('agentDefaultModel') as { currentSelection(): Pick<GenerateOptions, 'provider' | 'model'> } | undefined
  const selected = defaults?.currentSelection()
  const assessProvider = config.assessmentProvider?.trim(), assessModel = config.assessmentModel?.trim()
  const navProvider = config.browserAgentProvider?.trim(), navModel = config.browserAgentModel?.trim()
  const route = assessProvider && assessModel ? { provider: assessProvider, model: assessModel }
    : navProvider && navModel ? { provider: navProvider, model: navModel }
    : selected?.provider && selected?.model ? { provider: selected.provider, model: selected.model }
    : undefined
  if (!route || !llm?.resolveModelInfo) return route ? { model: route.model, supportsThinkingOff: false } : undefined
  const lookup = new AbortController(), timer = setTimeout(() => lookup.abort(), 1500)
  const combined = signal ? AbortSignal.any([signal, lookup.signal]) : lookup.signal
  try {
    const info = await Promise.race([llm.resolveModelInfo(route.provider, route.model, combined), new Promise<never>((_, reject) => {
      if (combined.aborted) reject(combined.reason)
      else combined.addEventListener('abort', () => reject(combined.reason), { once: true })
    })])
    const efforts: string[] = info?.reasoning?.efforts?.map(item => String(item.id)) ?? []
    const supportsThinkingOff = efforts.some(id => id === 'none' || id === 'off')
    const lowestEffort = ['none', 'off', 'minimal', 'low'].find(id => efforts.includes(id)) ?? efforts[0]
    return { model: route.model, supportsThinkingOff, ...(lowestEffort ? { lowestEffort } : {}), ...(efforts.length ? { availableEfforts: efforts } : {}) }
  } catch {
    return { model: route.model, supportsThinkingOff: false }
  } finally {
    clearTimeout(timer); lookup.abort()
  }
}

/** One model loop for browser tasks; task modules supply only goals and hooks. */
export function hostBrowserAgent(ctx: Context, logger?: DeveloperLog, config: BrowserAgentModelConfig = {}): () => BrowserAgentRunner {
  return () => {
    const llm = ctx.get('llm') as { stream(options: GenerateOptions): AsyncIterable<import('@deepseek-ai/dsh-llm').StreamChunk>;
      resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<LlmResolvedModelInfo>;
      listProviders?: () => readonly { id: string }[] } | undefined
    const defaults = ctx.get('agentDefaultModel') as { currentSelection(): Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'> } | undefined
    const selected = defaults?.currentSelection()
    const provider = config.browserAgentProvider?.trim(), model = config.browserAgentModel?.trim()
    if (!!provider !== !!model) throw new Error('BROWSER_AGENT_MODEL_CONFIG_INVALID: 浏览器专用 provider/model 必须同时填写')
    const baseRoute = provider && model ? { provider, model } as Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'> : selected && { ...selected }
    if (!llm || !baseRoute?.provider || !baseRoute.model) throw new Error('招聘工作台需要宿主模型服务和默认模型')
    assertHostModelProvider(llm, baseRoute.provider, !!provider)
    const assessProvider = config.assessmentProvider?.trim(), assessModel = config.assessmentModel?.trim()
    if (!!assessProvider !== !!assessModel) throw new Error('ASSESSMENT_MODEL_CONFIG_INVALID: 评估专用 provider/model 必须同时填写')
    const assessmentRoute = assessProvider && assessModel ? { provider: assessProvider, model: assessModel } as Pick<GenerateOptions, 'provider' | 'model' | 'reasoningEffort'> : undefined
    if (assessmentRoute) assertHostModelProvider(llm, assessmentRoute.provider, true)
    const cachedInfos = new Map<string, { value: LlmResolvedModelInfo; expiresAt: number }>()
    return async options => {
      const useDedicatedAssessment = options.modelPurpose === 'assessment' && !!assessmentRoute
      const route = { ...(useDedicatedAssessment ? assessmentRoute! : baseRoute) }
      let imageAttachments = options.imageAttachments
      if (options.inputImages?.length) {
        options.signal.throwIfAborted()
        const optional = !!options.optionalInputImages
        const overBudget = options.inputImages.length > 8 || options.inputImages.some(image => image.data.byteLength > 20 * 1024 * 1024)
        if (overBudget) {
          if (!optional) throw new Error('RESUME_IMAGE_BUDGET_EXCEEDED')
        } else {
          try {
            const info = await llm.resolveModelInfo?.(route.provider, route.model, options.signal)
            const attachments = ctx.get('attachments') as { saveImages(images: NonNullable<BrowserAgentOptions['inputImages']>): Promise<readonly ImageBlock['attachment'][]> } | undefined
            if (!info?.inputModalities?.includes('image')) {
              if (!optional) throw new Error('RESUME_VISION_MODEL_REQUIRED: 当前模型未声明图片读取能力，请在薪灵模型设置中选择支持图片的模型后重试')
            } else if (!attachments) {
              if (!optional) throw new Error('RESUME_IMAGE_STORAGE_UNAVAILABLE: 宿主未提供图片读取服务')
            } else {
              const refs = await attachments.saveImages(options.inputImages)
              options.signal.throwIfAborted()
              imageAttachments = refs.map(attachment => ({ type: 'image' as const, attachment }))
            }
          } catch (error) {
            options.signal.throwIfAborted()
            if (!optional) throw error
          }
        }
      }
      const deepMode = options.reasoningMode === 'deep' && (options.modelPurpose === 'assessment' || !!options.escalateReasoning)
      const effort = (useDedicatedAssessment ? config.assessmentReasoningEffort : config.browserAgentReasoningEffort)?.trim() || 'auto-low'
      let availableEfforts: string[] | undefined
      if (effort !== 'inherit' || deepMode) {
        const cacheKey = `${route.provider}::${route.model}`
        const cached = cachedInfos.get(cacheKey)
        let info = cached && cached.expiresAt > Date.now() ? cached.value : undefined
        if (!info && llm.resolveModelInfo) {
          const lookup = new AbortController(), timer = setTimeout(() => lookup.abort(), 1500)
          const signal = AbortSignal.any([options.signal, lookup.signal])
          try {
            info = await Promise.race([llm.resolveModelInfo(route.provider, route.model, signal), new Promise<never>((_, reject) => {
              if (signal.aborted) reject(signal.reason)
              else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            })])
            if (info && !signal.aborted) cachedInfos.set(cacheKey, { value: info, expiresAt: Date.now() + 5 * 60 * 1000 })
          } catch { options.signal.throwIfAborted() } finally { clearTimeout(timer); lookup.abort() }
        }
        availableEfforts = info?.reasoning?.efforts?.map(item => item.id)
        const supported = deepMode && effort === 'auto-low'
          ? ['medium', 'high', 'max'].map(id => info?.reasoning?.efforts.find(item => item.id === id)).find(Boolean)
          : effort === 'auto-low'
          ? ['none', 'off', 'minimal', 'low'].map(id => info?.reasoning?.efforts.find(item => item.id === id)).find(Boolean)
          : info?.reasoning?.efforts.find(item => item.id === effort)
        if (supported) route.reasoningEffort = supported.id
        else if (effort !== 'auto-low' && effort !== 'inherit') throw new Error('BROWSER_AGENT_REASONING_UNSUPPORTED: 当前模型未声明该推理档位，不发送不支持的参数')
      }
      try { (options.logger ?? logger)?.write('info', 'browser_agent.model_profile', { provider: route.provider, model: route.model,
        reasoningEffort: route.reasoningEffort, ...(availableEfforts?.length ? { availableEfforts } : {}), profile: deepMode ? 'deep' : effort, dedicatedRoute: useDedicatedAssessment || !!provider }) } catch { /* observer only */ }
      return runBrowserAgent(llm, route, { ...options, inputImages: undefined, imageAttachments, logger: options.logger ?? logger })
    }
  }
}
