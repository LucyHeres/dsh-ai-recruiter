import React, { useEffect, useState } from 'react'
import { ArrowRightIcon, MagnifyingGlassIcon } from '@radix-ui/react-icons'
import type { PositionOverview } from '../../shared/sourcing.js'
import { DEFAULT_POSITION_LIST_TYPE, POSITION_LIST_TYPES, type JobOption, type PositionListType } from '../../shared/workbench.js'
import { recruitmentPlatformForChannel, recruitmentPublishedChannels } from '../../shared/published-channels.js'
import { renderPlatformTag } from '../components/platform-tag.js'
import { SelectMenu } from '../components/select-menu.js'

type Rpc = <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>
const LIST_TYPE_OPTIONS = POSITION_LIST_TYPES.map(item => ({ value: String(item.value), label: item.label }))
const PINNED_STORAGE_KEY = 'dsh-ai-recruiter:pinned-positions:v1'

function VerticalPinIcon({ filled = false, className }: { filled?: boolean; className?: string }) {
  return filled
    ? <svg className={className} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5.2 2h5.6a.8.8 0 0 1 0 1.6h-.6l.35 3.65 1.68 1.48c.17.15.27.37.27.6v.47a.7.7 0 0 1-.7.7H8.75v3.45a.75.75 0 0 1-1.5 0V10.5H4.2a.7.7 0 0 1-.7-.7v-.47c0-.23.1-.45.27-.6l1.68-1.48.35-3.65h-.6a.8.8 0 0 1 0-1.6Z" /></svg>
    : <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5.2 2.25h5.6M6.1 2.25l-.35 4.4-1.75 1.7v1.15h8V8.35l-1.75-1.7-.35-4.4M8 9.5v4.5" /></svg>
}

function readPinnedIds(): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(PINNED_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0))]
  } catch {
    return []
  }
}

function writePinnedIds(ids: string[]) {
  try { globalThis.localStorage?.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids)) } catch {}
}

export function PositionHome({ rpc, onRecruit }: { rpc: Rpc; onRecruit: (position: JobOption) => void }) {
  const [positions, setPositions] = useState<PositionOverview[]>([])
  const [loading, setLoading] = useState(true), [error, setError] = useState(''), [query, setQuery] = useState(''), [revision, setRevision] = useState(0)
  const [listType, setListType] = useState<PositionListType>(DEFAULT_POSITION_LIST_TYPE)
  const [pinnedIdsState, setPinnedIds] = useState<string[]>(readPinnedIds())
  const pinnedIds = Array.isArray(pinnedIdsState) ? pinnedIdsState : []

  useEffect(() => {
    const abort = new AbortController(); let timer: ReturnType<typeof setTimeout>
    const load = async () => {
      try { const value = await rpc<PositionOverview[]>('positionOverview', { hireStatus: listType }, abort.signal); if (!abort.signal.aborted) { setPositions(value); setError('') } }
      catch (error) { if (!abort.signal.aborted) setError(error instanceof Error ? error.message : String(error)) }
      finally { if (!abort.signal.aborted) { setLoading(false); timer = setTimeout(load, 2000) } }
    }
    void load(); return () => { abort.abort(); clearTimeout(timer) }
  }, [rpc, listType, revision])

  const togglePin = (id: string) => {
    setPinnedIds(previous => {
      const list = Array.isArray(previous) ? previous : []
      const next = list.includes(id) ? list.filter(item => item !== id) : [id, ...list]
      writePinnedIds(next)
      return next
    })
  }

  const filtered = positions.filter(job => [job.name, job.city, job.department, job.code].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const pinnedSet = new Set(pinnedIds)
  const ordered = pinnedIds.length
    ? [
      ...pinnedIds.map(id => filtered.find(job => job.id === id)).filter((job): job is PositionOverview => !!job),
      ...filtered.filter(job => !pinnedSet.has(job.id)),
    ]
    : filtered
  const pinnedCount = pinnedIds.length ? ordered.filter(job => pinnedSet.has(job.id)).length : 0
  const lastPinnedIndex = pinnedCount > 0 && pinnedCount < ordered.length ? pinnedCount - 1 : -1
  const activeJobs = ordered.filter(job => !!job.activeKind)
  const currentTypeLabel = POSITION_LIST_TYPES.find(item => item.value === listType)?.label ?? '我的职位'

  return <section className="air-position-home" aria-label="职位列表">
    <div className="air-position-toolbar">
      <h2>职位列表 <span className="air-position-count">{positions.length}</span></h2>
      <div className="air-position-tools">
        <div className="air-position-filter-search">
          <SelectMenu
            id="air-position-list-type"
            label="职位列表类型"
            className="air-position-type-select"
            value={String(listType ?? DEFAULT_POSITION_LIST_TYPE)}
            options={LIST_TYPE_OPTIONS}
            onChange={value => {
              const next = Number(value) as PositionListType
              if (next === listType) return
              setListType(next); setPositions([]); setLoading(true); setError('')
            }}
          />
          <div className="air-position-search"><MagnifyingGlassIcon aria-hidden="true" /><input aria-label="搜索职位" placeholder="搜索职位、部门或城市" value={query} onChange={e => setQuery(e.target.value)} /></div>
        </div>
      </div>
    </div>

    {!!activeJobs.length && !error && <div className="air-position-active-strip" role="status">
      <div className="air-position-active-copy">
        <span className="air-position-active-lead"><span className="air-position-pulse-dot" aria-hidden="true" />{activeJobs.length} 个职位正在执行中</span>
        <span className="air-position-active-sep" aria-hidden="true">·</span>
        <span className="air-position-active-names">{activeJobs.map(job => `${job.name}（${job.activeKind === 'resume_import' ? '入库中' : '寻聘中'}）`).join('、')}</span>
      </div>
      <button type="button" className="air-position-active-link" onClick={() => onRecruit(activeJobs[0])}>查看实时进度 →</button>
    </div>}

    {error && <div className="air-position-error" role="alert"><b>职位读取失败</b><details><summary>查看原因</summary><p>{error}</p></details><button className="air-text-button" type="button" onClick={() => setRevision(v => v + 1)}>重试</button></div>}

    {!error && (ordered.length > 0 || loading) && <div className="air-position-table">
      <div className="air-position-columns" aria-hidden="true"><span>职位信息</span><span>已浏览</span><span>已沟通</span><span>有简历</span><span>已入库</span><span className="is-right">操作</span></div>
      <div className="air-position-list" aria-busy={loading}>
        {loading && !positions.length && <div className="air-position-loading" role="status" aria-label="正在读取职位列表">{[0,1,2,3].map(i => <div className="air-position-skeleton" key={i}><div><span className="air-skeleton" /><span className="air-skeleton" /></div>{[0,1,2,3].map(n => <span className="air-skeleton" key={n} />)}<span className="air-skeleton" /></div>)}</div>}
        {ordered.map((job, index) => {
          const pinned = pinnedSet.has(job.id)
          const pendingImport = Math.max(0, job.resumeCount - job.importedCount)
          const cardClass = `air-position-card${pinned ? ' is-pinned' : ''}${index === lastPinnedIndex ? ' is-last-pinned' : ''}${job.activeKind ? ' is-active' : ''}`
          const metaParts = [job.department, job.city, job.code ? `#${job.code}` : ''].filter((part): part is string => !!part)
          return <article className={cardClass} key={job.id} onClick={() => onRecruit(job)}>
            <div className="air-position-identity">
              <div className="air-position-title-row">
                <h3>{job.name}</h3>
                {job.hireStatus === 1 && <span className="air-position-closed">已关闭</span>}
                {job.activeKind && <span className={`air-position-running${job.activeKind === 'resume_import' ? ' is-import' : ''}`}><span className="air-position-pulse-dot" aria-hidden="true" />{job.activeKind === 'resume_import' ? '简历入库中' : '寻聘进行中'}</span>}
              </div>
              <div className="air-position-sub-row">
                <p>{metaParts.length ? metaParts.map((part, idx) => <span key={idx} className={part.startsWith('#') ? 'air-position-code' : undefined}>{part}</span>) : <span>部门与城市未填写</span>}</p>
                <span className="air-position-sub-sep" aria-hidden="true">|</span>
                {publishedChannels(job)}
              </div>
            </div>
            <dl className="air-position-metrics">
              {[
                { label: '已浏览', value: job.viewedCount, highlight: false },
                { label: '已沟通', value: job.greetedCount, highlight: false },
                { label: '有简历', value: job.resumeCount, highlight: pendingImport > 0 },
                { label: '已入库', value: job.importedCount, highlight: false },
              ].map(item => <div key={item.label}><dt>{item.label}</dt><dd className={!item.value ? 'is-zero' : item.highlight ? 'is-highlight' : undefined}>{item.value || '—'}</dd></div>)}
            </dl>
            <div className="air-position-action" onClick={event => event.stopPropagation()}>
              <button
                type="button"
                className={`air-position-pin-btn${pinned ? ' is-pinned' : ''}`}
                aria-label={pinned ? `取消置顶：${job.name}` : `置顶职位：${job.name}`}
                aria-pressed={pinned}
                title={pinned ? '取消置顶' : '置顶职位'}
                onClick={() => togglePin(job.id)}
              ><VerticalPinIcon filled={pinned} /></button>
              <button className={`air-position-enter-btn${job.activeKind ? ' is-running' : ''}`} type="button" onClick={() => onRecruit(job)}>{job.activeKind ? '看进度' : '去招聘'}<ArrowRightIcon aria-hidden="true" /></button>
            </div>
          </article>
        })}
      </div>
    </div>}

    {!ordered.length && !loading && !error && <div className="air-sourcing-empty"><h3>{query ? '没有找到匹配的职位' : `暂无「${currentTypeLabel}」的职位`}</h3><p>{query ? '试试职位名称、部门或工作城市。' : '可切换其他职位列表类型，或在薪人薪事维护职位后刷新。'}</p></div>}
  </section>
}

function publishedChannels(job: PositionOverview) {
  const channels = recruitmentPublishedChannels(job.publishedChannels ?? [])
  return <span className="air-position-platforms" aria-label="发布渠道">{channels.length
    ? channels.map(channel => renderPlatformTag(recruitmentPlatformForChannel(channel)!, { key: channel.id, className: 'air-position-platform-tag', title: channel.name }))
    : <span className="air-position-platform-empty">{job.publishedChannels ? '未关联招聘平台' : '发布渠道尚未读取，请重启薪灵后刷新'}</span>}</span>
}
