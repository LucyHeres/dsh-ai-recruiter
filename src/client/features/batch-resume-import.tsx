import React, { useEffect, useRef, useState } from 'react'
import {
  ChevronDownIcon, Cross2Icon, FileTextIcon, GlobeIcon, PlayIcon, StopIcon, UploadIcon,
} from '@radix-ui/react-icons'
import {
  AUTO_MATCH_JOB_ID, PLATFORMS, PLATFORM_KEYS, RESUME_DEFAULTS,
  type Platform, type ResumeOptions, type WorkbenchJob, type WorkbenchState,
} from '../../shared/workbench.js'

type Rpc = <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>

interface QueuedLocalFile {
  id: string
  file: File
  name: string
  size: number
  tooLarge: boolean
}

const MAX_LOCAL_FILE_BYTES = 20 * 1024 * 1024
const ACCEPT_EXTENSIONS = '.pdf,.doc,.docx,.jpg,.jpeg,.png,.html,.htm,.txt'

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const formatTime = (value: string) => new Date(value).toLocaleString('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function taskTitle(job: WorkbenchJob): string {
  const sourceLabel = job.resumeSource === 'local_files'
    ? '本地上传'
    : job.platforms?.length
      ? job.platforms.map(p => PLATFORMS[p].label).join(' + ')
      : PLATFORMS[job.platform].label
  const jobLabel = job.jobName ? job.jobName.split('·')[0]?.trim() : job.jobMatchMode === 'auto' ? '自动匹配在招职位' : ''
  return jobLabel ? `${sourceLabel} · ${jobLabel}` : sourceLabel
}

export function BatchResumeImport({
  rpc, state, locked, busy, pending, blockingReason, onStartChannel, onStartLocal, onStop, onInspect,
}: {
  rpc: Rpc
  state?: WorkbenchState
  locked: boolean
  busy: string
  pending: boolean
  blockingReason: string
  onStartChannel: (settings: Record<string, unknown>) => void
  onStartLocal: (payload: {
    id: string
    jobId: string
    destination: string
    channel: string
    delivery: string
    recommenderId?: string
    headhunterSupplierId?: string
    files: { name: string; mimeType: string; base64: string }[]
  }) => Promise<void>
  onStop: (id: string) => void
  onInspect: (job: WorkbenchJob) => void
}) {
  const [mode, setMode] = useState<'channel' | 'local'>('channel')
  const [options, setOptions] = useState<ResumeOptions>()
  const [loadingOptions, setLoadingOptions] = useState(false)
  const [optionsError, setOptionsError] = useState('')

  // 渠道采集表单状态
  const [selectedChannels, setSelectedChannels] = useState<Platform[]>(['boss', 'liepin', 'job51'])
  const [channelJobId, setChannelJobId] = useState<string>(AUTO_MATCH_JOB_ID)
  const [limit, setLimit] = useState(20)

  // 本地上传表单状态
  const [localJobId, setLocalJobId] = useState('')
  const [localFiles, setLocalFiles] = useState<QueuedLocalFile[]>([])
  const [dragActive, setDragActive] = useState(false)
  const [readingFiles, setReadingFiles] = useState(false)
  const [localError, setLocalError] = useState('')
  const fileInputRef = useRef<HTMLInputElement>(null)

  // 共享高级选项
  const [destination, setDestination] = useState<string>(RESUME_DEFAULTS.destination)
  const [channel, setChannel] = useState<string>(RESUME_DEFAULTS.channel)
  const [delivery, setDelivery] = useState<string>(RESUME_DEFAULTS.delivery)
  const [recommenderId, setRecommenderId] = useState('')
  const [headhunterSupplierId, setHeadhunterSupplierId] = useState('')
  const seeded = useRef(false)

  async function loadOptions() {
    setLoadingOptions(true)
    setOptionsError('')
    try {
      const next = await rpc<ResumeOptions>('resumeOptions')
      setOptions(next)
      if (!seeded.current) {
        seeded.current = true
        setDestination(next.defaults.destination)
        setChannel(next.defaults.channel)
        setDelivery(next.defaults.delivery)
      }
      if (!localJobId && next.jobs.length > 0) {
        setLocalJobId(next.jobs[0]!.id)
      }
    } catch (error) {
      setOptions(undefined)
      seeded.current = false
      setOptionsError(error instanceof Error ? error.message : '读取职位与入库选项失败')
    } finally {
      setLoadingOptions(false)
    }
  }

  useEffect(() => { void loadOptions() }, [])

  const toggleChannel = (platform: Platform) => {
    setSelectedChannels(prev => prev.includes(platform) ? prev.filter(item => item !== platform) : [...prev, platform])
  }

  const appendFiles = (incoming: FileList | File[]) => {
    setLocalError('')
    const list = Array.from(incoming)
    if (!list.length) return
    setLocalFiles(prev => {
      const existingKeys = new Set(prev.map(item => `${item.name}:${item.size}`))
      const next = [...prev]
      for (const file of list) {
        if (next.length >= 50) break
        const dedupeKey = `${file.name}:${file.size}`
        if (existingKeys.has(dedupeKey)) continue
        existingKeys.add(dedupeKey)
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          name: file.name,
          size: file.size,
          tooLarge: file.size === 0 || file.size > MAX_LOCAL_FILE_BYTES,
        })
      }
      return next
    })
  }

  const removeFile = (id: string) => {
    setLocalFiles(prev => prev.filter(item => item.id !== id))
  }

  const selectedChannelOption = options?.channels.find(item => item.id === channel)
  const needsRecommender = selectedChannelOption?.requires === 'recommenderId'
  const needsSupplier = selectedChannelOption?.requires === 'headhunterSupplierId'
  const identityReady = (!needsRecommender || recommenderId.trim().length > 0)
    && (!needsSupplier || headhunterSupplierId.trim().length > 0)

  const validLimit = Number.isInteger(limit) && limit >= 1 && limit <= 50
  const disabledChannel = locked || loadingOptions
  const canStartChannel = !disabledChannel && !pending && selectedChannels.length > 0 && validLimit && identityReady
    && !!options && options.jobs.length > 0
    && (channelJobId === AUTO_MATCH_JOB_ID || options.jobs.some(item => item.id === channelJobId))
    && options.destinations.some(item => item.id === destination)
    && options.channels.some(item => item.id === channel)
    && options.deliveries.some(item => item.id === delivery)

  const validLocalFiles = localFiles.filter(item => !item.tooLarge)
  const localDisabled = !!busy || !!state?.activeJobId || loadingOptions || readingFiles
  const canStartLocal = !localDisabled && !pending && validLocalFiles.length > 0 && identityReady
    && !!options?.jobs.some(item => item.id === localJobId)

  const advancedSummary = [
    selectedChannelOption?.label,
    options?.deliveries.find(item => item.id === delivery)?.label,
    options?.destinations.find(item => item.id === destination)?.label,
  ].filter(Boolean).join(' · ')

  const recentImportJobs = (state?.jobs ?? []).filter(job => job.kind === 'resume_import').slice(0, 8)

  async function handleStartLocal() {
    if (!canStartLocal) return
    setReadingFiles(true)
    setLocalError('')
    try {
      const encoded = await Promise.all(validLocalFiles.map(async item => ({
        name: item.name,
        mimeType: item.file.type || 'application/octet-stream',
        base64: await fileToBase64(item.file),
      })))
      await onStartLocal({
        id: crypto.randomUUID(),
        jobId: localJobId,
        destination,
        channel,
        delivery,
        ...(recommenderId.trim() ? { recommenderId: recommenderId.trim() } : {}),
        ...(headhunterSupplierId.trim() ? { headhunterSupplierId: headhunterSupplierId.trim() } : {}),
        files: encoded,
      })
      setLocalFiles([])
    } catch (error) {
      setLocalError(error instanceof Error ? error.message : '本地文件读取或上传失败')
    } finally {
      setReadingFiles(false)
    }
  }

  return (
    <section className="air-batch-import" aria-label="批量简历入库">
      <div className="air-batch-header">
        <div className="air-mode-switch" role="tablist" aria-label="入库方式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'channel'}
            className={`air-mode-btn ${mode === 'channel' ? 'is-active' : ''}`}
            onClick={() => setMode('channel')}
          >
            <GlobeIcon aria-hidden="true" />
            从渠道采集
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'local'}
            className={`air-mode-btn ${mode === 'local' ? 'is-active' : ''}`}
            onClick={() => setMode('local')}
          >
            <UploadIcon aria-hidden="true" />
            上传本地简历
          </button>
        </div>
      </div>

      <div className="air-batch-grid">
        <div className="air-batch-card">
          {mode === 'channel' ? (
            <>
              <div className="air-batch-field">
                <div className="air-batch-field-head">
                  <span className="air-label">招聘渠道</span>
                </div>
                <div className="air-channel-checks" role="group" aria-label="选择招聘渠道">
                  {PLATFORM_KEYS.map(key => {
                    const selected = selectedChannels.includes(key)
                    return (
                      <label key={key} className={`air-channel-check ${disabledChannel ? 'is-disabled' : ''}`}>
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={disabledChannel}
                          onChange={() => toggleChannel(key)}
                        />
                        <span>{PLATFORMS[key].label}</span>
                      </label>
                    )
                  })}
                </div>
              </div>

              <div className="air-batch-row">
                <div className="air-batch-field">
                  <div className="air-batch-field-head">
                    <label className="air-label" htmlFor="air-batch-channel-job">入库目标职位</label>
                  </div>
                  <div className="air-select-wrap">
                    <select
                      id="air-batch-channel-job"
                      value={channelJobId}
                      disabled={disabledChannel || !options}
                      onChange={event => setChannelJobId(event.target.value)}
                    >
                      <option value={AUTO_MATCH_JOB_ID}>自动按投递职位匹配（全部职位）</option>
                      {(options?.jobs ?? []).map(item => (
                        <option key={item.id} value={item.id}>{item.label}</option>
                      ))}
                    </select>
                    <ChevronDownIcon aria-hidden="true" />
                  </div>
                </div>

                <div className="air-batch-field">
                  <div className="air-batch-field-head">
                    <label className="air-label" htmlFor="air-batch-limit">单渠道上限</label>
                  </div>
                  <div className={`air-number-field ${validLimit ? '' : 'is-invalid'}`}>
                    <input
                      id="air-batch-limit"
                      type="number"
                      min={1}
                      max={50}
                      step={1}
                      value={Number.isNaN(limit) ? '' : limit}
                      disabled={disabledChannel}
                      onChange={event => setLimit(event.target.value === '' ? NaN : Number(event.target.value))}
                    />
                    <span>份</span>
                  </div>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="air-batch-field">
                <div className="air-batch-field-head">
                  <label className="air-label" htmlFor="air-batch-local-job">入库目标职位</label>
                </div>
                <div className="air-select-wrap">
                  <select
                    id="air-batch-local-job"
                    value={localJobId}
                    disabled={localDisabled || !options}
                    onChange={event => setLocalJobId(event.target.value)}
                  >
                    <option value="">{loadingOptions ? '正在读取职位…' : options && !options.jobs.length ? '暂无可用的在招职位' : '请选择目标职位'}</option>
                    {(options?.jobs ?? []).map(item => (
                      <option key={item.id} value={item.id}>{item.label}</option>
                    ))}
                  </select>
                  <ChevronDownIcon aria-hidden="true" />
                </div>
              </div>

              <div className="air-batch-field">
                <div className="air-batch-field-head">
                  <span className="air-label">简历文件</span>
                  <span className="air-batch-meta">支持 PDF / DOC / DOCX / 图片，单文件不超过 20MB</span>
                </div>
                <div
                  className={`air-dropzone ${dragActive ? 'is-dragover' : ''}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => !localDisabled && fileInputRef.current?.click()}
                  onKeyDown={event => {
                    if ((event.key === 'Enter' || event.key === ' ') && !localDisabled) {
                      event.preventDefault()
                      fileInputRef.current?.click()
                    }
                  }}
                  onDragOver={event => { event.preventDefault(); if (!localDisabled) setDragActive(true) }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={event => {
                    event.preventDefault()
                    setDragActive(false)
                    if (!localDisabled && event.dataTransfer.files?.length) appendFiles(event.dataTransfer.files)
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept={ACCEPT_EXTENSIONS}
                    style={{ display: 'none' }}
                    onChange={event => {
                      if (event.target.files?.length) appendFiles(event.target.files)
                      event.target.value = ''
                    }}
                  />
                  <span className="air-dropzone-icon" aria-hidden="true"><UploadIcon /></span>
                  <div className="air-dropzone-title">点击选择或拖拽简历文件到此处</div>
                  <div className="air-dropzone-sub">最多一次上传 50 份</div>
                </div>

                {localFiles.length > 0 && (
                  <ul className="air-local-file-list" aria-label="待上传简历列表">
                    {localFiles.map(item => (
                      <li key={item.id} className={`air-local-file-item ${item.tooLarge ? 'is-invalid' : ''}`}>
                        <span className="air-local-file-main">
                          <FileTextIcon aria-hidden="true" />
                          <span className="air-local-file-name" title={item.name}>{item.name}</span>
                          <span className="air-local-file-size">{formatSize(item.size)}</span>
                        </span>
                        <span className="air-local-file-actions">
                          {item.tooLarge && <span className="air-file-badge is-error">超出限制</span>}
                          <button type="button" className="air-icon-button" aria-label={`移除 ${item.name}`} onClick={() => removeFile(item.id)}>
                            <Cross2Icon aria-hidden="true" />
                          </button>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}

          <details className="air-advanced">
            <summary>
              <span>高级选项</span>
              {advancedSummary && <span className="air-advanced-summary" title={advancedSummary}>{advancedSummary}</span>}
            </summary>
            <div className="air-field">
              <label className="air-label" htmlFor="air-batch-channel-src">来源渠道</label>
              <div className="air-select-wrap">
                <select id="air-batch-channel-src" value={channel} disabled={!options} onChange={event => setChannel(event.target.value)}>
                  {!options && <option value={RESUME_DEFAULTS.channel}>正在读取来源渠道…</option>}
                  {options?.channels.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                </select>
                <ChevronDownIcon aria-hidden="true" />
              </div>
            </div>
            {needsRecommender && (
              <div className="air-field">
                <label className="air-label" htmlFor="air-batch-recommender">内推人员工ID</label>
                <input
                  id="air-batch-recommender"
                  className="air-job-search"
                  placeholder="请输入内推人员工ID"
                  value={recommenderId}
                  maxLength={64}
                  onChange={event => setRecommenderId(event.target.value)}
                />
              </div>
            )}
            {needsSupplier && (
              <div className="air-field">
                <label className="air-label" htmlFor="air-batch-supplier">猎头供应商ID</label>
                <input
                  id="air-batch-supplier"
                  className="air-job-search"
                  placeholder="请输入猎头供应商ID"
                  value={headhunterSupplierId}
                  maxLength={64}
                  onChange={event => setHeadhunterSupplierId(event.target.value)}
                />
              </div>
            )}
            <div className="air-field">
              <label className="air-label" htmlFor="air-batch-delivery">投递类型</label>
              <div className="air-select-wrap">
                <select id="air-batch-delivery" value={delivery} disabled={!options} onChange={event => setDelivery(event.target.value)}>
                  {!options && <option value={RESUME_DEFAULTS.delivery}>正在读取投递类型…</option>}
                  {options?.deliveries.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                </select>
                <ChevronDownIcon aria-hidden="true" />
              </div>
            </div>
            <div className="air-field">
              <label className="air-label" htmlFor="air-batch-dest">上传位置</label>
              <div className="air-select-wrap">
                <select id="air-batch-dest" value={destination} disabled={!options} onChange={event => setDestination(event.target.value)}>
                  {!options && <option value={RESUME_DEFAULTS.destination}>正在读取上传位置…</option>}
                  {options?.destinations.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                </select>
                <ChevronDownIcon aria-hidden="true" />
              </div>
            </div>
          </details>

          {(optionsError || localError) && <div className="air-form-error" role="alert">{optionsError || localError}</div>}

          <div className="air-batch-footer">
            {mode === 'channel' ? (
              <>
                <span className="air-batch-summary">
                  {selectedChannels.length ? `已选 ${selectedChannels.length} 个渠道` : '请至少选择一个招聘渠道'}
                </span>
                <button
                  type="button"
                  className="air-button air-button-primary"
                  disabled={!canStartChannel}
                  title={blockingReason || '开始批量采集并入库'}
                  onClick={() => onStartChannel({
                    platforms: selectedChannels,
                    platform: selectedChannels[0],
                    jobMatchMode: channelJobId === AUTO_MATCH_JOB_ID ? 'auto' : 'manual',
                    ...(channelJobId !== AUTO_MATCH_JOB_ID ? { jobId: channelJobId } : {}),
                    destination,
                    channel,
                    delivery,
                    recommenderId: recommenderId.trim(),
                    headhunterSupplierId: headhunterSupplierId.trim(),
                    limit,
                    confirmed: true,
                  })}
                >
                  <PlayIcon aria-hidden="true" />
                  {busy === '启动任务' ? '正在启动…' : '开始批量入库'}
                </button>
              </>
            ) : (
              <>
                <span className="air-batch-summary">
                  {localFiles.length ? `已选 ${localFiles.length} 份，可上传 ${validLocalFiles.length} 份` : '尚未选择文件'}
                </span>
                <button
                  type="button"
                  className="air-button air-button-primary"
                  disabled={!canStartLocal}
                  onClick={() => void handleStartLocal()}
                >
                  <UploadIcon aria-hidden="true" />
                  {readingFiles || busy === '上传本地简历' ? '正在上传…' : `上传并入库${validLocalFiles.length ? `（${validLocalFiles.length}）` : ''}`}
                </button>
              </>
            )}
          </div>
        </div>

        <aside className="air-batch-side" aria-label="最近入库记录">
          <div className="air-batch-side-head">
            <h3>最近入库记录</h3>
          </div>
          {recentImportJobs.length === 0 ? (
            <div className="air-batch-side-empty">暂无入库记录</div>
          ) : (
            <ul className="air-batch-history">
              {recentImportJobs.map(job => {
                const isRunning = state?.activeJobId === job.id
                const succeeded = job.results.filter(r => r.stage === 'succeeded').length
                const skipped = job.results.filter(r => r.stage === 'skipped').length
                const failed = job.results.filter(r => r.stage === 'failed').length
                return (
                  <li key={job.id} className={`air-batch-history-item ${isRunning ? 'is-running' : ''}`}>
                    <button type="button" className="air-batch-history-btn" onClick={() => onInspect(job)}>
                      <div className="air-batch-history-title">{taskTitle(job)}</div>
                      <div className="air-batch-history-meta">
                        <span>{job.resumeSource === 'local_files' ? '本地文件' : '渠道采集'}</span>
                        <time dateTime={job.createdAt}>{formatTime(job.createdAt)}</time>
                      </div>
                      <div className="air-batch-history-stats">
                        {isRunning ? (
                          <span className="is-active-text">{job.detail || '正在处理…'}</span>
                        ) : (
                          <>
                            <span>新增 <b>{succeeded}</b></span>
                            <span>跳过 <b>{skipped}</b></span>
                            {failed > 0 && <span className="is-failed-text">失败 <b>{failed}</b></span>}
                          </>
                        )}
                      </div>
                    </button>
                    {isRunning && (
                      <div className="air-batch-history-stop">
                        <button type="button" className="air-button air-button-outline air-button-small" disabled={!!busy} onClick={() => onStop(job.id)}>
                          <StopIcon aria-hidden="true" />停止
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </aside>
      </div>
    </section>
  )
}
