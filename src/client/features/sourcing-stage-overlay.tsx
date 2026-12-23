import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDownIcon, Cross2Icon, InfoCircledIcon, MinusIcon, PlayIcon, ReaderIcon, StopIcon } from '@radix-ui/react-icons'
import { PLATFORMS, type Platform } from '../../shared/workbench.js'
import type { ScreeningOutcome, ScreeningSummary, SourcingRun } from '../../shared/sourcing.js'
import { minimumScoreToStars, scoreToStars, sourcingMinimumScore, sourcingTotalTarget } from '../../shared/sourcing-score.js'
import { greetingNotice, hasGreeted } from '../../shared/communication.js'
import { sourcingConclusion } from '../../shared/sourcing-status.js'
import { renderStarIcons } from '../components/star-rating.js'

type Rpc = <T>(method: string, request?: unknown, signal?: AbortSignal) => Promise<T>

type LaunchSnapshot = {
  id: string
  jobId: string
  platforms: Platform[]
  limit: number
  minimumScore: number
  status: 'starting' | 'confirming' | 'failed' | 'accepted'
  error?: string
}

type Props = {
  jobName: string
  run?: SourcingRun
  launch?: LaunchSnapshot
  phaseText: string
  rpc: Rpc
  minimized: boolean
  onMinimize: () => void
  onRestore: () => void
  onClose: () => void
  onOpenScreening: () => void
  onStop?: () => void
  stopping?: boolean
  slowModelHint?: boolean
  slowModelName?: string
  onStopAndOpenSettings?: () => void
}

const POLL_INTERVAL_MS = 600
const SLOW_EVAL_THRESHOLD_SEC = 20
const HOLD_PASS_MS = 1050
const HOLD_REJECT_MS = 1200
const EXIT_PASS_MS = 480
const EXIT_REJECT_MS = 400
const NEXT_CARD_GAP_MS = 140

function liveStepMessage(run: SourcingRun | undefined, candidateName: string | undefined, fallback: string): string {
  const events = run?.events
  if (events?.length) {
    const matched = candidateName
      ? [...events].reverse().find(e => e.message?.includes(candidateName))
      : undefined
    const raw = (matched ?? events[events.length - 1])?.message ?? ''
    const cleaned = raw
      .replace(/^候选人\[[^\]]+\][：:\s]*/, '')
      .replace(/核心熔断快筛|核心熔断跳过|核心熔断/g, '核心要求未达标')
      .trim()
    if (cleaned) return cleaned
  }
  return fallback
}

const screeningKey = (row: ScreeningSummary) => `${row.platform}:${row.key}`
const isQualified = (outcome: ScreeningOutcome) => outcome === 'qualified'
const isSettled = (outcome: ScreeningOutcome) => outcome !== 'pending'

/** Always uses plain, user-friendly terms: qualified or eliminated (never jargon like "熔断"). */
function stageReason(row: ScreeningSummary, minStars: number): string {
  const cleaned = row.reason?.replace(/核心熔断快筛|核心熔断跳过|核心熔断/g, '核心要求未达标').trim()
  if (cleaned) return cleaned
  if (row.outcome === 'qualified') return '核心维度符合岗位要求'
  if (row.outcome === 'core_cutoff') return '核心维度未达门槛，已快速淘汰'
  if (row.outcome === 'low_score') return `综合评级低于 ${minStars.toFixed(1)}★`
  if (row.outcome === 'hard_conflict') return '存在与岗位硬性要求不符的经历'
  if (row.outcome === 'list_mismatch' || row.outcome === 'filter_mismatch') return '基础条件不符合岗位要求'
  if (row.outcome === 'list_unknown' || row.outcome === 'filter_unknown') return '基础条件未展示，无法核验'
  if (row.outcome === 'insufficient') return '核心经历缺少可核验依据'
  if (row.outcome === 'unreadable') return '简历图片未完整识别，已跳过'
  if (row.outcome === 'assessment_timeout') return '评估超时，已跳过'
  if (row.outcome === 'assessment_failed') return '评估未完成，已跳过'
  return '正在读取简历并评估匹配度…'
}

function stageEliminationTag(row: ScreeningSummary, minStars: number): string {
  if (row.outcome === 'low_score') return `低于 ${minStars.toFixed(1)}★`
  if (row.outcome === 'hard_conflict' || row.outcome === 'list_mismatch' || row.outcome === 'filter_mismatch') return '条件不符'
  if (row.outcome === 'list_unknown' || row.outcome === 'filter_unknown' || row.outcome === 'insufficient') return '信息不足'
  return '淘汰'
}

function avatarChar(name: string | undefined): string {
  const trimmed = name?.trim()
  return trimmed ? trimmed[0] : 'AI'
}

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

// A page can be in "reading" while it is still looking for the first list.
// Only observed milestones move the timeline. Time changes the help text alone.
function preparationView(run: SourcingRun | undefined, launch: LaunchSnapshot | undefined, jobName: string,
  targetCount: number, stopping: boolean, channelIndex: number, feed: React.RefObject<HTMLDivElement>, dimensions: React.RefObject<HTMLDialogElement>) {
  const channel = run?.channels[channelIndex]?.platform ?? launch?.platforms[channelIndex]
  const previous = run?.channels[channelIndex - 1]
  const channelCount = run?.channels.length || launch?.platforms.length || 1
  const platform = channel ? PLATFORMS[channel].label : '招聘平台'
  const inlinePlatform = /^[A-Z]/.test(platform) ? ` ${platform} ` : platform
  const confirming = !run && launch?.status === 'confirming'
  const ready = run?.phase === 'reading' && /推荐职位已确认|职位与搜索筛选已确认|已自动改用逐人原文初筛/.test(run.detail)
  const filters = run?.searchFilters
  const conditions = [filters?.city, filters?.experience, filters?.education].filter(Boolean).join(' · ')
  const criteria = run?.requirements?.criteria ?? []
  const groups = { must: '硬性要求', core: '核心要求', bonus: '加分条件', verify: '待核实项', other: '其他匹配维度' }
  const loaded = !!(run?.position || criteria.length || run?.status === 'running')
  const current = stopping || loaded ? 1 : 0
  const stage = stopping ? '正在停止寻聘'
    : run?.phase === 'connecting' ? '正在连接浏览器'
    : run?.phase === 'preparing' ? '正在整理匹配标准'
    : ready ? '正在读取首批候选人'
    : `${loaded ? '正在' : ''}核对${inlinePlatform}职位和筛选条件`
  const events = run?.events ?? []
  const fallback = confirming ? '启动请求已发出，正在等待确认，无需重复点击。'
    : run?.detail
  return (
    <main className="air-stage-prep" aria-label="寻聘准备进度">
      <div className="air-prep-content">
        <div role="status">
          <h2>{stopping ? '正在停止寻聘' : `正在为${jobName || '当前职位'}寻聘`}</h2>
          <p>{channelCount > 1 && <>第 {channelIndex + 1} / {channelCount} 个渠道 · </>}{platform} · {channelCount > 1 ? '本轮目标' : '目标'} {targetCount} 人</p>
        </div>
        <ol>
          {[previous ? '沿用本轮职位要求' : loaded ? '已读取职位要求' : '正在读取职位要求', stage].map((label, index) => (
            <li key={index} className={index < current ? 'is-done' : index === current ? 'is-current' : 'is-next'}
              aria-current={index === current ? 'step' : undefined}>
              <span className="air-prep-marker" aria-hidden="true">
                {index < current && '✓'}
                {index === current && <svg viewBox="0 0 48 48" fill="none" strokeWidth="4.6" focusable="false">
                  <circle className="air-prep-track" cx="24" cy="24" r="21" />
                  <circle className="air-prep-arc" cx="24" cy="24" r="21" pathLength="100" strokeDasharray="27 73" strokeDashoffset="25" strokeLinecap="round" />
                </svg>}
              </span>
              <div className="air-prep-step">
                <strong>{label}</strong>
                {index === 0 ? <>
                  {criteria.length > 0 && <button type="button" className="air-prep-link" aria-haspopup="dialog" onClick={() => dimensions.current?.showModal()}>
                    {`${criteria.length} 个匹配维度`}<ChevronDownIcon aria-hidden="true" />
                  </button>}
                  {conditions && <p>{conditions}</p>}
                  {previous?.status === 'completed' && <p>{`${PLATFORMS[previous.platform].label}已完成，${previous.candidateCount ?? 0} 人达标`}</p>}
                </> : <div className="air-prep-feed" key={`${run?.id ?? launch?.id}:${channelIndex}`} ref={feed}
                  role="log" aria-label="寻聘执行动态" aria-live="polite" aria-relevant="additions text" tabIndex={0}
                  onScroll={({ currentTarget: el }) => { el.dataset.reading = String(el.scrollHeight - el.scrollTop - el.clientHeight > 8) }}>
                  {events.length ? events.map(event => <div key={event.at + ':' + event.message}>{greetingNotice(event.message)}</div>)
                    : fallback && <div>{greetingNotice(fallback)}</div>}
                </div>}
              </div>
            </li>
          ))}
        </ol>
        <div className="air-prep-hint"><MinusIcon aria-hidden="true" />收起窗口后，寻聘仍会在后台继续</div>
        <dialog className="air-prep-dimensions" ref={dimensions} aria-label="职位匹配维度" onClick={event => {
          if (event.target !== event.currentTarget) return
          const rect = event.currentTarget.getBoundingClientRect()
          if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) event.currentTarget.close()
        }}>
          <div className="air-prep-dialog-title"><strong>{jobName} · {criteria.length} 个匹配维度</strong>
            <button type="button" aria-label="关闭匹配维度" onClick={() => dimensions.current?.close()}><Cross2Icon /></button>
          </div>
          {Object.entries(groups).map(([tier, name]) => {
            const items = criteria.filter(item => (item.tier ?? (item.must ? 'must' : 'other')) === tier)
            return items.length > 0 && <section key={tier}><h3>{name} · {items.length} 项</h3>
              <div>{items.map((item, i) => <span key={item.id || i}>{item.label}</span>)}</div>
            </section>
          })}
        </dialog>
      </div>
    </main>
  )
}

export function SourcingStageOverlay({
  jobName, run, launch, phaseText, rpc, minimized,
  onMinimize, onRestore, onClose, onOpenScreening, onStop, stopping = false,
  slowModelHint = false, slowModelName, onStopAndOpenSettings,
}: Props) {
  const [rawRows, setRawRows] = useState<ScreeningSummary[]>([])
  const [settledList, setSettledList] = useState<ScreeningSummary[]>([])
  const [activeCard, setActiveCard] = useState<{ row: ScreeningSummary; phase: 'verdict' | 'exit' }>()
  const [hitDock, setHitDock] = useState<'pass' | 'reject' | ''>('')
  const [slotSeq, setSlotSeq] = useState(0)
  const [expandedKey, setExpandedKey] = useState('')
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [slowHintShown, setSlowHintShown] = useState(false)
  const [slowHintDismissed, setSlowHintDismissed] = useState(false)
  const startedAtRef = useRef<number>(Date.now())
  const cardSinceRef = useRef<number>(Date.now())
  const lastPendingKeyRef = useRef<string>('')
  const playedKeysRef = useRef<Set<string>>(new Set())
  const hydratedRef = useRef(false)
  const queueRef = useRef<ScreeningSummary[]>([])
  const playingRef = useRef(false)
  const runIdRef = useRef<string>()
  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([])
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const heroCardRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)

  const feed = useRef<HTMLDivElement>(null)
  const dimensions = useRef<HTMLDialogElement>(null)
  const currentRunId = run?.id ?? launch?.id
  const isRunning = run
    ? ['queued', 'running', 'stopping'].includes(run.status)
    : !!launch && launch.status !== 'failed'
  const isFailed = launch?.status === 'failed' && !run
  const targetCount = run
    ? Math.max(1, sourcingTotalTarget(run))
    : Math.max(1, (launch?.limit ?? 1) * Math.max(1, launch?.platforms.length ?? 1))
  const minStars = minimumScoreToStars(run ? sourcingMinimumScore(run) : (launch?.minimumScore ?? 74))
  const conclusion = run ? sourcingConclusion(run) : undefined

  // Keep the last channel during the brief save between two channel runs.
  const channels = run?.channels ?? []
  const channelIndex = Math.max(0, channels.reduce((last, c, i) => c.startedAt || c.status === 'running' || c.status === 'completed' ? i : last, -1))
  const channel = channels[channelIndex]
  const platform = channel?.platform ?? launch?.platforms[0]
  const previousPlatform = useRef(platform)

  // Reset queue cleanly when switching to a brand-new run
  useEffect(() => {
    if (runIdRef.current === currentRunId) return
    runIdRef.current = currentRunId
    previousPlatform.current = platform
    startedAtRef.current = run?.createdAt ? (Date.parse(run.createdAt) || Date.now()) : Date.now()
    playedKeysRef.current = new Set()
    hydratedRef.current = false
    queueRef.current = []
    playingRef.current = false
    timersRef.current.forEach(clearTimeout)
    timersRef.current = []
    setRawRows([])
    setSettledList([])
    setActiveCard(undefined)
    setHitDock('')
    setSlotSeq(0)
    setExpandedKey('')
    lastPendingKeyRef.current = ''
    cardSinceRef.current = Date.now()
    setSlowHintShown(false)
    setSlowHintDismissed(false)
  }, [currentRunId, run?.createdAt])

  // Finish the previous channel’s queued verdicts before switching platforms.
  useEffect(() => {
    if (previousPlatform.current === platform) return
    previousPlatform.current = platform
    const remaining = [...(activeCard ? [activeCard.row] : []), ...queueRef.current]
    if (remaining.length) setSettledList(prev => {
      const known = new Set(prev.map(screeningKey))
      return [...remaining.slice().reverse().filter(row => !known.has(screeningKey(row))), ...prev]
    })
    timersRef.current.forEach(clearTimeout)
    timersRef.current = []
    queueRef.current = []
    playingRef.current = false
    setActiveCard(undefined)
    setHitDock('')
    setExpandedKey('')
  }, [platform])

  // Escape minimizes the overlay instead of killing the run
  useEffect(() => {
    if (minimized) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !dimensions.current?.open) {
        event.preventDefault()
        onMinimize()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [minimized, onMinimize])

  // Subtle elapsed clock while running
  useEffect(() => {
    if (!isRunning) return
    const id = setInterval(() => setNowTick(Date.now()), 500)
    return () => clearInterval(id)
  }, [isRunning])

  // Clear timers on unmount
  useEffect(() => () => {
    timersRef.current.forEach(clearTimeout)
    timersRef.current = []
  }, [])

  // Celebratory confetti burst erupting around the hero card perimeter
  function triggerPassBurst() {
    if (reducedMotion()) return
    const canvas = canvasRef.current
    const hero = heroCardRef.current
    const overlay = overlayRef.current
    if (!canvas || !overlay) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const ovRect = overlay.getBoundingClientRect()
    if (!ovRect.width || !ovRect.height) return
    const cardRect = hero?.getBoundingClientRect()
    const cx = cardRect && cardRect.width > 0 ? cardRect.left - ovRect.left + cardRect.width / 2 : ovRect.width / 2
    const cy = cardRect && cardRect.height > 0 ? cardRect.top - ovRect.top + cardRect.height / 2 : ovRect.height * 0.44
    const rx = cardRect && cardRect.width > 0 ? cardRect.width * 0.42 : 120
    const ry = cardRect && cardRect.height > 0 ? cardRect.height * 0.34 : 60

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.max(1, ovRect.width * dpr)
    canvas.height = Math.max(1, ovRect.height * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    const palette = ['#7c3aed', '#8b5cf6', '#6366f1', '#a855f7', '#38bdf8', '#f59e0b', '#e879f9']
    const particles = Array.from({ length: 44 }, (_, i) => {
      const angle = (Math.PI * 2 * i) / 44 + (Math.random() - 0.5) * 0.35
      const speed = 5.2 + Math.random() * 6.8
      // Spawn near the card perimeter so confetti clearly erupts outward instead of dying behind the card
      const startX = cx + Math.cos(angle) * rx * (0.55 + Math.random() * 0.45)
      const startY = cy + Math.sin(angle) * ry * (0.55 + Math.random() * 0.45)
      return {
        x: startX,
        y: startY,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (2.4 + Math.random() * 2.2),
        w: 5 + Math.random() * 5,
        h: 3 + Math.random() * 3.5,
        rot: Math.random() * Math.PI * 2,
        vrot: (Math.random() - 0.5) * 0.28,
        life: 1,
        decay: 0.011 + Math.random() * 0.009,
        color: palette[i % palette.length],
        shape: i % 3 === 0 ? 'circle' : i % 3 === 1 ? 'ribbon' : 'diamond',
      }
    })
    let raf = 0
    const step = () => {
      if (canvasRef.current !== canvas) return
      ctx.clearRect(0, 0, ovRect.width, ovRect.height)
      let alive = false
      for (const p of particles) {
        if (p.life <= 0.02) continue
        alive = true
        p.x += p.vx
        p.y += p.vy
        p.vy += 0.16
        p.vx *= 0.968
        p.rot += p.vrot
        p.life -= p.decay
        ctx.save()
        ctx.globalAlpha = Math.max(0, Math.min(1, p.life * 1.15))
        ctx.translate(p.x, p.y)
        ctx.rotate(p.rot)
        ctx.fillStyle = p.color
        if (p.shape === 'circle') {
          ctx.beginPath()
          ctx.arc(0, 0, p.w * 0.42, 0, Math.PI * 2)
          ctx.fill()
        } else if (p.shape === 'diamond') {
          const s = p.w * 0.55
          ctx.beginPath()
          ctx.moveTo(0, -s)
          ctx.lineTo(s * 0.65, 0)
          ctx.lineTo(0, s)
          ctx.lineTo(-s * 0.65, 0)
          ctx.closePath()
          ctx.fill()
        } else {
          ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h)
        }
        ctx.restore()
      }
      if (alive) raf = requestAnimationFrame(step)
      else ctx.clearRect(0, 0, ovRect.width, ovRect.height)
    }
    raf = requestAnimationFrame(step)
    timersRef.current.push(setTimeout(() => { cancelAnimationFrame(raf); ctx.clearRect(0, 0, ovRect.width, ovRect.height) }, 2400))
  }

  // Drain settled candidates one-by-one so every verdict animates crisply
  function pumpQueue() {
    if (playingRef.current) return
    const next = queueRef.current.shift()
    if (!next) return
    playingRef.current = true
    const pass = isQualified(next.outcome)

    if (reducedMotion() || minimized) {
      setSettledList(prev => prev.some(r => screeningKey(r) === screeningKey(next)) ? prev : [next, ...prev])
      playingRef.current = false
      if (queueRef.current.length) pumpQueue()
      return
    }

    setActiveCard({ row: next, phase: 'verdict' })
    setHitDock('')

    const holdMs = pass ? HOLD_PASS_MS : HOLD_REJECT_MS
    const exitMs = pass ? EXIT_PASS_MS : EXIT_REJECT_MS

    const runExit = () => {
      setActiveCard({ row: next, phase: 'exit' })
      setHitDock(pass ? 'pass' : 'reject')
      setSettledList(prev => prev.some(r => screeningKey(r) === screeningKey(next)) ? prev : [next, ...prev])

      timersRef.current.push(setTimeout(() => {
        setActiveCard(undefined)
        setSlotSeq(seq => seq + 1)
        playingRef.current = false
        timersRef.current.push(setTimeout(() => setHitDock(''), 220))
        if (queueRef.current.length) {
          timersRef.current.push(setTimeout(pumpQueue, NEXT_CARD_GAP_MS))
        }
      }, exitMs))
    }

    timersRef.current.push(setTimeout(runExit, holdMs))
  }

  // Poll live screening rows for the active run
  useEffect(() => {
    if (!run?.jobId || !run.id) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined

    const poll = async () => {
      try {
        const rows = await rpc<ScreeningSummary[]>('sourcingScreening', { jobId: run.jobId, id: run.id }, abort.signal)
        if (abort.signal.aborted || !Array.isArray(rows)) return
        setRawRows(rows)
        const fresh = rows.filter(row => isSettled(row.outcome) && !playedKeysRef.current.has(screeningKey(row)))
        if (!hydratedRef.current) {
          hydratedRef.current = true
          if (fresh.length) {
            fresh.forEach(row => playedKeysRef.current.add(screeningKey(row)))
            // On initial mount/re-entry, place already-settled candidates straight into the docks
            // without replaying historical animations.
            setSettledList(fresh.slice().reverse())
          }
        } else if (fresh.length) {
          fresh.forEach(row => playedKeysRef.current.add(screeningKey(row)))
          // A final result can arrive one poll after its channel finished.
          const earlier = fresh.filter(row => platform && row.platform !== platform)
          if (earlier.length) setSettledList(prev => [...earlier.reverse(), ...prev])
          queueRef.current.push(...fresh.filter(row => !platform || row.platform === platform))
          pumpQueue()
        }
      } catch {
        // Keep overlay calm if a single poll hiccups; next poll retries automatically
      } finally {
        if (!abort.signal.aborted && isRunning) {
          timer = setTimeout(poll, POLL_INTERVAL_MS)
        }
      }
    }

    void poll()
    return () => {
      abort.abort()
      if (timer) clearTimeout(timer)
    }
  }, [rpc, run?.jobId, run?.id, run?.status, run?.scanned, run?.evaluatedCount, isRunning, platform])

  const pendingRow = useMemo(() => {
    for (let i = rawRows.length - 1; i >= 0; i--) {
      const row = rawRows[i]
      if (row.outcome === 'pending' && (!platform || row.platform === platform)) return row
    }
    return undefined
  }, [rawRows, platform])
  useEffect(() => {
    const key = pendingRow ? screeningKey(pendingRow) : ''
    if (key !== lastPendingKeyRef.current) {
      lastPendingKeyRef.current = key
      if (key) cardSinceRef.current = Date.now()
    }
  }, [pendingRow?.key, pendingRow?.platform])
  const passedRows = useMemo(
    () => settledList.filter(row => isQualified(row.outcome)),
    [settledList],
  )
  const eliminatedRows = useMemo(
    () => settledList.filter(row => !isQualified(row.outcome)),
    [settledList],
  )
  const greetedKeys = useMemo(() => {
    const set = new Set<string>()
    for (const g of run?.greetings ?? []) {
      if (hasGreeted(g) && g.key) set.add(`${g.platform}:${g.key}`)
    }
    return set
  }, [run?.greetings])

  const totalPassedCount = Math.max(passedRows.length, run?.candidateCount ?? 0)
  const totalEliminatedCount = eliminatedRows.length
  const elapsedSeconds = Math.max(0, Math.floor((nowTick - startedAtRef.current) / 1000))
  const elapsedText = `${Math.floor(elapsedSeconds / 60)}:${String(elapsedSeconds % 60).padStart(2, '0')}`

  const queueBusy = !!activeCard || queueRef.current.length > 0
  const showFinale = !isRunning && !isFailed && !queueBusy && (!!run || settledList.length > 0)

  // Fire confetti AFTER React commits the verdict DOM node (never dropped on null/stale refs)
  useEffect(() => {
    if (minimized) return
    if (activeCard?.phase === 'verdict' && isQualified(activeCard.row.outcome)) {
      triggerPassBurst()
    }
  }, [activeCard?.row.key, activeCard?.phase, minimized])

  // Finale celebration burst when at least 1 qualified candidate was found
  useEffect(() => {
    if (minimized || !showFinale || passedRows.length === 0) return
    const id = setTimeout(() => triggerPassBurst(), 140)
    return () => clearTimeout(id)
  }, [showFinale, minimized, passedRows.length])
  const slotPips = Math.min(targetCount, 10)
  const filledPips = targetCount <= 10
    ? Math.min(targetCount, passedRows.length)
    : Math.round((Math.min(targetCount, passedRows.length) / targetCount) * slotPips)

  const verdict = activeCard?.row.platform === platform ? activeCard : undefined
  const cardRow = verdict?.row ?? pendingRow
  const cardStars = cardRow?.score == null ? undefined : scoreToStars(cardRow.score)
  const cardIsVerdict = !!verdict
  const cardIsPass = verdict ? isQualified(verdict.row.outcome) : false
  const cardIsExit = verdict?.phase === 'exit'
  const haloScanning = isRunning && !cardIsVerdict
  const cardElapsedSec = Math.max(0, Math.floor((nowTick - cardSinceRef.current) / 1000))
  const liveStep = liveStepMessage(run, cardRow?.name, phaseText || '正在读取简历并评估匹配度…')

  const platformSummary = (run?.channels.map(c => PLATFORMS[c.platform].label)
    ?? launch?.platforms.map(p => PLATFORMS[p].label)
    ?? []).join(' / ')

  const screeningMessage = /进行列表初筛|^候选人\[/
  const initialScreening = channelIndex === 0 && (run?.scanned || run?.evaluatedCount || totalPassedCount
    || run?.events?.some(event => screeningMessage.test(event.message)))
  const screeningStarted = channel?.screeningStarted || channel?.candidateCount || initialScreening
    || rawRows.some(row => row.platform === platform) || settledList.some(row => row.platform === platform)
    || run?.phase === 'evaluating' || run?.phase === 'greeting' || screeningMessage.test(run?.detail ?? '')
  const preparing = isRunning && !screeningStarted
  const latestEvent = run?.events?.at(-1)
  useEffect(() => {
    const el = feed.current
    if (el && el.dataset.reading !== 'true') el.scrollTop = el.scrollHeight
  }, [preparing, minimized, currentRunId, channelIndex, run?.events?.length, latestEvent?.at, latestEvent?.message, run?.detail])

  const statusText = isFailed ? '启动失败'
    : preparing && !stopping && run?.status !== 'stopping' ? '寻聘准备中'
    : isRunning ? (stopping || run?.status === 'stopping' ? '正在停止' : 'AI 正在寻聘')
    : conclusion?.label ?? '本轮已完成'

  const hasAssessmentTimeout = rawRows.some(r => r.outcome === 'assessment_timeout')
  const isSlowEvaluating = isRunning && !preparing && !cardIsVerdict && !!cardRow && cardElapsedSec >= SLOW_EVAL_THRESHOLD_SEC
  useEffect(() => {
    if (!slowModelHint || slowHintShown || slowHintDismissed) return
    if (isSlowEvaluating || (isRunning && hasAssessmentTimeout)) setSlowHintShown(true)
  }, [slowModelHint, slowHintShown, slowHintDismissed, isSlowEvaluating, isRunning, hasAssessmentTimeout])
  const showSlowHint = slowModelHint && slowHintShown && !slowHintDismissed

  // Minimized floating capsule so user can freely work underneath
  if (minimized) {
    return (
      <button
        type="button"
        className="air-stage-mini-pill"
        onClick={onRestore}
        aria-label={`展开实时寻聘舞台，已达标 ${passedRows.length} 人，已淘汰 ${totalEliminatedCount} 人`}
      >
        <span className={`air-stage-mini-dot${isRunning ? ' is-running' : isFailed ? ' is-error' : ' is-done'}`} aria-hidden="true" />
        <strong>{isRunning ? 'AI 寻聘中' : isFailed ? '启动失败' : '寻聘已完成'}</strong>
        <span className="air-stage-mini-meta">
          达标 {passedRows.length}/{targetCount} · 淘汰 {totalEliminatedCount}
        </span>
        <span className="air-stage-mini-action">展开 ↗</span>
      </button>
    )
  }

  return (
    <div
      ref={overlayRef}
      className="air-stage-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={`${jobName} 实时寻聘舞台`}
    >
      <div className="air-stage-aurora" aria-hidden="true" />
      <div className="air-stage-grid" aria-hidden="true" />
      {!preparing && <canvas key={platform} ref={canvasRef} className="air-stage-fx" aria-hidden="true" />}

      {/* 1. Top Command Bar */}
      <header className={preparing ? 'air-stage-header is-preparing' : 'air-stage-header'}>
        <div className="air-stage-brand">
          <span className={`air-stage-status-pill${isRunning ? ' is-running' : isFailed ? ' is-error' : ' is-done'}`}>
            <span className="air-stage-status-dot" aria-hidden="true" />
            <span>{statusText}</span>
          </span>
          <span className="air-stage-job-meta">
            {!preparing && <><b>{jobName}</b>{platformSummary && <> · {platformSummary}</>}</>}
            {isRunning && <span className="air-stage-clock">{elapsedText}</span>}
          </span>
        </div>

        {!preparing && (
          <div className="air-stage-slots" aria-label={`目标达标进度 ${Math.min(totalPassedCount, targetCount)} / ${targetCount}`}>
            <span className="air-stage-slots-label">目标</span>
            <span className="air-stage-pips" aria-hidden="true">
              {Array.from({ length: slotPips }, (_, i) => (
                <span key={i} className={`air-stage-pip${i < filledPips ? ' is-lit' : ''}`} />
              ))}
            </span>
            <strong className="air-stage-slots-val">{passedRows.length}/{targetCount}</strong>
          </div>
        )}

        <div className="air-stage-actions">
          {isRunning && (
            <button type="button" className="air-stage-btn" onClick={onMinimize}>
              <MinusIcon aria-hidden="true" />
              收起后台
            </button>
          )}
          {isRunning && onStop ? (
            <button type="button" className="air-stage-btn is-danger" disabled={stopping} onClick={onStop}>
              <StopIcon aria-hidden="true" />
              {stopping ? '停止中…' : '停止寻聘'}
            </button>
          ) : (
            <button type="button" className="air-stage-btn" aria-label="关闭寻聘舞台" onClick={onClose}>
              <Cross2Icon aria-hidden="true" />
              关闭
            </button>
          )}
        </div>
      </header>

      {/* 2A. Active Theater OR Launch Error */}
      {preparing ? preparationView(run, launch, jobName, targetCount, stopping || run?.status === 'stopping', channelIndex, feed, dimensions) : !showFinale ? (
        <main className="air-stage-main">
          <div className="air-stage-center">
            <div className="air-stage-eyebrow">
              {isFailed ? (
                <span className="is-error">未能启动本轮寻聘</span>
              ) : cardIsVerdict ? (
                <span className={cardIsPass ? 'is-pass' : 'is-reject'}>
                  {cardIsPass ? '已达标 · 移入右侧名单' : '已淘汰 · 移入左侧名单'}
                </span>
              ) : (
                <span>
                  {cardRow
                    ? `正在评估 · ${cardRow.name || '候选人'}${cardElapsedSec > 0 ? ` · ${cardElapsedSec}s` : ''}`
                    : (phaseText || (launch?.status === 'confirming' ? '正在确认启动结果…' : '正在准备推荐人才…'))}
                </span>
              )}
            </div>

            {/* Hero Card with 星云流边 (Blurred Conic Halo) */}
            <div className={`air-stage-hero-wrap${haloScanning ? ' is-scanning' : ''}${cardIsVerdict ? (cardIsPass ? ' is-pass' : ' is-reject') : ''}${cardIsExit ? ' is-exit' : ''}`}>
              <div className="air-stage-halo-blur" aria-hidden="true" />
              <div className="air-stage-halo-ring" aria-hidden="true" />

              <div
                ref={heroCardRef}
                key={`slot-${slotSeq}`}
                className={[
                  'air-stage-hero',
                  !isFailed && 'is-enter',
                  cardIsVerdict && (cardIsPass ? 'is-verdict-pass' : 'is-verdict-reject'),
                  cardIsExit && (cardIsPass ? 'is-exit-pass' : 'is-exit-reject'),
                ].filter(Boolean).join(' ')}
              >
                <div className="air-stage-verdict-wash" aria-hidden="true" />

                {cardIsVerdict && (
                  <div className={`air-stage-stamp${cardIsPass ? ' is-pass' : ' is-reject'}`}>
                    {cardIsPass ? '✓ 已达标' : '淘汰'}
                  </div>
                )}

                <div key={cardRow?.key ?? 'idle'} className="air-stage-hero-head air-stage-content-fade">
                  <span className={`air-stage-avatar${cardIsPass && cardIsVerdict ? ' is-pass' : ''}`} aria-hidden="true">
                    {isFailed ? '!' : avatarChar(cardRow?.name)}
                  </span>
                  <div className="air-stage-hero-id">
                    <h3>
                      {isFailed
                        ? '本轮寻聘启动失败'
                        : cardRow
                          ? (cardRow.name || '正在读取候选人')
                          : (phaseText || '正在连接浏览器扩展')}
                    </h3>
                    <p>
                      {isFailed
                        ? '请检查浏览器连接或职位设置后重试'
                        : cardRow
                          ? `${PLATFORMS[cardRow.platform].label}${cardRow.sourceTab ? ` · ${cardRow.sourceTab}` : ''}`
                          : (platformSummary || '准备开始自动筛选')}
                    </p>
                  </div>
                </div>

                <div className="air-stage-star-strip">
                  {cardStars != null ? (
                    <>
                      <span className={cardIsVerdict ? (cardIsPass ? 'air-stage-stars-pop is-pass' : 'air-stage-stars-pop') : undefined}>
                        {renderStarIcons(cardStars, 16)}
                      </span>
                      <strong className={`air-stage-score${cardIsVerdict && cardIsPass ? ' is-pass' : ''}`}>
                        {cardStars.toFixed(1)}★
                      </strong>
                    </>
                  ) : (
                    <>
                      <span className={`air-stage-star-skeleton${haloScanning ? ' is-active' : ''}`} aria-hidden="true">
                        {renderStarIcons(0, 15)}
                      </span>
                      <span className="air-stage-score-pending">
                        {isFailed ? '未开始' : <>
                          <span>门槛 {minStars.toFixed(1)}</span>
                          <svg className="air-stage-mini-star" width="11" height="11" viewBox="0 0 20 20" aria-hidden="true">
                            <path fill="currentColor" d="M10 1.6l2.58 5.23 5.77.84-4.18 4.07.99 5.75L10 14.77l-5.16 2.72.99-5.75L1.65 7.67l5.77-.84L10 1.6z" />
                          </svg>
                          <span className="air-stage-plus">+</span>
                        </>}
                      </span>
                    </>
                  )}
                </div>

                {!isFailed && !cardIsVerdict && cardRow?.liveEval?.latest ? (
                  <div className="air-stage-verdict-text is-live" aria-live="polite">
                    <div key={`${cardRow.key}:${cardRow.liveEval.seq}`} className="air-stage-live-item">
                      <div className="air-stage-live-head">
                        <span className={`air-stage-live-mark is-${cardRow.liveEval.latest.state}`} aria-hidden="true">
                          {cardRow.liveEval.latest.state === 'match' ? '✓'
                            : cardRow.liveEval.latest.state === 'partial' ? '◐'
                            : cardRow.liveEval.latest.state === 'mismatch' ? '✕' : '–'}
                        </span>
                        <span className="air-stage-live-label">{cardRow.liveEval.latest.label}</span>
                      </div>
                      <div className="air-stage-live-reason">{cardRow.liveEval.latest.reason}</div>
                    </div>
                  </div>
                ) : (
                  <p className="air-stage-verdict-text">
                    {isFailed
                      ? (launch?.error || '启动请求未成功，请返回检查后重试。')
                      : cardIsVerdict && cardRow
                        ? stageReason(cardRow, minStars)
                        : cardRow
                          ? liveStep
                          : 'AI 正在按岗位要求扫描候选人，每位达标与淘汰结果都会实时分流到下方两侧。'}
                  </p>
                )}

                <div className="air-stage-hairline" aria-hidden="true">
                  <span className={haloScanning ? 'is-indeterminate' : cardIsPass ? 'is-pass' : 'is-reject'} />
                </div>

                {isFailed && (
                  <div className="air-stage-failed-actions">
                    <button type="button" className="air-button air-button-primary" onClick={onClose}>
                      返回页面检查
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* Subtle Y-branching SVG guide connectors */}
            <svg viewBox="0 0 420 40" className="air-stage-branches" aria-hidden="true">
              <path
                className={`air-stage-branch${cardIsVerdict && !cardIsPass ? ' is-active-reject' : ''}`}
                d="M 196 2 C 196 22, 96 14, 96 38"
              />
              <path
                className={`air-stage-branch${cardIsVerdict && cardIsPass ? ' is-active-pass' : ''}`}
                d="M 224 2 C 224 22, 324 14, 324 38"
              />
            </svg>
          </div>

          {/* Permanent Two-Column Split Docks (Always visible side-by-side at any width) */}
          <div className="air-stage-docks">
            <section className={`air-stage-dock is-reject${hitDock === 'reject' ? ' is-hit' : ''}`} aria-label="已淘汰候选人">
              <header>
                <span>已淘汰</span>
                <b>{eliminatedRows.length}</b>
              </header>
              <div className="air-stage-dock-list">
                {eliminatedRows.length ? eliminatedRows.map(row => {
                  const open = expandedKey === screeningKey(row)
                  return (
                    <button
                      key={screeningKey(row)}
                      type="button"
                      className={`air-stage-chip is-reject${open ? ' is-open' : ''}`}
                      aria-expanded={open}
                      onClick={() => setExpandedKey(prev => prev === screeningKey(row) ? '' : screeningKey(row))}
                    >
                      <div className="air-stage-chip-main">
                        <strong>{row.name || '未命名候选人'}</strong>
                        <small title={stageReason(row, minStars)}>{stageReason(row, minStars)}</small>
                      </div>
                      <span className="air-stage-chip-badge is-reject">
                        {row.score != null ? `${scoreToStars(row.score).toFixed(1)}★` : stageEliminationTag(row, minStars)}
                      </span>
                    </button>
                  )
                }) : (
                  <p className="air-stage-dock-empty">未达标候选人会归入此处</p>
                )}
              </div>
            </section>

            <section className={`air-stage-dock is-pass${hitDock === 'pass' ? ' is-hit' : ''}`} aria-label="已达标晋级池">
              <header>
                <span>✓ 已达标</span>
                <b>{passedRows.length}</b>
              </header>
              <div className="air-stage-dock-list">
                {passedRows.length ? passedRows.map(row => {
                  const open = expandedKey === screeningKey(row)
                  return (
                    <button
                      key={screeningKey(row)}
                      type="button"
                      className={`air-stage-chip is-pass${open ? ' is-open' : ''}`}
                      aria-expanded={open}
                      onClick={() => setExpandedKey(prev => prev === screeningKey(row) ? '' : screeningKey(row))}
                    >
                      <div className="air-stage-chip-main">
                        <strong>
                          {row.name || '达标候选人'}
                          {greetedKeys.has(screeningKey(row)) && <span className="air-stage-chip-greet">已打招呼</span>}
                        </strong>
                        <small title={stageReason(row, minStars)}>{stageReason(row, minStars)}</small>
                      </div>
                      <span className="air-stage-chip-badge is-pass">
                        {row.score != null ? `${scoreToStars(row.score).toFixed(1)}★` : '达标'}
                      </span>
                    </button>
                  )
                }) : (
                  <p className="air-stage-dock-empty">达标人选会归入此处</p>
                )}
              </div>
            </section>
          </div>
        </main>
      ) : (
        /* 2B. Finale Summary */
        <main className="air-stage-finale-wrap">
          <div className="air-stage-finale">
            <span className={`air-stage-finale-pill${conclusion?.attention ? ' is-warn' : ' is-pass'}`}>
              {conclusion?.attention ? (conclusion.label || '本轮已中断') : '✓ 本轮寻聘已完成'}
            </span>
            <h2>
              {passedRows.length > 0
                ? `成功筛选出 ${passedRows.length} 位达标人选`
                : conclusion?.attention ? (run?.scanned === 0 ? '本轮尚未开始初筛' : '本轮寻聘未完成')
                : '本轮暂无达标人选'}
            </h2>
            <p className="air-stage-finale-sub">
              {conclusion?.attention
                ? settledList.length ? `${conclusion.reason} · 已保留 ${passedRows.length} 位达标、${eliminatedRows.length} 位淘汰记录` : conclusion.reason
                : `共筛选 ${settledList.length} 人 · 淘汰 ${eliminatedRows.length} 人 · 达标 ${passedRows.length} 人`}
            </p>

            {passedRows.length > 0 && (
              <div className="air-stage-winners">
                {passedRows.slice(0, 6).map(row => (
                  <div key={screeningKey(row)} className="air-stage-winner-card">
                    <span className="air-stage-winner-avatar">{avatarChar(row.name)}</span>
                    <strong>{row.name || '候选人'}</strong>
                    <small>{row.score != null ? `${scoreToStars(row.score).toFixed(1)}★` : '已达标'}</small>
                  </div>
                ))}
              </div>
            )}

            <div className="air-stage-finale-actions">
              <button type="button" className="air-button air-button-primary" onClick={onClose}>
                <PlayIcon aria-hidden="true" />
                {conclusion?.attention && !settledList.length ? '返回寻聘' : '进入人才列表'}
              </button>
              {(!conclusion?.attention || !!settledList.length || !!run?.scanned) && (
                <button type="button" className="air-button air-button-outline" onClick={() => { onClose(); onOpenScreening() }}>
                  <ReaderIcon aria-hidden="true" />
                  查看筛选流水
                </button>
              )}
            </div>
          </div>
        </main>
      )}

      {showSlowHint && (
        <aside className="air-stage-slow-banner" role="status" aria-live="polite">
          <InfoCircledIcon className="air-stage-slow-icon" aria-hidden="true" />
          <span className="air-stage-slow-text">
            当前模型{slowModelName ? `（${slowModelName}）` : ''}暂不支持快速模式，评估耗时可能较长。如需提升评估速度，可前往「寻聘设置」切换快速模型。
          </span>
          <div className="air-stage-slow-actions">
            {onStopAndOpenSettings && (
              <button type="button" className="air-stage-slow-action" disabled={stopping} onClick={onStopAndOpenSettings}>
                {isRunning ? '停止并去设置' : '去设置'}
              </button>
            )}
            <button type="button" className="air-stage-slow-close" aria-label="关闭提示" onClick={() => setSlowHintDismissed(true)}>
              <Cross2Icon aria-hidden="true" />
            </button>
          </div>
        </aside>
      )}
    </div>
  )
}
