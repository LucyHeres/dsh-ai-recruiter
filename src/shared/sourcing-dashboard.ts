import type { Platform } from './workbench.js'

export type DashboardRange = '7d' | '30d' | 'all'

export interface SourcingDashboardRequest {
  range?: DashboardRange
  jobId?: string
}

export interface DashboardJobOption {
  id: string
  name: string
  department: string
  city: string
  roundCount: number
}

export interface DashboardRoundBubble {
  id: string
  label: string
  jobId: string
  jobName: string
  platform: Platform
  color: string
  scanned: number
  evaluated: number
  qualified: number
  qualRate: number
  resumes: number
  createdAt: string
}

export interface DashboardHeatmapCell {
  weekIndex: number
  dayIndex: number
  date: string
  rounds: number
  scanned: number
}

export interface DashboardHeatmap {
  weeks: string[]
  days: string[]
  cells: DashboardHeatmapCell[]
}

export interface DashboardScoreBucket {
  range: string
  min: number
  max: number
  count: number
}

export interface DashboardRejectSlice {
  key: string
  name: string
  count: number
  color: string
  desc?: string
}

export interface DashboardRadarSeries {
  id: Platform
  name: string
  color: string
  values: number[]
  raw: string[]
  viewed: number
  qualified: number
  resumes: number
  imported: number
}

export interface DashboardPositionRow {
  id: string
  name: string
  department: string
  city: string
  platforms: Platform[]
  viewed: number
  qualified: number
  greeted: number
  resumes: number
  imported: number
  avgScore: number | null
  threshold: number
  replyRate: number | null
}

export interface SourcingDashboardData {
  range: DashboardRange
  jobId: string
  jobTitle: string
  generatedAt: string
  jobOptions: DashboardJobOption[]
  roi: {
    savedHours: number
    imported: number
    rounds: number
    autoGreeted: number
    avgScore: number | null
    successRate: number | null
  }
  kpis: {
    viewed: number
    viewedDeltaPct: number | null
    evaluated: number
    listRejected: number
    listFilterSavedPct: number | null
    qualified: number
    qualifiedRate: number | null
    greeted: number
    greetRate: number | null
    autoGreeted: number
    autoGreetRate: number | null
    resumes: number
    resumeRate: number | null
    imported: number
    importRate: number | null
  }
  roundBubbles: DashboardRoundBubble[]
  heatmap: DashboardHeatmap
  scoreBuckets: DashboardScoreBucket[]
  rejectInner: DashboardRejectSlice[]
  rejectOuter: DashboardRejectSlice[]
  radarAxes: string[]
  radarSeries: DashboardRadarSeries[]
  positions: DashboardPositionRow[]
}
