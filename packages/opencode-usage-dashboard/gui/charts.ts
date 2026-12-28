// Pure chart-window and trend-row helpers shared by the renderer and tests.

import type { Timeline } from "./data.ts"
import { fmtAxisTime, lowStepHit } from "./format.ts"
import type { MessageMetric, TokenStats } from "./metrics.ts"

export interface ChartWindow {
  total: number
  factor: number
  visible: number
  start: number
  end: number
  maxStart: number
}

export type ZoomAction = "in" | "out" | "left" | "right" | "reset"

export function maxZoomFactor(total: number): number {
  return Math.max(1, Math.floor(total / 2))
}

export function chartWindow(total: number, zoom: number, start: number): ChartWindow {
  if (total <= 0) return { total: 0, factor: 1, visible: 0, start: 0, end: 0, maxStart: 0 }
  const factor = Math.max(1, Math.floor(zoom || 1))
  const visible = Math.max(1, Math.ceil(total / factor))
  const maxStart = Math.max(0, total - visible)
  const s = Math.min(Math.max(0, Math.floor(start || 0)), maxStart)
  return { total, factor, visible, start: s, end: Math.min(total, s + visible), maxStart }
}

export function adjustChartWindow(
  total: number,
  zoom: number,
  start: number,
  action: ZoomAction,
): { zoom: number; start: number } {
  const cur = chartWindow(total, zoom, start)
  if (action === "reset") return { zoom: 1, start: 0 }
  if (cur.total <= 0) return { zoom: 1, start: 0 }
  if (action === "in" || action === "out") {
    const nextFactor =
      action === "in"
        ? Math.min(maxZoomFactor(cur.total), cur.factor * 2)
        : Math.max(1, Math.floor(cur.factor / 2))
    if (nextFactor === cur.factor) return { zoom: cur.factor, start: cur.start }
    const nextVisible = Math.max(1, Math.ceil(cur.total / nextFactor))
    const center = cur.start + cur.visible / 2
    const nextStart = Math.round(center - nextVisible / 2)
    return { zoom: nextFactor, start: chartWindow(cur.total, nextFactor, nextStart).start }
  }
  const step = Math.max(1, Math.round(cur.visible / 4))
  const nextStart = action === "left" ? cur.start - step : cur.start + step
  return { zoom: cur.factor, start: chartWindow(cur.total, cur.factor, nextStart).start }
}

/** One row of the shared trend hover/zoom timeline. Turn rows and message rows differ by view. */
export interface TrendRow {
  key: string
  time: number | null
  tps: number | null
  ttftMs: number | null
  reasonTps: number | null
  cacheHitRate: number | null
  durationMs: number | null
  tokens: TokenStats
  cost: number
  lowHit: MessageMetric | null
  index?: number
  steps?: number
  question?: string | null
  questionKind?: string
  avgTpsZeroReason?: string | null
  seq?: number
  model?: any
  agent?: string | null
}

export function buildTrendRows(timeline: Timeline, view: "turns" | "messages"): TrendRow[] {
  if (view === "turns") {
    return timeline.turns.map((t) => ({
      key: "t" + t.index,
      time: t.startTime,
      tps: t.avgTps,
      ttftMs: t.firstTtftMs,
      reasonTps: t.reasonTps,
      cacheHitRate: t.cacheHitRate,
      durationMs: t.turnMs,
      tokens: t.tokens,
      cost: t.cost,
      lowHit: lowStepHit(t, timeline.turnSteps),
      index: t.index,
      steps: t.steps,
      question: t.question,
      questionKind: t.questionKind,
      avgTpsZeroReason: t.avgTpsZeroReason,
    }))
  }
  return timeline.items.map((m) => ({
    key: "m" + m.seq,
    time: m.time,
    tps: m.tps,
    ttftMs: m.ttftMs,
    reasonTps: m.reasonTps,
    cacheHitRate: m.cacheHitRate,
    durationMs: m.fullMs,
    tokens: m.tokens,
    cost: m.cost,
    lowHit: null,
    seq: m.seq,
    model: m.model,
    agent: m.agent,
  }))
}

export function trendRowLabel(row: TrendRow, index: number, byTime: boolean, view: "turns" | "messages"): string {
  if (byTime) return fmtAxisTime(row.time)
  return view === "turns" ? `第${row.index ?? index + 1}轮` : `#${row.seq ?? index + 1}`
}

export function trendRowTitle(row: TrendRow, index: number, view: "turns" | "messages"): string {
  return view === "turns" ? `第${row.index ?? index + 1}轮` : `#${row.seq ?? index + 1}`
}
