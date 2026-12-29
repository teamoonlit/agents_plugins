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

/** Number of most recent rows shown by the trend chart "recent" range. */
export const TREND_RECENT_LIMIT = 100

export function selectTrendRows(rows: TrendRow[], range: "recent" | "all"): TrendRow[] {
  return range === "recent" ? rows.slice(-TREND_RECENT_LIMIT) : rows
}

/**
 * Charts only accept `number[]`, so missing or zero points would draw drops to zero.
 * Replaces non-positive gaps with values linearly interpolated between the nearest positive
 * neighbors. Leading/trailing gaps repeat the nearest positive value; all-gap input stays zero.
 */
export function interpolatePositiveSeries(values: (number | null | undefined)[]): number[] {
  const out = values.map((v) => (v != null && Number.isFinite(v) && v > 0 ? Number(v) : 0))
  const known: number[] = []
  for (let i = 0; i < out.length; i++) if (out[i] > 0) known.push(i)
  if (known.length === 0) return out
  const first = known[0]
  const last = known[known.length - 1]
  for (let i = 0; i < first; i++) out[i] = out[first]
  for (let i = last + 1; i < out.length; i++) out[i] = out[last]
  for (let k = 1; k < known.length; k++) {
    const a = known[k - 1]
    const b = known[k]
    if (b - a <= 1) continue
    const va = out[a]
    const vb = out[b]
    for (let i = a + 1; i < b; i++) {
      out[i] = va + ((vb - va) * (i - a)) / (b - a)
    }
  }
  return out.map((v) => Number(v.toFixed(2)))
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

export function trendRowLabel(
  row: TrendRow,
  index: number,
  byTime: boolean,
  view: "turns" | "messages",
  offsetSeconds = 0,
): string {
  if (byTime) return fmtAxisTime(row.time, offsetSeconds)
  return view === "turns" ? `第${row.index ?? index + 1}轮` : `#${row.seq ?? index + 1}`
}

export function trendRowTitle(row: TrendRow, index: number, view: "turns" | "messages"): string {
  return view === "turns" ? `第${row.index ?? index + 1}轮` : `#${row.seq ?? index + 1}`
}
