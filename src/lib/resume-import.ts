import { createHash } from 'node:crypto'
import { z } from 'zod'
import { BrowserClient, gatewayOutcome, unwrapToolResult } from './browser-client.js'
import { RecruitEngine } from './recruit-engine.js'
import type { XinClient } from './xin-client.js'
import { Store } from './store.js'
import { readUploadChannels } from './upload-options.js'
import { runResumeAgent } from './resume-agent.js'
import { AgentBrowserTools } from './agent-browser-tools.js'
import { releaseOwnedBrowser } from './browser-release.js'
import type { BrowserAgentRunner } from './host-browser-agent.js'
import { safeError } from './task-error.js'
import { resumeDiagnosis } from './resume-diagnosis.js'
import { logError, logKey, type DeveloperLog } from './developer-log.js'
import { selectReceivedResumes, matchesReceivedResume, type ReceivedResumeRecord } from './received-resume-store.js'
import { fetchReceivedResumeFile } from './received-resume-file.js'
import { recruitmentPlatform } from './platforms/registry.js'
import { assertPlatformTaskLogin } from './platform-login.js'
import type { SourcingJob } from '../shared/sourcing.js'
import { uploadReceivedFiles } from './received-resume-upload.js'
import { platformDefinition } from './platforms/catalog.js'
import { ENSURE_TIMEOUT_SECONDS, PLATFORMS, PLATFORM_KEYS, RESUME_DEFAULTS, RESUME_LIBRARIES, RESUME_LIBRARY_STATUSES, DELIVERY_TYPE_OPTIONS, type Platform, type WorkbenchJob, type ResumeOptions } from '../shared/workbench.js'
import type { WorkbenchTaskExecutor } from './task-executor.js'
import type { CapturedFile } from './file-transfer.js'
import { isLocalFileImported, listChannelImportedCandidates, recordChannelCandidateImported, recordLocalFileImported } from './resume-dedup-ledger.js'
import { matchOpenJobForAppliedPosition, normalizeJobTitle } from './resume-job-matcher.js'

/**
 * 表单入参。
 *
 * `destination` 仍是 `大库:小状态` 的字符串：人才库分类 ID 来自运行时接口，
 * 不能固化进枚举。`channel`/`delivery` 同样以字符串 id 传递，避免把 HTML
 * select 的空值语义混进数字字段。
 *
 * 身份字段统一 trim，并把空串折叠成「未提供」——表单在非内推/猎头渠道下会传
 * 空字符串，若不折叠就会被当成显式传入，触发渠道组合校验失败。
 */
const optionalId = z.string().max(64).optional()
  .transform(value => value?.trim())
  .transform(value => (value ? value : undefined))
export const resumeStartSpec = z.object({
  id: z.string().uuid(),
  platform: z.enum(PLATFORM_KEYS).optional(),
  platforms: z.array(z.enum(PLATFORM_KEYS)).min(1).max(PLATFORM_KEYS.length).optional(),
  jobMatchMode: z.enum(['auto', 'manual']).default('manual'),
  platformJobName: z.string().trim().min(1).max(200).optional(),
  jobId: z.string().min(1).max(64).optional(),
  destination: z.string().min(1).max(80),
  channel: z.string().min(1).max(16),
  delivery: z.string().min(1).max(8),
  recommenderId: optionalId,
  headhunterSupplierId: optionalId,
  limit: z.number().int().min(1).max(50),
  confirmed: z.literal(true),
}).strict().superRefine((value, ctx) => {
  if (!value.platform && !value.platforms?.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['platform'], message: '请至少选择一个招聘渠道' })
  }
  if (value.jobMatchMode === 'manual' && !value.jobId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['jobId'], message: '请选择入库目标职位' })
  }
})
export const localFilesStartSpec = z.object({
  id: z.string().uuid(),
  jobId: z.string().min(1).max(64),
  destination: z.string().min(1).max(80).default(RESUME_DEFAULTS.destination),
  channel: z.string().min(1).max(16).default(RESUME_DEFAULTS.channel),
  delivery: z.string().min(1).max(8).default(RESUME_DEFAULTS.delivery),
  recommenderId: optionalId,
  headhunterSupplierId: optionalId,
  fileNames: z.array(z.string().min(1).max(260)).min(1).max(50),
  resumeSource: z.literal('local_files'),
  confirmed: z.literal(true),
}).strict()
type ImportJob = WorkbenchJob & {
  kind: 'resume_import'
  jobId?: string
  destination: string
  channel: string
  delivery: string
  recommenderId?: string
  headhunterSupplierId?: string
  roundId?: string
  attachmentIds?: string[]
  fileNames?: string[]
}
export const receivedResumeStartSpec = z.object({ id: z.string().uuid(), jobId: z.string().min(1).max(64),
  roundId: z.union([z.literal('all'), z.string().uuid()]), attachmentIds: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(500),
  resumeSource: z.literal('platform_received'), confirmed: z.literal(true) }).strict()
const now = () => new Date().toISOString()

export class ResumeImport implements WorkbenchTaskExecutor {
  readonly kind = 'resume_import' as const
  readonly storagePrefix = 'resume-task-'
  private readonly pendingLocalFiles = new Map<string, CapturedFile[]>()
  constructor(private browser: BrowserClient, private store: Store, private xinOf: () => XinClient | null,
    private engineOf: (signal?: AbortSignal) => RecruitEngine, private readonly agentOf: () => BrowserAgentRunner, private readonly logger?: DeveloperLog) {}
  stageLocalFiles(taskId: string, files: CapturedFile[]) {
    this.pendingLocalFiles.set(taskId, files)
  }
  clearStagedLocalFiles(taskId: string) {
    this.pendingLocalFiles.delete(taskId)
  }
  create(request: unknown): ImportJob {
    if ((request as any)?.resumeSource === 'platform_received') {
      const input = receivedResumeStartSpec.parse(request)
      return { ...input, platform: 'liepin', destination: '1:10', channel: '', delivery: '1', kind: this.kind, status: 'queued',
        limit: new Set(input.attachmentIds).size, results: [], events: [], detail: '正在准备上传人才列表的附件简历', createdAt: now(), updatedAt: now() }
    }
    if ((request as any)?.resumeSource === 'local_files') {
      const input = localFilesStartSpec.parse(request)
      return { ...input, platform: PLATFORM_KEYS[0], jobMatchMode: 'manual', kind: this.kind, status: 'queued',
        limit: input.fileNames.length, results: [], events: [], detail: '正在准备上传本地简历文件', createdAt: now(), updatedAt: now() }
    }
    const input = resumeStartSpec.parse(request)
    const platforms = input.platforms?.length ? [...new Set(input.platforms)] : [input.platform!]
    return {
      ...input,
      platform: platforms[0]!,
      ...(platforms.length > 1 ? { platforms } : {}),
      kind: this.kind, status: 'queued', results: [], events: [], detail: '正在准备简历入库', createdAt: now(), updatedAt: now(),
    }
  }
  async options(signal?: AbortSignal): Promise<ResumeOptions> {
    const xin = this.xinOf()
    if (!xin) throw new Error('请先在薪灵完成薪人薪事授权')
    const init = await xin.call('extensionInit', {}, signal)
    if (!init.ok) throw new Error(`薪人薪事授权或职位读取失败：${init.failure.message}`)
    const rows = init.data?.positionNames
    if (!Array.isArray(rows) || rows.some((row: any) => typeof row.jobId !== 'string' || typeof row.jobName !== 'string')) throw new Error('职位列表格式不可识别')
    const jobs = rows.filter((row: any) => row.hireStatus === 0).map((row: any) => ({ id: row.jobId, label: [row.jobName, row.department, row.workCity, row.jobNo].filter(v => typeof v === 'string' && v).join(' · ') }))
    const destinations: ResumeOptions['destinations'] = [
      { id: '1:10', label: '新简历 · 未处理', resumeLibrary: RESUME_LIBRARIES.newResume, resumeLibraryStatus: RESUME_LIBRARY_STATUSES.pending },
      { id: '1:11', label: '新简历 · 待定', resumeLibrary: RESUME_LIBRARIES.newResume, resumeLibraryStatus: RESUME_LIBRARY_STATUSES.undetermined },
    ]
    const labels = await xin.call('destinationLabels', {}, signal)
    if (!labels.ok) throw new Error(`入库位置读取失败：${labels.failure.message}`)
    const walk = (nodes: any, path: string[] = []) => {
      if (!Array.isArray(nodes)) return
      for (const node of nodes) {
        const next = [...path, String(node.labelName ?? '')].filter(Boolean)
        if (node.hasAuth === 1) continue
        if (Array.isArray(node.children) && node.children.length) walk(node.children, next)
        else if (node.hasAuth === 0 && node.resumeType === RESUME_LIBRARIES.talentBank && Number.isInteger(node.typeStatus)) destinations.push({ id: `4:${node.typeStatus}`, label: next.join(' / '), resumeLibrary: RESUME_LIBRARIES.talentBank, resumeLibraryStatus: node.typeStatus })
      }
    }
    walk(labels.data)
    const channels = await readUploadChannels(xin, signal)
    return {
      jobs, destinations,
      channels,
      deliveries: DELIVERY_TYPE_OPTIONS.map(delivery => ({ ...delivery })),
      defaults: { ...RESUME_DEFAULTS, channel: channels.some(row => row.id === RESUME_DEFAULTS.channel) ? RESUME_DEFAULTS.channel : channels[0]?.id ?? '' },
    }
  }
  private async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const out = gatewayOutcome(unwrapToolResult(await this.browser.call(tool, args, undefined, signal)))
    if (out.status !== 'succeeded') throw new Error(`${out.status === 'unknown' ? 'BROWSER_OUTCOME_UNKNOWN: ' : ''}${out.error ?? '浏览器操作失败'}`)
    return out.output
  }
  /** 只读原任务标签页，不导航、不点击、不采集附件。 */
  async inspectPage(job: WorkbenchJob, signal?: AbortSignal) {
    if (job.kind !== this.kind || !job.tabId) throw new Error('该任务未记录招聘页面，请重新启动任务后检查')
    const page = await this.call('browser_snapshot', { tabId: job.tabId, viewportOnly: true,
      policy: { allowedOrigins: [...PLATFORMS[job.platform].origins] } }, signal)
    return resumeDiagnosis(page, 'page_check')
  }
  private async progress(job: ImportJob, phase: string, message: string, source?: 'model' | 'host') {
    job.phase = phase; job.detail = message; job.updatedAt = now()
    this.logger?.updateContext({ phase })
    this.logger?.write('info', 'task.progress', { taskId: job.id, kind: job.kind, platform: job.platform, phase, source: source ?? 'host', processed: job.results.length })
    job.events = [...(job.events ?? []), { at: now(), message, source: source ?? 'host' }].slice(-150)
    try { await this.store.put(`${this.storagePrefix}${job.id}`, job) }
    catch { throw new Error('TASK_STORAGE_UNAVAILABLE: 操作记录无法持久化，已停止') }
  }
  private async loadPlatformAdMap(platform: Platform, openJobs: readonly { id: string; label: string }[], signal: AbortSignal): Promise<Map<string, string>> {
    const map = new Map<string, string>()
    const xin = this.xinOf()
    if (!xin) return map
    const channelType = PLATFORMS[platform].channelType
    await Promise.all(openJobs.slice(0, 30).map(async item => {
      try {
        const res = await xin.call('jobAds', { jobId: item.id, channelType }, signal)
        if (!res.ok) return
        const rows = Array.isArray(res.data) ? res.data : Array.isArray((res.data as any)?.list) ? (res.data as any).list : []
        for (const row of rows) {
          const title = typeof row?.title === 'string' ? row.title : typeof row?.jobName === 'string' ? row.jobName : typeof row?.name === 'string' ? row.name : ''
          const normalizedTitle = normalizeJobTitle(title)
          if (normalizedTitle && !map.has(normalizedTitle)) map.set(normalizedTitle, item.id)
        }
      } catch { /* best-effort channel ad map */ }
    }))
    return map
  }
  async run(base: WorkbenchJob, signal: AbortSignal) {
    const job = base as ImportJob
    if (job.resumeSource === 'platform_received') return this.runReceived(job, signal)
    if (job.resumeSource === 'local_files') return this.runLocalFiles(job, signal)
    await this.store.locked('workbench-browser', async () => {
      let owned = false
      let ownedSession: { workflowTaskId?: string; taskId?: string } | undefined
      const targetPlatforms: Platform[] = job.platforms?.length ? job.platforms : [job.platform]
      const autoMatch = job.jobMatchMode === 'auto'
      let currentPolicy: { allowedOrigins: string[]; maxWrites: number } = { allowedOrigins: [...PLATFORMS[job.platform].origins], maxWrites: 1000 }
      try {
        await this.progress(job, 'preparing', '正在读取薪人薪事职位和入库权限')
        const options = await this.options(signal)
        const targetJob = autoMatch ? undefined : options.jobs.find(row => row.id === job.jobId)
        if (!autoMatch && !targetJob) throw new Error('目标职位已失效或无权限，请重新选择')
        if (autoMatch && !options.jobs.length) throw new Error('薪人薪事当前没有可用的在招职位')
        job.jobName = autoMatch ? '自动匹配在招职位' : targetJob!.label
        const destination = options.destinations.find(row => row.id === job.destination)
        if (!destination) throw new Error('入库位置已失效或无权限，请重新选择')
        job.destinationLabel = destination.label
        // 渠道、投递类型与身份字段在启动时重新解析一次：表单传的是字符串 id，
        // 真实数值以服务端选项为准，避免把失效或伪造的渠道值提交上去。
        const channel = options.channels.find(row => row.id === job.channel)
        if (!channel) throw new Error('来源渠道已失效，请重新选择')
        if (channel.requires === 'recommenderId' && !job.recommenderId) throw new Error('内推渠道需要填写内推人员工ID')
        if (channel.requires === 'headhunterSupplierId' && !job.headhunterSupplierId) throw new Error('猎头渠道需要填写猎头供应商ID')
        const delivery = options.deliveries.find(row => row.id === job.delivery)
        if (!delivery) throw new Error('投递类型已失效，请重新选择')
        const submission = {
          channelType: channel.channelType,
          deliveryType: delivery.deliveryType,
          ...(channel.requires === 'recommenderId' ? { recommenderId: job.recommenderId } : {}),
          ...(channel.requires === 'headhunterSupplierId' ? { headhunterSupplierId: job.headhunterSupplierId } : {}),
        }
        await this.call('browser_ensure', { timeoutSeconds: ENSURE_TIMEOUT_SECONDS }, signal)
        const state = await this.call('browser_status', {}, signal)
        if (!state.ready || state.workflowTaskId || state.executionOwner === 'remote' || (!state.available && !state.requiresBegin)) throw new Error('浏览器未就绪或被其他任务占用')
        ownedSession = await this.call('browser_begin', {}, signal); owned = true
        job.status = 'running'
        const tools = await this.browser.listTools(signal)
        const allPriorJobs = await this.store.list<WorkbenchJob>(this.storagePrefix)

        for (let channelIndex = 0; channelIndex < targetPlatforms.length; channelIndex++) {
          signal.throwIfAborted()
          const platform = targetPlatforms[channelIndex]!
          job.platform = platform
          if (channelIndex > 0) job.tabId = undefined
          const apiOrigins = platformDefinition(platform).communication?.apiOrigins ?? []
          currentPolicy = { allowedOrigins: [...new Set([...PLATFORMS[platform].origins, ...apiOrigins])], maxWrites: 1000 }
          if (targetPlatforms.length > 1) {
            await this.progress(job, 'preparing', `开始采集渠道（${channelIndex + 1}/${targetPlatforms.length}）：${PLATFORMS[platform].label}`)
          }
          const broker = new AgentBrowserTools(tools,
            (tool, args, callSignal) => this.call(tool, args, callSignal), { origins: currentPolicy.allowedOrigins, signal, confirmationId: `resume-${job.id}-${platform}`,
              observationFormat: 'dom',
              allow: info => !['browser.acquire_file', 'browser.capture_content', 'browser.close_tab'].includes(info._meta?.browserAgent?.capability ?? '') })
          const priorJobs = allPriorJobs.filter(prior => prior.id !== job.id && prior.platform === platform && Array.isArray(prior.results))
          const importedKeys = (await listChannelImportedCandidates(this.store, platform)).map(entry => ({ key: entry.candidateKey, name: entry.name }))
          const platformAdMap = autoMatch ? await this.loadPlatformAdMap(platform, options.jobs, signal) : undefined
          const resolveJob = autoMatch
            ? (appliedJobName?: string) => {
                const matched = matchOpenJobForAppliedPosition(appliedJobName, options.jobs, platformAdMap)
                return matched ? { jobId: matched.jobId, jobName: matched.jobName } : null
              }
            : undefined
          await runResumeAgent({
            job, agent: opts => this.agentOf()(opts), broker, signal, priorJobs, importedKeys, resolveJob,
            channelLimit: job.limit, logger: this.logger,
            goal: {
              entryUrl: platformDefinition(platform).receivedEntry,
              ...(autoMatch
                ? { jobMatchMode: 'auto', openJobNames: options.jobs.map(item => item.label),
                    start: '当前为自动匹配在招职位模式：请在平台「全部职位」下查看收到的简历，选择候选人时通过 appliedJobName 传入候选人投递的职位名，系统自动关联薪人薪事在招职位，未匹配的自动跳过。优先复用已有平台标签页。' }
                : { targetJob, start: '优先读取并复用已有平台标签页。根据实际页面进入收到的简历，不要重复打开已有平台页面。' }),
            },
            progress: (phase, message, source) => this.progress(job, phase, message, source),
            ingest: async (ref, page, result, executionSignal, resolvedJobId) => {
              const effectiveJobId = resolvedJobId || job.jobId
              if (!effectiveJobId) throw new Error('未能确定入库目标职位，已停止入库')
              const engine = this.engineOf(executionSignal ?? signal)
              const capture = await engine.capture({ tabId: job.tabId!, snapshotId: page.snapshotId, ref,
                documentId: page.documentId, mode: 'download', policy: currentPolicy }).catch(async error => {
                  if (/BROWSER_AGENT_INPUT_INVALID/.test(String(error))) throw new Error('当前薪招扩展不支持监听后点击下载，请配套更新薪招扩展至 3.2.38 或更新版本')
                  if (/FILE_DOWNLOAD_DENY_FAILED/.test(String(error))) {
                    this.logger?.write('warn', 'resume.attachment_capture_fallback', { mode: 'click', reason: 'FILE_DOWNLOAD_DENY_FAILED' })
                    return engine.capture({ tabId: job.tabId!, snapshotId: page.snapshotId, ref,
                      documentId: page.documentId, mode: 'click', policy: currentPolicy }).catch(fallbackError => {
                        throw new Error(`附件下载拦截失败（${safeError(fallbackError)}），请勿反复点击同一按钮；若无其他附件入口请调用 task_skip_candidate 跳过该候选人`)
                      })
                  }
                  throw error
                })
              this.logger?.write(capture.complete ? 'info' : 'warn', 'resume.attachment_captured', {
                complete: capture.complete, bytes: capture.size, captureKey: logKey(capture.captureId), captureStrategy: capture.captureStrategy,
              })
              if (!capture.complete || !capture.captureId) throw new Error('简历附件采集不完整，已停止入库')
              await this.progress(job, 'importing', `正在上传简历 ${result.name}`)
              const outcome = await engine.ingest({ taskId: job.id, onProgress: async ingestState => {
                const phase = ingestState.stage === 'saved' ? '已保存' : ingestState.error?.startsWith('文件上传已开始') ? '正在上传附件'
                  : ingestState.error?.startsWith('简历预上传已开始') ? '正在解析简历'
                  : ingestState.error?.startsWith('简历提交已开始') ? '正在提交入库'
                  : ingestState.stage === 'preuploaded' ? '简历解析完成' : ingestState.stage === 'uploaded' ? '附件已上传' : '正在处理'
                result.detail = phase; result.updatedAt = now()
                await this.progress(job, 'importing', `${result.name}：${phase}`)
              }, items: [{ captureId: capture.captureId, candidateKey: result.key, jobId: effectiveJobId,
                resumeLibrary: destination.resumeLibrary, resumeLibraryStatus: destination.resumeLibraryStatus, ...submission, skipIfRepeat: true }] })
              const saved = outcome.results[0]
              if (saved?.isRepeat) {
                result.stage = 'skipped'
                result.detail = '薪人薪事已存在相同简历，已自动跳过'
                await recordChannelCandidateImported(this.store, { platform, candidateKey: result.key, name: result.name, jobId: effectiveJobId, resumeId: saved.repeatResumeId })
              } else {
                result.stage = saved?.stage === 'saved' ? 'succeeded' : saved?.stage === 'unknown' ? 'unknown' : 'failed'
                result.detail = saved?.stage === 'saved'
                  ? `已上传到薪人薪事${result.matchedJobName ? `（${result.matchedJobName}）` : ''}${saved.resumeId ? `，简历编号 ${saved.resumeId}` : ''}`
                  : safeError(saved?.error ?? '未返回入库结果')
                if (result.stage === 'succeeded') {
                  await recordChannelCandidateImported(this.store, { platform, candidateKey: result.key, name: result.name, jobId: effectiveJobId, resumeId: saved?.resumeId })
                }
              }
              result.updatedAt = now()
              await this.progress(job, result.stage === 'unknown' ? 'finished' : 'reading', `${result.name}：${result.detail}`)
            },
          })
          if ((job.status as WorkbenchJob['status']) === 'unknown') break
        }
        if (targetPlatforms.length > 1 && (job.status as WorkbenchJob['status']) !== 'unknown') {
          const succeeded = job.results.filter(r => r.stage === 'succeeded').length
          const skipped = job.results.filter(r => r.stage === 'skipped').length
          const failed = job.results.filter(r => r.stage === 'failed').length
          job.status = failed ? 'failed' : job.results.length ? 'completed' : 'stopped'
          await this.progress(job, 'finished', `多渠道入库完成：新增 ${succeeded} 份，跳过 ${skipped} 份${failed ? `，失败 ${failed} 份` : ''}`)
        }
      } catch (error) {
        this.logger?.write(signal.aborted ? 'warn' : 'error', 'resume.interrupted', { taskId: job.id, phase: job.phase, aborted: signal.aborted, ...logError(error) })
        for (const result of job.results) if (result.stage === 'sending') { result.stage = job.phase === 'importing' ? 'unknown' : 'failed'; result.detail = job.phase === 'importing' ? '入库处理被中断，未自动重试' : '采集未完成，未提交入库'; result.updatedAt = now() }
        job.status = job.results.some(r => r.stage === 'unknown') ? 'unknown' : signal.aborted ? 'stopped' : 'failed'
        job.detail = signal.aborted ? '任务已停止' : safeError(error)
        if (job.tabId && !signal.aborted) {
          try {
            const page = await this.call('browser_snapshot', { tabId: job.tabId, viewportOnly: true, policy: currentPolicy }, signal)
            job.diagnosis = resumeDiagnosis(page, 'execution_error')
          } catch (diagnosisError) { this.logger?.write('warn', 'resume.diagnosis_unavailable', logError(diagnosisError)) }
        }
        await this.progress(job, 'finished', job.detail)
      } finally {
        if (owned) try { await releaseOwnedBrowser((tool, args, releaseSignal) => this.call(tool, args, releaseSignal), ownedSession) }
        catch (error) {
          this.logger?.write('warn', 'browser.release_failed', logError(error))
          await this.progress(job, 'finished', `${job.detail}；浏览器执行权释放未确认`)
        }
      }
    })
  }
  private async runLocalFiles(job: ImportJob, signal: AbortSignal) {
    const stagedFiles = this.pendingLocalFiles.get(job.id)
    try {
      await this.store.locked('workbench-browser', async () => {
        try {
          if (!stagedFiles?.length) throw new Error('本地简历文件已过期，请重新选择文件上传')
          await this.progress(job, 'preparing', '正在核对薪人薪事职位与入库权限')
          const options = await this.options(signal)
          const targetJob = options.jobs.find(row => row.id === job.jobId)
          if (!targetJob) throw new Error('目标职位已失效或无权限，请重新选择')
          job.jobName = targetJob.label
          const destination = options.destinations.find(row => row.id === job.destination) ?? options.destinations[0]
          if (!destination) throw new Error('入库位置已失效或无权限，请重新选择')
          job.destinationLabel = destination.label
          const channel = options.channels.find(row => row.id === job.channel) ?? options.channels[0]
          if (!channel) throw new Error('来源渠道已失效，请重新选择')
          if (channel.requires === 'recommenderId' && !job.recommenderId) throw new Error('内推渠道需要填写内推人员工ID')
          if (channel.requires === 'headhunterSupplierId' && !job.headhunterSupplierId) throw new Error('猎头渠道需要填写猎头供应商ID')
          const delivery = options.deliveries.find(row => row.id === job.delivery) ?? options.deliveries[0]
          if (!delivery) throw new Error('投递类型已失效，请重新选择')
          const submission = {
            channelType: channel.channelType,
            deliveryType: delivery.deliveryType,
            ...(channel.requires === 'recommenderId' ? { recommenderId: job.recommenderId } : {}),
            ...(channel.requires === 'headhunterSupplierId' ? { headhunterSupplierId: job.headhunterSupplierId } : {}),
          }
          job.status = 'running'
          const engine = this.engineOf(signal)
          let stoppedUnknown = false
          for (let i = 0; i < stagedFiles.length; i++) {
            signal.throwIfAborted()
            const file = stagedFiles[i]!
            const fileBytes = Buffer.from(await file.blob.arrayBuffer())
            const sha256 = createHash('sha256').update(fileBytes).digest('hex')
            const candidateKey = `local_${sha256.slice(0, 32)}`
            const captureId = `local-${i}-${sha256.slice(0, 16)}`
            const existing = await isLocalFileImported(this.store, targetJob.id, sha256)
            if (existing) {
              job.results[i] = { key: candidateKey, name: file.fileName, stage: 'skipped', detail: '本机已入库过相同文件，已自动跳过', updatedAt: now() }
              await this.progress(job, 'importing', `${i + 1}/${stagedFiles.length}：${file.fileName} · 已跳过（重复文件）`)
              continue
            }
            const result = { key: candidateKey, name: file.fileName, stage: 'sending' as const, detail: '正在上传并解析本地简历', attemptedAt: now(), updatedAt: now() }
            job.results[i] = result
            await this.progress(job, 'importing', `${i + 1}/${stagedFiles.length}：正在上传 ${file.fileName}`)
            const fileMap = new Map<string, CapturedFile>([[captureId, file]])
            const outcome = await engine.ingest({
              taskId: job.id,
              files: fileMap,
              items: [{
                captureId, candidateKey, jobId: targetJob.id,
                resumeLibrary: destination.resumeLibrary, resumeLibraryStatus: destination.resumeLibraryStatus,
                ...submission, name: file.fileName, skipIfRepeat: true,
              }],
            })
            const saved = outcome.results[0]
            if (saved?.isRepeat) {
              job.results[i] = { ...result, stage: 'skipped', detail: '薪人薪事已存在相同简历，已自动跳过', updatedAt: now() }
              await recordLocalFileImported(this.store, { sha256, jobId: targetJob.id, fileName: file.fileName, resumeId: saved.repeatResumeId })
            } else if (saved?.stage === 'saved') {
              job.results[i] = { ...result, stage: 'succeeded', detail: `已上传到薪人薪事${saved.resumeId ? `，简历编号 ${saved.resumeId}` : ''}`, updatedAt: now() }
              await recordLocalFileImported(this.store, { sha256, jobId: targetJob.id, fileName: file.fileName, resumeId: saved.resumeId })
            } else if (saved?.stage === 'unknown') {
              job.results[i] = { ...result, stage: 'unknown', detail: safeError(saved.error ?? '上传结果未知，已停止'), updatedAt: now() }
              stoppedUnknown = true
              await this.progress(job, 'finished', `${file.fileName}：${job.results[i]!.detail}`)
              break
            } else {
              job.results[i] = { ...result, stage: 'failed', detail: safeError(saved?.error ?? '上传失败'), updatedAt: now() }
            }
            await this.progress(job, 'importing', `${i + 1}/${stagedFiles.length}：${file.fileName} · ${job.results[i]!.detail}`)
          }
          const savedCount = job.results.filter(r => r.stage === 'succeeded').length
          const skippedCount = job.results.filter(r => r.stage === 'skipped').length
          const failedCount = job.results.filter(r => r.stage === 'failed').length
          job.status = stoppedUnknown ? 'unknown' : failedCount ? 'failed' : 'completed'
          await this.progress(job, 'finished', `本地上传结束：成功 ${savedCount} 份，跳过重复 ${skippedCount} 份${failedCount ? `，失败 ${failedCount} 份` : ''}`)
        } catch (error) {
          for (const result of job.results) if (result.stage === 'sending') { result.stage = 'unknown'; result.detail = '上传已中断，请先核对薪人薪事记录' }
          job.status = job.results.some(r => r.stage === 'unknown') ? 'unknown' : signal.aborted ? 'stopped' : 'failed'
          await this.progress(job, 'finished', signal.aborted ? '本地上传已停止' : safeError(error))
        }
      })
    } finally {
      this.pendingLocalFiles.delete(job.id)
    }
  }
  private async runReceived(job: ImportJob, signal: AbortSignal) {
    await this.store.locked('workbench-browser', async () => {
      try {
        await this.progress(job, 'preparing', '正在核对当前职位的附件和入库权限')
        const receivedJobId = job.jobId!
        const records = await selectReceivedResumes(this.store, receivedJobId, job.roundId!, job.attachmentIds!)
        const options = await this.options(signal)
        job.jobName = options.jobs.find(row => row.id === receivedJobId)?.label
        job.destinationLabel = '新简历 · 未处理'; job.status = 'running'
        const outcome = await uploadReceivedFiles({ store: this.store, engine: this.engineOf(signal), jobId: receivedJobId, records, options, signal,
          readFile: (row, readSignal) => this.receivedFile(row, readSignal),
          onResult: async (result, index) => {
            job.results[index] = result
            await this.progress(job, 'importing', `${index + 1}/${records.length}：${result.name} · ${result.detail}`)
          } })
        const saved = job.results.filter(r => r.stage === 'succeeded').length, skipped = job.results.filter(r => r.stage === 'skipped').length, failed = job.results.filter(r => r.stage === 'failed').length
        job.status = outcome.stopped ? 'unknown' : failed ? 'failed' : 'completed'
        await this.progress(job, 'finished', `附件上传结束：成功 ${saved} 份，已上传跳过 ${skipped} 份，失败 ${failed} 份${outcome.stopped ? '；已停止，请先核对薪人薪事记录' : ''}`)
      } catch (error) {
        for (const result of job.results) if (result.stage === 'sending') { result.stage = 'unknown'; result.detail = '上传已中断，请先核对薪人薪事记录' }
        job.status = job.results.some(r => r.stage === 'unknown') ? 'unknown' : signal.aborted ? 'stopped' : 'failed'
        await this.progress(job, 'finished', signal.aborted ? '附件上传已停止' : safeError(error))
      }
    })
  }

  /** Called only with an authorized stored selection and the workbench task lock held. */
  async receivedFile(row: ReceivedResumeRecord, signal: AbortSignal) {
    return fetchReceivedResumeFile({ store: this.store, row, signal, logger: this.logger, refresh: async (record, refreshSignal) => {
      const platform = recruitmentPlatform(record.platform), source = platform.receivedAttachment
      if (!source) throw new Error('当前平台暂不支持重新获取附件链接，请先同步平台简历')
      const jobs = await this.store.list<SourcingJob>('sourcing-')
      const candidate = jobs.flatMap(job => job.candidates ?? []).find(person => person.platformIdentity?.id === record.resumeId && matchesReceivedResume(person, record))
      if (!candidate) throw new Error('附件所属候选人记录不可用，请先同步平台简历')
      let owned: { workflowTaskId?: string; taskId?: string } | undefined, acquired = false
      try {
        await this.call('browser_ensure', { timeoutSeconds: ENSURE_TIMEOUT_SECONDS }, refreshSignal)
        const state = await this.call('browser_status', {}, refreshSignal)
        if (!state.ready || state.workflowTaskId || state.executionOwner === 'remote' || (!state.available && !state.requiresBegin)) throw new Error('浏览器未就绪或被其他任务占用')
        owned = await this.call('browser_begin', {}, refreshSignal); acquired = true
        await assertPlatformTaskLogin((tool, args, requestSignal) => this.call(tool, args ?? {}, requestSignal), record.platform, '重新获取附件链接', refreshSignal)
        const sync = platform.communicationSync
        const broker = new AgentBrowserTools(await this.browser.listTools(refreshSignal),
          (tool, args, requestSignal) => this.call(tool, args, requestSignal), { origins: sync?.origins ?? PLATFORMS[record.platform].origins,
            signal: refreshSignal, confirmationId: `resume-link-${record.id}`, hostTools: sync?.hostTools,
            observationFormat: 'dom', observationViewportOnly: true, observationWait: 'none', logger: this.logger })
        return await source.refresh(broker, candidate, record, this.store, refreshSignal, true)
      } finally {
        if (acquired) try { await releaseOwnedBrowser((tool, args, requestSignal) => this.call(tool, args, requestSignal), owned) }
        catch (error) { this.logger?.write('warn', 'browser.release_failed', logError(error)) }
      }
    } })
  }
}
