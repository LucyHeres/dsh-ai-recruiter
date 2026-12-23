import { formatTokens, tokenTotal } from '../components/task-token-usage.js'
import React, { useEffect, useState } from 'react'
import type {
  DashboardHeatmap,
  DashboardPositionRow,
  DashboardRadarSeries,
  DashboardRange,
  DashboardRejectSlice,
  DashboardRoundBubble,
  DashboardScoreBucket,
  DashboardTokenBucket,
  DashboardTokenUsage,
  SourcingDashboardData,
} from '../../shared/sourcing-dashboard.js'
import type { JobOption } from '../../shared/workbench.js'
import { renderPlatformTag } from '../components/platform-tag.js'
import { renderStarPill } from '../components/star-rating.js'
import { minimumScoreToStars, scoreToStars, starsToMinimumScore } from '../../shared/sourcing-score.js'

type Rpc = <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>

interface TooltipPayload {
  title: string
  rows: { color: string; label: string; value: string }[]
}

interface TooltipState {
  payload: TooltipPayload
  x: number
  y: number
}

const fmtPct = (v: number | null) => (v === null ? '—' : `${v}%`)
const fmtNum = (v: number) => v.toLocaleString('zh-CN')
const compactCount = (n: number) => n >= 100_000_000 ? `${+(n / 100_000_000).toFixed(2)}亿`
  : n >= 10_000 ? `${+(n / 10_000).toFixed(2)}万` : fmtNum(Math.round(n))
const fmtTok = (n: number) => `${compactCount(n)} Tokens`

const TOKEN_SERIES = [
  { key: 'inputTokens' as const, label: '未缓存输入', color: '#5132A4' },
  { key: 'cacheReadTokens' as const, label: '缓存读取', color: '#8052E8' },
  { key: 'cacheWriteTokens' as const, label: '缓存写入', color: '#C4B5FD' },
  { key: 'outputTokens' as const, label: '输出', color: '#627EEA' },
]

const TOKEN_MODULE_LABEL: Record<string, string> = {
  browser_agent: '浏览器操作与评估',
  page_tool_agent: '页面工具调用',
  page_model: '页面分析',
}

function clampTooltip(x: number, y: number) {
  const maxX = typeof window !== 'undefined' ? window.innerWidth - 286 : 900
  return { x: Math.max(12, Math.min(maxX, x + 16)), y: Math.max(12, Math.min(typeof window !== 'undefined' ? window.innerHeight - 230 : y, y - 24)) }
}

export function SourcingDashboard({
  rpc,
  onStartSourcing,
  onOpenPosition,
}: {
  rpc: Rpc
  onStartSourcing: () => void
  onOpenPosition: (position: JobOption) => void
}) {
  const [range, setRange] = useState<DashboardRange>('7d')
  const [jobId, setJobId] = useState<string>('all')
  const [data, setData] = useState<SourcingDashboardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [reloadTick, setReloadTick] = useState(0)
  const [chart1Mode, setChart1Mode] = useState<'bubble' | 'heatmap'>('bubble')
  const [tokenMode, setTokenMode] = useState<'day' | 'platform' | 'model'>('day')
  const [hiddenTokenKeys, setHiddenTokenKeys] = useState<string[]>([])
  const [simThreshold, setSimThreshold] = useState(4.0)
  const [activeRadar, setActiveRadar] = useState<string | null>(null)
  const [tooltip, setTooltip] = useState<TooltipState | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    void rpc<SourcingDashboardData>('sourcingDashboard', {
      range,
      ...(jobId !== 'all' ? { jobId } : {}),
    }, controller.signal)
      .then(result => {
        if (!controller.signal.aborted) {
          setData(result)
          setError('')
        }
      })
      .catch(err => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [rpc, range, jobId, reloadTick])

  const showTip = (payload: TooltipPayload) => ({
    onMouseEnter: (e: React.MouseEvent) => {
      const pos = clampTooltip(e.clientX, e.clientY)
      setTooltip({ payload, ...pos })
    },
    onMouseMove: (e: React.MouseEvent) => {
      const pos = clampTooltip(e.clientX, e.clientY)
      setTooltip(prev => (prev ? { ...prev, ...pos } : { payload, ...pos }))
    },
    onMouseLeave: () => setTooltip(null),
  })

  const openJob = (row: DashboardPositionRow) => {
    onOpenPosition({
      id: row.id,
      name: row.name,
      label: row.name,
      department: row.department,
      city: row.city,
      platforms: row.platforms,
    })
  }

  const isEmpty = Boolean(data && data.roi.rounds === 0 && data.kpis.viewed === 0 && data.kpis.imported === 0)
  const simScoreCutoff = starsToMinimumScore(simThreshold)
  const baseScoreCutoff = starsToMinimumScore(4.0)
  const scoreTotal = data ? data.scoreBuckets.reduce((sum, b) => sum + b.count, 0) : 0
  const simPass = data ? data.scoreBuckets.filter(b => b.min >= simScoreCutoff).reduce((sum, b) => sum + b.count, 0) : 0
  const basePass = data ? data.scoreBuckets.filter(b => b.min >= baseScoreCutoff).reduce((sum, b) => sum + b.count, 0) : 0
  const simDiff = simPass - basePass

  return <section className="air-dash" aria-label="AI 寻聘数据看板">
    {/* 0. Standalone Content Filter Row (Exact approved layout) */}
    <div className="air-dash-toolbar">
      <div className="air-dash-title-group">
        <h2>AI 寻聘数据看板</h2>
        <span className="air-dash-pill is-violet">基于本机寻聘与入库数据</span>
      </div>
      <div className="air-dash-controls">
        <select
          className="air-dash-select"
          aria-label="筛选寻聘职位"
          value={jobId}
          onChange={e => { setJobId(e.target.value); setActiveRadar(null) }}
        >
          <option value="all">全部寻聘职位（{data?.jobOptions.length ?? 0} 个）</option>
          {(data?.jobOptions ?? []).map(opt => (
            <option key={opt.id} value={opt.id}>
              {opt.name}{opt.department ? ` · ${opt.department}` : ''}
            </option>
          ))}
        </select>
        <div className="air-dash-seg" role="tablist" aria-label="统计时间范围">
          {([
            { id: '7d', label: '近 7 天' },
            { id: '30d', label: '近 30 天' },
            { id: 'all', label: '全部' },
          ] as const).map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={range === item.id}
              className={`air-dash-seg-item ${range === item.id ? 'is-active' : ''}`}
              onClick={() => setRange(item.id)}
            >{item.label}</button>
          ))}
        </div>
        <button type="button" className="air-dash-primary-btn" onClick={onStartSourcing}>
          <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <path d="M8 3v10M3 8h10" strokeLinecap="round" />
          </svg>
          发起寻聘
        </button>
      </div>
    </div>

    {error && <div className="air-dash-error" role="alert">
      <span>数据看板加载失败：{error}</span>
      <button type="button" className="air-dash-link-btn" onClick={() => setReloadTick(v => v + 1)}>重试</button>
    </div>}

    {loading && !data ? <DashboardSkeleton /> : data && isEmpty ? (
      <div className="air-dash-card air-dash-empty">
        <div className="air-dash-empty-icon" aria-hidden="true">
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7">
            <path d="M10 2.5l2 4.8 4.8 2-4.8 2-2 4.8-2-4.8-4.8-2 4.8-2 2-4.8z" />
          </svg>
        </div>
        <h3>{range === 'all' ? '还没有本机 AI 寻聘记录' : `最近 ${range === '7d' ? '7 天' : '30 天'} 暂无寻聘记录`}</h3>
        <p>运行一次 AI 寻聘后，这里会自动统计扫描浏览、评分质量、平台效能与释放工时。</p>
        <div className="air-dash-empty-actions">
          {range !== 'all' && <button type="button" className="air-button air-button-outline" onClick={() => setRange('all')}>查看全部历史</button>}
          <button type="button" className="air-dash-primary-btn" onClick={onStartSourcing}>去发起 AI 寻聘</button>
        </div>
      </div>
    ) : data ? <>
      {/* 1. AI ROI Banner Card (Exact Scheme C design) */}
      <section className="air-dash-roi" aria-label="AI 寻聘人效回报">
        <div className="air-dash-roi-left">
          <div className="air-dash-roi-icon" aria-hidden="true">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M10 2.5l2 4.8 4.8 2-4.8 2-2 4.8-2-4.8-4.8-2 4.8-2 2-4.8z" />
            </svg>
          </div>
          <div>
            <div className="air-dash-roi-eyebrow">
              <span>本期 AI 寻聘官累计人效回报</span>
              <span
                className="air-dash-help-dot"
                aria-label="估算口径说明"
                {...showTip({
                  title: 'AI 释放工时估算口径',
                  rows: [
                    { color: '#3B82F6', label: `浏览 ${fmtNum(data.kpis.viewed)} 人`, value: '按 15 秒/人' },
                    { color: '#7C3AED', label: `精评 ${fmtNum(data.kpis.evaluated)} 人`, value: '按 2 分钟/人' },
                    { color: '#10B981', label: `打招呼与入库`, value: '按 1.5 分钟/人' },
                  ],
                })}
              >?</span>
            </div>
            <div className="air-dash-roi-headline air-dash-num">
              预估为 HR 释放 <span className="is-violet">{data.roi.savedHours} 小时</span> · 完成 <span className="is-emerald">{data.roi.imported} 份</span> 精准简历入库
            </div>
          </div>
        </div>

        <div className="air-dash-roi-metrics air-dash-num">
          <div className="air-dash-roi-stat">
            <span>累计运行轮次</span>
            <strong>{data.roi.rounds}<small>轮</small></strong>
          </div>
          <div className="air-dash-roi-divider" aria-hidden="true" />
          <div className="air-dash-roi-stat">
            <span>自动打招呼</span>
            <strong className="is-cyan">{data.roi.autoGreeted}<small>次</small></strong>
          </div>
          <div className="air-dash-roi-divider" aria-hidden="true" />
          <div className="air-dash-roi-stat">
            <span>达标平均星级</span>
            <strong className="is-violet">{data.roi.avgScore === null ? '—' : scoreToStars(data.roi.avgScore).toFixed(1)}{data.roi.avgScore !== null && <small>★</small>}</strong>
          </div>
          <div className="air-dash-roi-divider" aria-hidden="true" />
          <div
            className="air-dash-roi-stat air-dash-roi-token"
            {...showTip({
              title: `Token 消耗明细（${data.tokenUsage.turns} 次调用）`,
              rows: [
                ...TOKEN_SERIES.map(s => ({ color: s.color, label: s.label, value: formatTokens(data.tokenUsage[s.key]) })),
                ...(data.tokenUsage.reasoningTokens > 0
                  ? [{ color: '#94A3B8', label: '其中推理', value: formatTokens(data.tokenUsage.reasoningTokens) }]
                  : []),
                ...(data.tokenUsage.missingUsageTurns > 0
                  ? [{ color: '#F59E0B', label: '未返回用量', value: `${data.tokenUsage.missingUsageTurns} 次` }]
                  : []),
              ],
            })}
          >
            <span>Token 消耗</span>
            <strong>
              {data.tokenUsage.turns > data.tokenUsage.missingUsageTurns ? `${fmtTok(data.tokenUsage.totalTokens)}${data.tokenUsage.missingUsageTurns > 0 ? '*' : ''}` : '—'}
              {data.tokenUsage.cacheRate !== null && <small>命中 {Math.round(data.tokenUsage.cacheRate)}%</small>}
            </strong>
          </div>
        </div>
      </section>

      {/* 2. 4-Col KPI Strip */}
      <section className="air-dash-grid-4" aria-label="核心寻聘指标">
        <div className="air-dash-card air-dash-kpi">
          <div className="air-dash-kpi-top">
            <span>AI 扫描浏览</span>
            {data.kpis.viewedDeltaPct !== null && (
              <span className="air-dash-pill is-blue air-dash-num">
                {data.kpis.viewedDeltaPct >= 0 ? '+' : ''}{data.kpis.viewedDeltaPct}%
              </span>
            )}
          </div>
          <div className="air-dash-kpi-val air-dash-num">{fmtNum(data.kpis.viewed)}<small>人</small></div>
          <div className="air-dash-kpi-sub air-dash-num">初筛拦截 <b>{fmtNum(data.kpis.listRejected)}</b> 人</div>
        </div>

        <div className="air-dash-card air-dash-kpi">
          <div className="air-dash-kpi-top">
            <span>AI 达标推荐</span>
            <span className="air-dash-pill is-violet air-dash-num">{fmtPct(data.kpis.qualifiedRate)}</span>
          </div>
          <div className="air-dash-kpi-val air-dash-num">{fmtNum(data.kpis.qualified)}<small>人</small></div>
          <div className="air-dash-kpi-sub air-dash-num">评估 {fmtNum(data.kpis.evaluated)} 人 · 均星 <b className="is-violet">{data.roi.avgScore === null ? '—' : `${scoreToStars(data.roi.avgScore).toFixed(1)}★`}</b></div>
        </div>

        <div className="air-dash-card air-dash-kpi">
          <div className="air-dash-kpi-top">
            <span>已打招呼触达</span>
            <span className="air-dash-pill is-emerald air-dash-num">{fmtPct(data.kpis.greetRate)}</span>
          </div>
          <div className="air-dash-kpi-val air-dash-num">{fmtNum(data.kpis.greeted)}<small>人</small></div>
          <div className="air-dash-kpi-sub air-dash-num">自动发出 <b className="is-cyan">{fmtNum(data.kpis.autoGreeted)}</b> 次</div>
        </div>

        <div className="air-dash-card air-dash-kpi">
          <div className="air-dash-kpi-top">
            <span>收简历 / 入库</span>
            <span className="air-dash-pill is-emerald air-dash-num">回复 {fmtPct(data.kpis.resumeRate)}</span>
          </div>
          <div className="air-dash-kpi-val air-dash-num">{fmtNum(data.kpis.resumes)}<small>→ {fmtNum(data.kpis.imported)} 入库</small></div>
          <div className="air-dash-kpi-sub air-dash-num">入库完成率 <b className="is-emerald">{fmtPct(data.kpis.importRate)}</b></div>
        </div>
      </section>

      {/* 3. Two-Column Row 1: Round Bubble / Heatmap  +  Centered Trapezoid Funnel */}
      <section className="air-dash-grid-2">
        <div className="air-dash-card air-dash-panel">
          <div className="air-dash-panel-head">
            <h3>{chart1Mode === 'bubble' ? '单轮寻聘效能气泡图' : 'AI 寻聘活跃热力图'}</h3>
            <div className="air-dash-seg">
              <button type="button" className={`air-dash-seg-item ${chart1Mode === 'bubble' ? 'is-active' : ''}`} onClick={() => setChart1Mode('bubble')}>轮次气泡</button>
              <button type="button" className={`air-dash-seg-item ${chart1Mode === 'heatmap' ? 'is-active' : ''}`} onClick={() => setChart1Mode('heatmap')}>活跃热力</button>
            </div>
          </div>
          {chart1Mode === 'bubble'
            ? <RoundBubbleChart bubbles={data.roundBubbles} showTip={showTip} />
            : <CalendarHeatmap heatmap={data.heatmap} showTip={showTip} />}
        </div>

        <div className="air-dash-card air-dash-panel">
          <div className="air-dash-panel-head">
            <h3>寻聘全链路转化漏斗</h3>
            <span className="air-dash-panel-meta">6 环节梯形转化</span>
          </div>
          <TrapezoidFunnel kpis={data.kpis} showTip={showTip} />
        </div>
      </section>

      {/* 4. Two-Column Row 2: Score Density + Threshold Slider  +  Nested Reject Donut */}
      <section className="air-dash-grid-2">
        <div className="air-dash-card air-dash-panel">
          <div className="air-dash-panel-head">
            <div className="air-dash-head-left">
              <h3>AI 星级分布与门槛试算</h3>
              <span className="air-dash-pill is-violet air-dash-num">
                {simPass}人{simDiff !== 0 ? ` (${simDiff > 0 ? '+' : ''}${simDiff})` : ''}
              </span>
            </div>
            <label className="air-dash-slider-wrap">
              <span>试算</span>
              <input
                type="range"
                className="air-dash-slider"
                min={3}
                max={5}
                step={0.5}
                value={simThreshold}
                onChange={e => setSimThreshold(Number(e.target.value))}
              />
              <strong className="air-dash-num">{simThreshold.toFixed(1)}★</strong>
            </label>
          </div>
          {scoreTotal > 0
            ? <ScoreDensityChart buckets={data.scoreBuckets} threshold={simThreshold} showTip={showTip} />
            : <div className="air-dash-chart-empty">暂无已评级的候选人分布数据</div>}
        </div>

        <div className="air-dash-card air-dash-panel">
          <div className="air-dash-panel-head">
            <h3>AI 筛除归因（双层环图）</h3>
            <span className="air-dash-panel-meta">内环初筛/精评 · 外环明细</span>
          </div>
          <NestedRejectDonut inner={data.rejectInner} outer={data.rejectOuter} showTip={showTip} />
        </div>
      </section>

      {/* 5. Two-Column Row 3: 3-Platform 5D Radar  +  AI Penetration Polar Rings */}
      <section className="air-dash-grid-2">
        <div className="air-dash-card air-dash-panel">
          <div className="air-dash-panel-head">
            <h3>三平台综合效能雷达</h3>
            <span className="air-dash-panel-meta">点右侧卡片聚焦平台</span>
          </div>
          <PlatformRadar
            axes={data.radarAxes}
            series={data.radarSeries}
            activeId={activeRadar}
            onToggle={id => setActiveRadar(prev => (prev === id ? null : id))}
            showTip={showTip}
          />
        </div>

        <div className="air-dash-card air-dash-panel">
          <div className="air-dash-panel-head">
            <h3>AI 功能渗透与健康度</h3>
            <span className="air-dash-pill is-emerald">极坐标环</span>
          </div>
          <PolarActivityRings data={data} showTip={showTip} />
        </div>
      </section>

      {/* 5.5 Token Usage Analytics Card */}
      <section className="air-dash-card air-dash-panel" aria-label="Token 消耗趋势">
        <div className="air-dash-panel-head">
          <div className="air-dash-head-left">
            <h3>Token 消耗趋势</h3>
            {data.tokenUsage.cacheRate !== null && (
              <span className="air-dash-pill is-blue air-dash-num">缓存命中 {data.tokenUsage.cacheRate}%</span>
            )}
            {data.tokenUsage.missingUsageTurns > 0 && (
              <span className="air-dash-pill is-amber air-dash-num">未返回用量：{data.tokenUsage.missingUsageTurns} 次</span>
            )}
          </div>
          <div className="air-dash-seg" role="tablist" aria-label="Token 消耗分组维度">
            {([
              { id: 'day', label: '按日期' },
              { id: 'platform', label: '按平台' },
              { id: 'model', label: '按模型' },
            ] as const).map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tokenMode === item.id}
                className={`air-dash-seg-item ${tokenMode === item.id ? 'is-active' : ''}`}
                onClick={() => setTokenMode(item.id)}
              >{item.label}</button>
            ))}
          </div>
        </div>
        <TokenUsagePanel
          usage={data.tokenUsage}
          mode={tokenMode}
          hiddenKeys={hiddenTokenKeys}
          onToggleKey={key => setHiddenTokenKeys(prev => prev.includes(key)
            ? prev.filter(k => k !== key)
            : (prev.length < TOKEN_SERIES.length - 1 ? [...prev, key] : prev))}
          showTip={showTip}
        />
      </section>

      {/* 6. Position Sourcing Ranking Table */}
      <section className="air-dash-card air-dash-table-card" aria-label="职位寻聘效果排行">
        <div className="air-dash-table-head">
          <div className="air-dash-head-left">
            <h3>职位寻聘效果排行</h3>
            {jobId !== 'all' && (
              <button type="button" className="air-dash-link-btn" onClick={() => setJobId('all')}>恢复全部职位</button>
            )}
          </div>
          <span className="air-dash-panel-meta">点击职位行联动筛选全部 6 张图表</span>
        </div>
        {data.positions.length ? (
          <div className="air-dash-table-wrap">
            <table className="air-dash-table air-dash-num">
              <thead>
                <tr>
                  <th>职位名称</th>
                  <th>平台</th>
                  <th className="is-right">浏览</th>
                  <th className="is-right">AI 达标</th>
                  <th className="is-right">打招呼</th>
                  <th className="is-right">简历 / 入库</th>
                  <th className="is-right">达标均星</th>
                  <th className="is-right">Token 消耗</th>
                  <th className="is-right">操作</th>
                </tr>
              </thead>
              <tbody>
                {data.positions.map(pos => {
                  const selected = jobId === pos.id
                  return (
                    <tr
                      key={pos.id}
                      className={selected ? 'is-selected' : ''}
                      onClick={() => setJobId(prev => (prev === pos.id ? 'all' : pos.id))}
                    >
                      <td>
                        <div className="air-dash-pos-name">{pos.name}</div>
                        <div className="air-dash-pos-meta">{[pos.department, pos.city].filter(Boolean).join(' · ') || '在招职位'} · 门槛 {minimumScoreToStars(pos.threshold).toFixed(1)}★+</div>
                      </td>
                      <td>
                        <div className="air-dash-pos-platforms">
                          {pos.platforms.map(p => renderPlatformTag(p, { key: p }))}
                        </div>
                      </td>
                      <td className="is-right">{pos.viewed}</td>
                      <td className="is-right is-violet"><strong>{pos.qualified}</strong></td>
                      <td className="is-right is-cyan">{pos.greeted}</td>
                      <td className="is-right">
                        <strong className="is-emerald">{pos.resumes}</strong> / {pos.imported}
                        {pos.replyRate !== null && <span className="air-dash-pill is-emerald air-dash-inline-pill">{pos.replyRate}%</span>}
                      </td>
                      <td className="is-right">{pos.avgScore === null ? '—' : renderStarPill(scoreToStars(pos.avgScore), { size: 11 })}</td>
                      <td
                        className="is-right"
                        {...(pos.tokens ? showTip({
                          title: `${pos.name} · Token 拆解（${pos.tokens.turns} 次调用）`,
                          rows: [
                            ...TOKEN_SERIES.map(s => ({ color: s.color, label: s.label, value: formatTokens(pos.tokens![s.key]) })),
                            ...(pos.tokens.reasoningTokens > 0
                              ? [{ color: '#94A3B8', label: '其中推理', value: formatTokens(pos.tokens.reasoningTokens) }]
                              : []),
                            ...(pos.tokens.missingUsageTurns > 0
                              ? [{ color: '#F59E0B', label: '未返回用量', value: `${pos.tokens.missingUsageTurns} 次` }]
                              : []),
                          ],
                        }) : {})}
                      >
                        {pos.tokens && pos.tokens.turns > pos.tokens.missingUsageTurns ? (
                          <div className="air-dash-pos-token">
                            <strong>{fmtTok(pos.tokens.totalTokens)}{pos.tokens.missingUsageTurns > 0 ? '*' : ''}</strong>
                            <small>
                              {pos.tokens.cacheRate !== null ? `命中 ${Math.round(pos.tokens.cacheRate)}%` : `${pos.tokens.turns} 次调用`}
                              {pos.imported > 0 ? ` · ${fmtTok(pos.tokens.totalTokens / pos.imported)}/份` : ''}
                            </small>
                          </div>
                        ) : <span className="air-dash-muted">—</span>}
                      </td>
                      <td className="is-right">
                        <button
                          type="button"
                          className="air-dash-link-btn"
                          onClick={e => { e.stopPropagation(); openJob(pos) }}
                        >去寻聘 →</button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : <div className="air-dash-chart-empty">当前时间范围内没有职位寻聘记录</div>}
      </section>
    </> : null}

    {tooltip && (
      <div className="air-dash-tooltip" style={{ left: tooltip.x, top: tooltip.y }} role="tooltip">
        <div className="air-dash-tooltip-title air-dash-num">{tooltip.payload.title}</div>
        <div className="air-dash-tooltip-rows">
          {tooltip.payload.rows.map((row, idx) => (
            <div key={idx} className="air-dash-tooltip-row">
              <span><i style={{ background: row.color }} />{row.label}</span>
              <strong className="air-dash-num">{row.value}</strong>
            </div>
          ))}
        </div>
      </div>
    )}
  </section>
}

// ============================================================================
// 6 ECHARTS-STYLE INTERACTIVE SVG CHARTS
// ============================================================================

function TokenUsagePanel({
  usage,
  mode,
  hiddenKeys,
  onToggleKey,
  showTip,
}: {
  usage: DashboardTokenUsage
  mode: 'day' | 'platform' | 'model'
  hiddenKeys: string[]
  onToggleKey: (key: string) => void
  showTip: TipBinder
}) {
  if (usage.turns === 0) {
    return <div className="air-dash-chart-empty">暂无 Token 统计记录（统计仅覆盖插件自身发起的模型调用，运行新任务后自动累计）</div>
  }

  const activeSeries = TOKEN_SERIES.filter(s => !hiddenKeys.includes(s.key))
  const buckets: DashboardTokenBucket[] = mode === 'day'
    ? usage.byDay
    : mode === 'platform'
      ? usage.byPlatform
      : usage.byModel.map(m => ({
        key: m.model,
        label: m.model,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        outputTokens: m.outputTokens,
        reasoningTokens: m.reasoningTokens,
        turns: m.turns,
        missingUsageTurns: m.missingUsageTurns,
      }))

  const sumBucket = (b: DashboardTokenBucket) => activeSeries.reduce((acc, s) => acc + b[s.key], 0)
  const maxVal = Math.ceil(Math.max(1, ...buckets.map(sumBucket)) / 4) * 4
  const labelWidth = Math.max(112, ...buckets.map(b => formatTokens(tokenTotal(b)).length * 7 + 8))
  const w = Math.max(520, 88 + buckets.length * labelWidth), h = 222, pL = 74, pR = 14, pT = 32, pB = 30
  const cw = w - pL - pR, ch = h - pT - pB
  const step = buckets.length ? cw / buckets.length : cw
  const barW = Math.min(44, Math.max(16, step * 0.56))
  const totalForShare = usage.totalTokens || 1
  const modelColors = ['#8052E8', '#627EEA', '#A58AF1', '#5132A4', '#C4B5FD']

  return (
    <div className="air-dash-token-grid">
      <div className="air-dash-token-chart">
        <div className="air-dash-token-legend-row">
          <div className="air-dash-token-legend">
            {TOKEN_SERIES.map(s => {
              const hidden = hiddenKeys.includes(s.key)
              return (
                <button
                  key={s.key}
                  type="button"
                  className={`air-dash-token-legend-btn ${hidden ? 'is-off' : ''}`}
                  aria-pressed={!hidden}
                  onClick={() => onToggleKey(s.key)}
                >
                  <i style={{ background: s.color }} />
                  <span>{s.label}</span>
                </button>
              )
            })}
          </div>
          <span className="air-dash-panel-meta air-dash-num">
            {usage.missingUsageTurns ? '已统计' : '合计'} {usage.turns === usage.missingUsageTurns ? '—' : formatTokens(usage.totalTokens)} · {usage.turns} 次调用
          </span>
        </div>

        {buckets.length ? (
          <div className="air-token-scroll" key={mode}>
          <svg viewBox={`0 0 ${w} ${h}`} className="air-dash-svg" style={{ height: h, minWidth: w }} role="img" aria-label="Token 消耗堆叠柱状图">
            <text x={pL - 8} y={13} textAnchor="end" fill="var(--air-muted)" fontSize={11}>Tokens</text>
            {[0, 0.25, 0.5, 0.75, 1].map(f => {
              const y = pT + ch * (1 - f)
              return (
                <g key={f}>
                  <line
                    x1={pL}
                    y1={y}
                    x2={w - pR}
                    y2={y}
                    stroke="var(--dash-line)"
                    strokeDasharray={f === 0 ? undefined : '3 3'}
                  />
                  <text x={pL - 8} y={y + 4} textAnchor="end" fill="#94A3B8" fontSize={12}>
                    {compactCount(maxVal * f)}
                  </text>
                </g>
              )
            })}
            {buckets.map((b, i) => {
              const cx = pL + step * i + step / 2
              const x = cx - barW / 2
              let yCursor = pT + ch
              const total = b.turns === b.missingUsageTurns ? '用量未返回' : formatTokens(tokenTotal(b))
              const labelText = b.label.length > 14 ? `${b.label.slice(0, 13)}…` : b.label
              return (
                <g
                  key={b.key}
                  className="air-dash-token-bar"
                  aria-label={`${b.label}，${total}，${b.turns} 次调用`}
                  {...showTip({
                    title: `${b.label} · ${b.turns} 次调用`,
                    rows: [
                      { color: 'var(--air-accent)', label: b.missingUsageTurns ? '已统计' : '合计', value: total },
                      ...TOKEN_SERIES.map(s => ({ color: s.color, label: s.label, value: formatTokens(b[s.key]) })),
                      ...(b.reasoningTokens > 0 ? [{ color: '#94A3B8', label: '其中推理', value: formatTokens(b.reasoningTokens) }] : []),
                      ...(b.missingUsageTurns > 0 ? [{ color: '#F59E0B', label: '未返回用量', value: `${b.missingUsageTurns} 次` }] : []),
                    ],
                  })}
                >
                  <rect x={cx - step / 2} y={pT} width={step} height={ch} fill="transparent" />
                  {activeSeries.map((s, si) => {
                    const segH = (b[s.key] / maxVal) * ch
                    yCursor -= segH
                    return segH > 0 ? (
                      <rect
                        key={s.key}
                        x={x}
                        y={yCursor}
                        width={barW}
                        height={segH}
                        rx={si === activeSeries.length - 1 ? 3 : 0}
                        fill={s.color}
                      />
                    ) : null
                  })}
                  <text x={cx} y={yCursor - 9} textAnchor="middle" fill="var(--air-ink)" fontSize={12} fontWeight={600}>
                    {total}{b.missingUsageTurns > 0 && b.turns > b.missingUsageTurns ? '*' : ''}
                  </text>
                  <text x={cx} y={h - 9} textAnchor="middle" fill="var(--air-secondary)" fontSize={12}>
                    {labelText}
                  </text>
                </g>
              )
            })}
          </svg>
          </div>
        ) : <div className="air-dash-chart-empty">当前筛选暂无分组数据</div>}
        <small className="air-dash-muted">{mode === 'day' ? '按任务开始日期汇总（北京时间）' : '按所选维度汇总'}{hiddenKeys.length > 0 && ' · 柱顶总量包含已隐藏类别'}{usage.missingUsageTurns > 0 && ' · * 仅包含已返回的用量'}</small>
      </div>

      <aside className="air-dash-token-side">
        <div className="air-dash-token-side-head">
          <span>模型分布</span>
          <small>含缓存命中率</small>
        </div>
        <div className="air-dash-token-models">
          {usage.byModel.length ? usage.byModel.map((m, idx) => {
            const pct = Math.min(100, Math.round((m.totalTokens / totalForShare) * 1000) / 10)
            return (
              <div key={m.model} className="air-dash-token-model-row air-dash-num">
                <div className="air-dash-token-model-top">
                  <code>{m.model}</code>
                  <span>{m.turns === m.missingUsageTurns ? '—' : formatTokens(m.totalTokens)} · {pct}%</span>
                </div>
                <div className="air-dash-token-bar-track">
                  <div style={{ width: `${pct}%`, background: modelColors[idx % modelColors.length] }} />
                </div>
                <div className="air-dash-token-model-sub">
                  <span>均耗 {m.turns > m.missingUsageTurns ? formatTokens(m.totalTokens / (m.turns - m.missingUsageTurns)) + '/次' : '—'}</span>
                  <span>命中 {m.cacheRate === null ? '—' : `${Math.round(m.cacheRate)}%`}</span>
                </div>
              </div>
            )
          }) : <div className="air-dash-muted">暂无模型明细</div>}
        </div>

        {usage.byModule.length > 0 && (
          <div className="air-dash-token-modules">
            <div className="air-dash-token-side-head">
              <span>按调用模块</span>
            </div>
            {usage.byModule.map(mod => (
              <div key={mod.module} className="air-dash-token-mod-row air-dash-num">
                <code>{TOKEN_MODULE_LABEL[mod.module] ?? mod.module}</code>
                <span>{mod.turns === mod.missingUsageTurns ? '—' : `${formatTokens(mod.totalTokens)} · ${Math.round((mod.totalTokens / totalForShare) * 100)}%`}</span>
              </div>
            ))}
          </div>
        )}
      </aside>
    </div>
  )
}

type TipBinder = (payload: TooltipPayload) => {
  onMouseEnter: (e: React.MouseEvent) => void
  onMouseMove: (e: React.MouseEvent) => void
  onMouseLeave: () => void
}

function RoundBubbleChart({ bubbles, showTip }: { bubbles: DashboardRoundBubble[]; showTip: TipBinder }) {
  if (!bubbles.length) return <div className="air-dash-chart-empty">暂无单轮寻聘数据</div>
  const w = 480, h = 228, pL = 42, pR = 16, pT = 18, pB = 32
  const cw = w - pL - pR, ch = h - pT - pB
  const maxScanned = Math.max(40, Math.ceil(Math.max(...bubbles.map(b => b.scanned)) * 1.18 / 10) * 10)
  const maxRate = Math.max(50, Math.min(100, Math.ceil(Math.max(...bubbles.map(b => b.qualRate)) * 1.25 / 10) * 10))
  const xOf = (v: number) => pL + (Math.min(maxScanned, Math.max(0, v)) / maxScanned) * cw
  const yOf = (v: number) => pT + ch - (Math.min(maxRate, Math.max(0, v)) / maxRate) * ch
  const midX = xOf(maxScanned * 0.5), midY = yOf(maxRate * 0.5)
  const yTicks = [0.25, 0.5, 0.75, 1].map(f => Math.round(maxRate * f))
  const xTicks = [0.25, 0.5, 0.75, 1].map(f => Math.round(maxScanned * f))
  const maxRes = Math.max(...bubbles.map(b => b.resumes), 1)

  return <div className="air-dash-chart-body">
    <svg viewBox={`0 0 ${w} ${h}`} className="air-dash-svg" style={{ height: 228 }}>
      <rect x={midX} y={pT} width={w - pR - midX} height={midY - pT} rx={6} fill="#F5F3FF" opacity={0.65} />
      <text x={w - pR - 6} y={pT + 15} textAnchor="end" fill="#7C3AED" fontSize={12} fontWeight={600}>高产高质甜点区</text>
      <text x={w - pR - 6} y={pT + ch - 6} textAnchor="end" fill="#94A3B8" fontSize={12}>高扫低效区</text>
      {yTicks.map(v => {
        const y = yOf(v)
        return <g key={`y-${v}`}>
          <line x1={pL} y1={y} x2={w - pR} y2={y} stroke="#EEF2F7" strokeDasharray="3 3" />
          <text x={pL - 6} y={y + 4} textAnchor="end" fill="#64748B" fontSize={12} className="air-dash-num">{v}%</text>
        </g>
      })}
      {xTicks.map(v => {
        const x = xOf(v)
        return <g key={`x-${v}`}>
          <line x1={x} y1={pT} x2={x} y2={pT + ch} stroke="#EEF2F7" strokeDasharray="3 3" />
          <text x={x} y={h - 6} textAnchor="middle" fill="#64748B" fontSize={12} className="air-dash-num">{v}人</text>
        </g>
      })}
      <line x1={pL} y1={midY} x2={w - pR} y2={midY} stroke="#CBD5E1" strokeDasharray="4 3" />
      <line x1={midX} y1={pT} x2={midX} y2={pT + ch} stroke="#CBD5E1" strokeDasharray="4 3" />
      {bubbles.map(b => {
        const cx = xOf(b.scanned), cy = yOf(b.qualRate)
        const r = 8 + (b.resumes / maxRes) * 12
        return <g
          key={b.id}
          className="air-dash-hit"
          {...showTip({
            title: b.label,
            rows: [
              { color: '#3B82F6', label: '本轮扫描', value: `${b.scanned} 人` },
              { color: '#7C3AED', label: 'AI 达标率', value: `${b.qualRate}% (${b.qualified} 人)` },
              { color: '#10B981', label: '收获简历', value: `${b.resumes} 份` },
            ],
          })}
        >
          <circle cx={cx} cy={cy} r={r + 4} fill={b.color} opacity={0.14} />
          <circle cx={cx} cy={cy} r={r} fill={b.color} fillOpacity={0.82} stroke="#FFFFFF" strokeWidth={1.8} />
          <text x={cx} y={cy + 4} textAnchor="middle" fill="#FFFFFF" fontSize={12} fontWeight={700} className="air-dash-num">{b.resumes}</text>
        </g>
      })}
    </svg>
    <div className="air-dash-chart-foot">
      <span>横轴：单轮扫描量 · 纵轴：AI 达标率</span>
      <span>气泡数字 = 收获简历份数</span>
    </div>
  </div>
}

function CalendarHeatmap({ heatmap, showTip }: { heatmap: DashboardHeatmap; showTip: TipBinder }) {
  const palette = ['#F1F5F9', '#DDD6FE', '#A78BFA', '#7C3AED', '#5B21B6']
  return <div className="air-dash-heatmap">
    <div className="air-dash-heatmap-grid">
      <div />
      {heatmap.days.map(d => <span key={d} className="air-dash-heatmap-day">{d}</span>)}
      {heatmap.weeks.map((week, wi) => <React.Fragment key={week}>
        <span className="air-dash-heatmap-week">{week}</span>
        {heatmap.cells.filter(c => c.weekIndex === wi).map(cell => {
          const level = Math.min(palette.length - 1, cell.rounds)
          return <div
            key={cell.date}
            className="air-dash-heatmap-cell air-dash-num air-dash-hit"
            style={{ background: palette[level], color: level >= 3 ? '#FFFFFF' : '#475569' }}
            {...showTip({
              title: `${cell.date}（${heatmap.days[cell.dayIndex]}）`,
              rows: [
                { color: '#7C3AED', label: '运行寻聘轮次', value: `${cell.rounds} 轮` },
                { color: '#3B82F6', label: '扫描人才数', value: `${cell.scanned} 人` },
              ],
            })}
          >{cell.rounds > 0 ? cell.rounds : '·'}</div>
        })}
      </React.Fragment>)}
    </div>
    <div className="air-dash-chart-foot">
      <span>数字为当日 AI 寻聘运行轮次（按北京时间）</span>
      <div className="air-dash-heatmap-legend">
        <span>少</span>
        {palette.map(c => <i key={c} style={{ background: c }} />)}
        <span>多</span>
      </div>
    </div>
  </div>
}

function TrapezoidFunnel({ kpis, showTip }: { kpis: SourcingDashboardData['kpis']; showTip: TipBinder }) {
  const evalRate = kpis.viewed > 0 ? Math.round((kpis.evaluated / kpis.viewed) * 1000) / 10 : null
  const steps = [
    { name: 'AI 扫描浏览', val: kpis.viewed, unit: '人', conv: '基准', topW: 216, botW: 184, c1: '#60A5FA', c2: '#3B82F6' },
    { name: 'AI 深度精评', val: kpis.evaluated, unit: '人', conv: `转化 ${fmtPct(evalRate)}`, topW: 180, botW: 148, c1: '#818CF8', c2: '#6366F1' },
    { name: '达标推荐', val: kpis.qualified, unit: '人', conv: `转化 ${fmtPct(kpis.qualifiedRate)}`, topW: 144, botW: 114, c1: '#9F67FA', c2: '#7C3AED' },
    { name: '已打招呼', val: kpis.greeted, unit: '人', conv: `转化 ${fmtPct(kpis.greetRate)}`, topW: 110, botW: 84, c1: '#22D3EE', c2: '#06B6D4' },
    { name: '收到简历', val: kpis.resumes, unit: '份', conv: `转化 ${fmtPct(kpis.resumeRate)}`, topW: 80, botW: 60, c1: '#34D399', c2: '#10B981' },
    { name: '入库薪人薪事', val: kpis.imported, unit: '份', conv: `转化 ${fmtPct(kpis.importRate)}`, topW: 56, botW: 42, c1: '#10B981', c2: '#059669' },
  ]
  const w = 480, h = 236, cx = 236, rowH = 34, gap = 4, padT = 6

  return <svg viewBox={`0 0 ${w} ${h}`} className="air-dash-svg" style={{ height: 236 }}>
    <defs>
      {steps.map((s, i) => (
        <linearGradient key={s.name} id={`air-fn-${i}`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stopColor={s.c1} />
          <stop offset="100%" stopColor={s.c2} />
        </linearGradient>
      ))}
    </defs>
    {steps.map((s, i) => {
      const y1 = padT + i * (rowH + gap)
      const y2 = y1 + rowH
      const pts = `${cx - s.topW / 2},${y1} ${cx + s.topW / 2},${y1} ${cx + s.botW / 2},${y2} ${cx - s.botW / 2},${y2}`
      const midY = (y1 + y2) / 2 + 4
      return <g
        key={s.name}
        className="air-dash-hit"
        {...showTip({
          title: s.name,
          rows: [
            { color: s.c2, label: '本阶段规模', value: `${fmtNum(s.val)} ${s.unit}` },
            { color: '#7C3AED', label: '环节转化', value: s.conv },
          ],
        })}
      >
        <text x={cx - s.topW / 2 - 12} y={midY} textAnchor="end" fill="#334155" fontSize={12} fontWeight={500}>{s.name}</text>
        <polygon points={pts} fill={`url(#air-fn-${i})`} />
        <text x={cx} y={midY} textAnchor="middle" fill="#FFFFFF" fontSize={13} fontWeight={700} className="air-dash-num">{fmtNum(s.val)}</text>
        <line x1={cx + s.topW / 2 + 6} y1={midY - 4} x2={cx + s.topW / 2 + 20} y2={midY - 4} stroke="#CBD5E1" strokeWidth={1} />
        <text x={cx + s.topW / 2 + 26} y={midY} textAnchor="start" fill={s.c2} fontSize={12} fontWeight={600} className="air-dash-num">{s.conv}</text>
      </g>
    })}
  </svg>
}

function ScoreDensityChart({ buckets, threshold, showTip }: { buckets: DashboardScoreBucket[]; threshold: number; showTip: TipBinder }) {
  const w = 480, h = 204, pL = 34, pR = 14, pT = 26, pB = 28
  const cw = w - pL - pR, ch = h - pT - pB
  const maxC = Math.ceil(Math.max(...buckets.map(b => b.count), 1) * 1.2 / 5) * 5 || 10
  const slot = cw / buckets.length
  const cutoff = starsToMinimumScore(threshold)
  let thIdx = buckets.findIndex(b => b.min >= cutoff)
  if (thIdx === -1) thIdx = buckets.length
  const thX = pL + thIdx * slot
  const labelX = Math.min(w - 92, Math.max(pL, thX - 42))

  const pts = buckets.map((b, i) => [pL + slot * i + slot / 2, pT + ch - (b.count / maxC) * ch])
  let curve = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`
  for (let i = 0; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2
    curve += ` C ${mx.toFixed(1)} ${pts[i][1].toFixed(1)}, ${mx.toFixed(1)} ${pts[i + 1][1].toFixed(1)}, ${pts[i + 1][0].toFixed(1)} ${pts[i + 1][1].toFixed(1)}`
  }

  return <svg viewBox={`0 0 ${w} ${h}`} className="air-dash-svg" style={{ height: 204 }}>
    {[0, 0.5, 1].map(f => {
      const y = pT + ch * (1 - f)
      return <g key={f}>
        <line x1={pL} y1={y} x2={w - pR} y2={y} stroke="#EEF2F7" strokeDasharray={f === 0 ? undefined : '3 3'} />
        <text x={pL - 6} y={y + 4} textAnchor="end" fill="#64748B" fontSize={12} className="air-dash-num">{Math.round(maxC * f)}</text>
      </g>
    })}
    {buckets.map((b, i) => {
      const pass = b.min >= cutoff
      const bh = b.count > 0 ? Math.max(6, (b.count / maxC) * ch) : 2
      const bw = Math.min(36, slot - 16)
      const bx = pL + slot * i + (slot - bw) / 2
      const fill = pass ? (b.min >= 86 ? '#6D28D9' : '#7C3AED') : '#DCE3EE'
      return <g
        key={b.range}
        className="air-dash-hit"
        {...showTip({
          title: `AI 评级 ${b.range}`,
          rows: [
            { color: fill, label: '评估人数', value: `${b.count} 人` },
            { color: pass ? '#10B981' : '#64748B', label: '门槛状态', value: pass ? `达标 (≥${threshold.toFixed(1)}★)` : `未达标 (<${threshold.toFixed(1)}★)` },
          ],
        })}
      >
        <rect x={bx} y={pT + ch - bh} width={bw} height={bh} rx={6} fill={fill} />
        <text x={bx + bw / 2} y={pT + ch - bh - 7} textAnchor="middle" fill={pass ? '#6D28D9' : '#64748B'} fontSize={12} fontWeight={pass ? 600 : 500} className="air-dash-num">{b.count}</text>
        <text x={bx + bw / 2} y={h - 6} textAnchor="middle" fill="#475569" fontSize={11.5} className="air-dash-num">{b.range}</text>
      </g>
    })}
    <path d={curve} fill="none" stroke="#3B82F6" strokeWidth={2} strokeDasharray="4 3" opacity={0.75} />
    <line x1={thX} y1={pT - 6} x2={thX} y2={pT + ch} stroke="#F59E0B" strokeWidth={2} strokeDasharray="4 3" />
    <rect x={labelX} y={0} width={84} height={19} rx={9.5} fill="#FFFBEB" stroke="#FCD34D" />
    <text x={labelX + 42} y={13.5} textAnchor="middle" fill="#B45309" fontSize={12} fontWeight={600} className="air-dash-num">门槛 {threshold.toFixed(1)}★</text>
  </svg>
}

function NestedRejectDonut({ inner, outer, showTip }: { inner: DashboardRejectSlice[]; outer: DashboardRejectSlice[]; showTip: TipBinder }) {
  const total = outer.reduce((s, x) => s + x.count, 0)
  if (total === 0) return <div className="air-dash-chart-empty">暂无筛除归因记录</div>
  const size = 184, cx = size / 2, cy = size / 2

  const renderRing = (items: DashboardRejectSlice[], r: number, sw: number) => {
    const circ = 2 * Math.PI * r
    let acc = 0
    return items.filter(it => it.count > 0).map(it => {
      const frac = it.count / total
      const len = Math.max(0, frac * circ - 2.5)
      const off = circ - acc * circ
      acc += frac
      const pct = ((it.count / total) * 100).toFixed(1)
      return <circle
        key={`${r}-${it.key}`}
        className="air-dash-hit"
        cx={cx}
        cy={cy}
        r={r}
        fill="none"
        stroke={it.color}
        strokeWidth={sw}
        strokeDasharray={`${len} ${circ}`}
        strokeDashoffset={off}
        transform={`rotate(-90 ${cx} ${cy})`}
        {...showTip({
          title: it.name,
          rows: [
            { color: it.color, label: '筛除人次', value: `${it.count} 人 (${pct}%)` },
            ...(it.desc ? [{ color: '#64748B', label: '说明', value: it.desc }] : []),
          ],
        })}
      />
    })
  }

  const listPct = Math.round(((inner[0]?.count ?? 0) / total) * 100)
  const deepPct = 100 - listPct

  return <div className="air-dash-donut-layout">
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="air-dash-svg-fixed">
      <circle cx={cx} cy={cy} r={49} fill="none" stroke="#F1F5F9" strokeWidth={14} />
      <circle cx={cx} cy={cy} r={73} fill="none" stroke="#F8FAFC" strokeWidth={16} />
      {renderRing(inner, 49, 14)}
      {renderRing(outer, 73, 16)}
      <text x={cx} y={cy - 2} textAnchor="middle" fill="#172033" fontSize={20} fontWeight={700} className="air-dash-num">{fmtNum(total)}</text>
      <text x={cx} y={cy + 14} textAnchor="middle" fill="#64748B" fontSize={12}>总筛除</text>
    </svg>
    <div className="air-dash-legend">
      <div className="air-dash-legend-summary air-dash-num">内环：初筛 {listPct}% / 精评 {deepPct}%</div>
      {outer.map(it => {
        const pct = ((it.count / total) * 100).toFixed(1)
        return <div key={it.key} className="air-dash-legend-row">
          <span className="air-dash-legend-label"><i style={{ background: it.color }} />{it.name}</span>
          <span className="air-dash-legend-val air-dash-num"><strong>{it.count}</strong><span>{pct}%</span></span>
        </div>
      })}
    </div>
  </div>
}

function PlatformRadar({
  axes,
  series,
  activeId,
  onToggle,
  showTip,
}: {
  axes: string[]
  series: DashboardRadarSeries[]
  activeId: string | null
  onToggle: (id: string) => void
  showTip: TipBinder
}) {
  if (!series.length) return <div className="air-dash-chart-empty">暂无多平台对比数据</div>
  const size = 220, cx = 110, cy = 114, maxR = 72, n = axes.length
  const pt = (idx: number, ratio: number): [number, number] => {
    const ang = -Math.PI / 2 + (2 * Math.PI * idx) / n
    return [cx + Math.cos(ang) * maxR * ratio, cy + Math.sin(ang) * maxR * ratio]
  }

  return <div className="air-dash-radar-layout">
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="air-dash-svg-fixed">
      {[0.25, 0.5, 0.75, 1].map(r => (
        <polygon
          key={r}
          points={axes.map((_, i) => pt(i, r).map(v => v.toFixed(1)).join(',')).join(' ')}
          fill={r === 1 ? '#F8FAFC' : 'none'}
          stroke="#E2E8F0"
          strokeWidth={1}
        />
      ))}
      {axes.map((lbl, i) => {
        const [x2, y2] = pt(i, 1)
        const [lx, ly] = pt(i, 1.24)
        const anchor = Math.abs(lx - cx) < 10 ? 'middle' : lx > cx ? 'start' : 'end'
        return <g key={lbl}>
          <line x1={cx} y1={cy} x2={x2} y2={y2} stroke="#E2E8F0" strokeWidth={1} />
          <text x={lx} y={ly + 4} textAnchor={anchor} fill="#475569" fontSize={12} fontWeight={500}>{lbl}</text>
        </g>
      })}
      {series.map(s => {
        const pts = s.values.map((v, i) => pt(i, v / 100).map(val => val.toFixed(1)).join(',')).join(' ')
        const dimmed = activeId !== null && activeId !== s.id
        return <g
          key={s.id}
          {...showTip({
            title: `${s.name} · 五维效能`,
            rows: axes.map((a, i) => ({ color: s.color, label: a, value: s.raw[i] ?? '—' })),
          })}
        >
          <polygon
            className="air-dash-radar-poly"
            points={pts}
            fill={s.color}
            fillOpacity={dimmed ? 0.04 : 0.2}
            stroke={s.color}
            strokeWidth={dimmed ? 1.2 : 2.2}
          />
          {s.values.map((v, i) => {
            const [px, py] = pt(i, v / 100)
            return <circle key={i} cx={px} cy={py} r={3.2} fill="#FFFFFF" stroke={s.color} strokeWidth={2} opacity={dimmed ? 0.3 : 1} />
          })}
        </g>
      })}
    </svg>
    <div className="air-dash-radar-cards">
      {series.map(s => (
        <button
          key={s.id}
          type="button"
          className={`air-dash-radar-card ${activeId === s.id ? 'is-active' : ''}`}
          onClick={() => onToggle(s.id)}
        >
          <div className="air-dash-radar-card-top">
            {renderPlatformTag(s.id)}
            <strong className="air-dash-num">{s.raw[0]}</strong>
          </div>
          <div className="air-dash-radar-card-meta air-dash-num">
            <span>达标 {s.raw[1]}</span>
            <span>回复 <b className="is-emerald">{s.raw[3]}</b></span>
          </div>
        </button>
      ))}
    </div>
  </div>
}

function PolarActivityRings({ data, showTip }: { data: SourcingDashboardData; showTip: TipBinder }) {
  const k = data.kpis
  const items = [
    { name: '任务一次成功率', pct: data.roi.successRate ?? 0, display: fmtPct(data.roi.successRate), color: '#06B6D4', r: 76, sub: `${data.roi.rounds} 轮任务` },
    { name: '简历入库完成率', pct: k.importRate ?? 0, display: fmtPct(k.importRate), color: '#10B981', r: 60, sub: `${k.imported}/${k.resumes} 份归档` },
    { name: '自动打招呼启用', pct: k.autoGreetRate ?? 0, display: fmtPct(k.autoGreetRate), color: '#7C3AED', r: 44, sub: `${k.autoGreeted}/${k.greeted} 次自动` },
    { name: '初筛省流拦截率', pct: k.listFilterSavedPct ?? 0, display: fmtPct(k.listFilterSavedPct), color: '#3B82F6', r: 28, sub: `拦截 ${k.listRejected} 人` },
  ]
  const size = 186, cx = 93, cy = 93

  return <div className="air-dash-donut-layout">
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="air-dash-svg-fixed">
      {items.map(it => {
        const circ = 2 * Math.PI * it.r
        const trackLen = circ * 0.75
        const valLen = trackLen * (Math.min(100, Math.max(0, it.pct)) / 100)
        return <g
          key={it.name}
          className="air-dash-hit"
          {...showTip({
            title: it.name,
            rows: [
              { color: it.color, label: '当前比率', value: it.display },
              { color: '#64748B', label: '明细', value: it.sub },
            ],
          })}
        >
          <circle cx={cx} cy={cy} r={it.r} fill="none" stroke="#EEF2F7" strokeWidth={10} strokeLinecap="round" strokeDasharray={`${trackLen} ${circ}`} transform={`rotate(135 ${cx} ${cy})`} />
          {valLen > 0 && <circle cx={cx} cy={cy} r={it.r} fill="none" stroke={it.color} strokeWidth={10} strokeLinecap="round" strokeDasharray={`${valLen} ${circ}`} transform={`rotate(135 ${cx} ${cy})`} />}
        </g>
      })}
      <text x={cx} y={cy + 4} textAnchor="middle" fill="#172033" fontSize={14} fontWeight={700}>AI 渗透</text>
    </svg>
    <div className="air-dash-legend">
      {items.map(it => (
        <div key={it.name} className="air-dash-polar-row">
          <div>
            <div className="air-dash-legend-label"><i style={{ background: it.color }} />{it.name}</div>
            <div className="air-dash-polar-sub air-dash-num">{it.sub}</div>
          </div>
          <strong className="air-dash-num" style={{ color: it.color }}>{it.display}</strong>
        </div>
      ))}
    </div>
  </div>
}

function DashboardSkeleton() {
  return <div className="air-dash-skeleton" role="status" aria-label="正在加载数据看板">
    <div className="air-dash-skel-box" style={{ height: 88 }} />
    <div className="air-dash-grid-4">
      {[0, 1, 2, 3].map(i => <div key={i} className="air-dash-skel-box" style={{ height: 96 }} />)}
    </div>
    <div className="air-dash-grid-2">
      <div className="air-dash-skel-box" style={{ height: 260 }} />
      <div className="air-dash-skel-box" style={{ height: 260 }} />
    </div>
  </div>
}
