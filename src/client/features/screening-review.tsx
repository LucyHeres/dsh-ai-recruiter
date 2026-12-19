import React, { useEffect, useState } from 'react'
import { ChevronDownIcon, ReaderIcon } from '@radix-ui/react-icons'
import { SidePanel } from '../components/side-panel.js'
import { renderStarPill } from '../components/star-rating.js'
import { PLATFORMS } from '../../shared/workbench.js'
import type { ScreeningOutcome, ScreeningSummary, SourcingAssessment, SourcingCriterion, SourcingRequirements, SourcingRun } from '../../shared/sourcing.js'
import { formatStars, minimumScoreToStars, scoreToStars, sourcingMinimumScore } from '../../shared/sourcing-score.js'

type Rpc = <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>
type Props = { run: SourcingRun; rpc: Rpc }

const matchLabels = { match: '✓ 符合', partial: '◐ 部分符合', mismatch: '✕ 不符', unknown: '? 未提及' }

function tierBadge(criterion?: SourcingCriterion): { label: string; tone: 'key' | 'normal' | 'bonus' | 'verify' } | undefined {
  if (!criterion) return undefined
  if (criterion.tier === 'bonus') return { label: '加分', tone: 'bonus' }
  if (criterion.tier === 'must' || criterion.must) return { label: '关键', tone: 'key' }
  if (criterion.tier === 'verify') return { label: '核实', tone: 'verify' }
  if (criterion.tier === 'core') return criterion.weight >= 15 ? { label: '关键', tone: 'key' } : { label: '常规', tone: 'normal' }
  return undefined
}

function outcomeDisplay(outcome: ScreeningOutcome, minStars: number, running: boolean): { label: string; tone: 'pass' | 'fast-cut' | 'below' | 'filter' | 'pending' } {
  if (outcome === 'qualified') return { label: '已达标', tone: 'pass' }
  if (outcome === 'core_cutoff') return { label: '核心熔断跳过', tone: 'fast-cut' }
  if (outcome === 'low_score') return { label: `低于 ${minStars.toFixed(1)}★`, tone: 'below' }
  if (outcome === 'hard_conflict') return { label: '硬条件不符', tone: 'filter' }
  if (outcome === 'list_mismatch' || outcome === 'filter_mismatch') return { label: '条件不符', tone: 'filter' }
  if (outcome === 'list_unknown' || outcome === 'filter_unknown' || outcome === 'insufficient') return { label: '证据不足', tone: 'below' }
  if (outcome === 'unreadable' || outcome === 'assessment_timeout' || outcome === 'assessment_failed') return { label: '未完成评估', tone: 'below' }
  return { label: running ? '评估中' : '未完成', tone: 'pending' }
}

function fallbackReason(outcome: ScreeningOutcome): string {
  if (outcome === 'qualified') return '核心维度达标'
  if (outcome === 'core_cutoff') return '核心维度未达门槛，已快速跳过'
  if (outcome === 'low_score') return '综合评级低于本轮星级门槛'
  if (outcome === 'hard_conflict') return '存在与岗位硬性要求冲突的经历'
  if (outcome === 'list_mismatch' || outcome === 'filter_mismatch') return '基础条件不符合岗位要求'
  if (outcome === 'list_unknown' || outcome === 'filter_unknown') return '基础条件未展示或无法核验'
  if (outcome === 'insufficient') return '核心经历缺少可核验依据'
  if (outcome === 'unreadable') return '简历图片未完整识别，已跳过'
  if (outcome === 'assessment_timeout') return '评估超时，已跳过'
  if (outcome === 'assessment_failed') return '评估未通过核验，已跳过'
  return '初筛已通过，等待详情评估'
}

export function renderAssessments(assessments: SourcingAssessment[], requirements?: SourcingRequirements) {
  return <div className="air-sourcing-assessments">{assessments.map(row => {
    const criterion = requirements?.criteria.find(c => c.id === row.criterionId)
    const tier = criterion?.tier
    const badge = tierBadge(criterion)
    const isBonusHit = tier === 'bonus' && (row.state === 'match' || row.state === 'partial')
    const evidence = row.state === 'unknown' ? [] : [...new Set([row.quote, ...(row.evidenceQuotes ?? [])].filter(Boolean))]
    const stateText = isBonusHit ? (row.state === 'match' ? '★ 已加分' : '★ 部分加分') : matchLabels[row.state]
    return <details className="air-sourcing-assessment" key={row.criterionId}>
      <summary>
        <span>
          <b>{criterion?.label || row.criterionId}</b>
          {badge && <small className={`is-tier-${badge.tone}`}>{badge.label}</small>}
        </span>
        <span className="air-sourcing-assessment-result">
          <span className={`air-sourcing-match is-${row.state}${isBonusHit ? ' is-bonus' : ''}`}>{stateText}</span>
        </span>
        <ChevronDownIcon aria-hidden="true" />
      </summary>
      <div>
        <p>{row.reason || '暂无说明'}</p>
        {row.evidenceKind && row.state !== 'unknown' && <p className="air-sourcing-caption">
          {row.evidenceKind === 'inferred' ? '间接证据 · 基于相关经历推断' : '直接证据'}
          {row.confidence && ` · ${row.confidence === 'high' ? '高' : row.confidence === 'medium' ? '中' : '低'}置信度`}
        </p>}
        {evidence.map((quote, index) => <blockquote key={index}><small>候选人证据</small>{quote}</blockquote>)}
        {criterion?.quote && <p className="air-sourcing-evidence"><b>{tier ? '要求依据' : '职位依据'}</b>{criterion.quote}</p>}
        {(row.verificationQuestion || tier && row.state === 'unknown') && <p className="air-assessment-verify"><b>建议核实：</b>{row.verificationQuestion || `请结合具体工作或项目说明“${criterion?.label}”的实践。`}</p>}
      </div>
    </details>
  })}</div>
}

export function ScreeningButton({ run, rpc, openSignal = 0 }: Props & { openSignal?: number }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (openSignal > 0) setOpen(true)
  }, [openSignal])
  return <>
    <button type="button" className="air-text-button air-review-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <ReaderIcon aria-hidden="true" />筛选流水
    </button>
    {open && <SidePanel title="筛选流水" className="air-review-panel" onClose={() => setOpen(false)}>
      <ScreeningList run={run} rpc={rpc} />
    </SidePanel>}
  </>
}

function ScreeningList({ run, rpc }: Props) {
  const [rows, setRows] = useState<ScreeningSummary[]>()
  const [filter, setFilter] = useState<'all' | 'skipped' | 'qualified'>('all')
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const { jobId, id, scanned, evaluatedCount, skippedUnverified, status } = run
  const running = ['queued', 'running', 'stopping'].includes(status)
  const minStars = minimumScoreToStars(sourcingMinimumScore(run))

  useEffect(() => {
    const abort = new AbortController()
    setFailed(false)
    rpc<ScreeningSummary[]>('sourcingScreening', { jobId, id }, abort.signal)
      .then(data => { if (!abort.signal.aborted) setRows(data) })
      .catch(() => { if (!abort.signal.aborted) setFailed(true) })
    return () => abort.abort()
  }, [rpc, id, jobId, scanned, evaluatedCount, skippedUnverified, status, retry])

  const numbered = rows?.map((row, index) => ({ ...row, number: index + 1 }))
  const qualifiedTotal = numbered?.filter(row => row.outcome === 'qualified').length ?? 0
  const skippedTotal = numbered?.filter(row => !['qualified', 'pending'].includes(row.outcome)).length ?? 0
  const cutoffTotal = numbered?.filter(row => row.outcome === 'core_cutoff').length ?? 0
  const visible = numbered?.filter(row => filter === 'all' || (filter === 'qualified' ? row.outcome === 'qualified' : !['qualified', 'pending'].includes(row.outcome)))

  return <>
    <div className="air-review-toolbar">
      <p>{run.position?.name} · {new Date(run.createdAt).toLocaleString('zh-CN', { hour12: false })}</p>
      <p className="air-sourcing-caption">
        本轮门槛 {formatStars(minStars)}及以上 · 已初筛 {scanned ?? '—'} 人 · 达标 {qualifiedTotal} 人 · 未达标 {skippedTotal} 人{cutoffTotal > 0 ? `（含核心熔断快筛 ${cutoffTotal} 人）` : ''}
      </p>
      <div role="group" aria-label="按筛选结果查看">{([
        ['all', `全部${numbered ? `（${numbered.length}）` : ''}`],
        ['skipped', `未达标${numbered ? `（${skippedTotal}）` : ''}`],
        ['qualified', `已达标${numbered ? `（${qualifiedTotal}）` : ''}`],
      ] as const).map(([type, label]) =>
        <button type="button" key={type} aria-pressed={type === filter} onClick={() => setFilter(type)}>
          {label}
        </button>)}</div>
    </div>
    <div className="air-review-body">
      {failed && <p role="alert">读取筛选流水失败。<button type="button" className="air-text-button" onClick={() => setRetry(n => n + 1)}>重试</button></p>}
      {!failed && !rows && <p role="status">正在读取筛选流水…</p>}
      {!!rows?.length && !visible?.length && <p className="air-sourcing-caption">当前分类暂无记录。</p>}
      <div className="air-feed-list">
        {visible?.map(row => {
          const badge = outcomeDisplay(row.outcome, minStars, running)
          const stars = row.score == null ? undefined : scoreToStars(row.score)
          const reason = row.reason || fallbackReason(row.outcome)
          return <div key={row.key} className="air-feed-row">
            <div className="air-feed-who">
              <strong>{row.name || `匿名记录 ${row.number}`}</strong>
              <small>{PLATFORMS[row.platform].label}{row.sourceTab && ` · ${row.sourceTab}`}</small>
            </div>
            <div className="air-feed-stars">
              {stars != null
                ? renderStarPill(stars, { size: 11, tone: row.outcome === 'qualified' ? 'high' : 'low' })
                : <span className="air-feed-unscored">{row.outcome.startsWith('list_') ? '未进详情' : '未评级'}</span>}
            </div>
            <p className="air-feed-reason" title={reason}>{reason}</p>
            <span className={`air-feed-outcome is-${badge.tone}`}>{badge.label}</span>
          </div>
        })}
      </div>
    </div>
  </>
}
