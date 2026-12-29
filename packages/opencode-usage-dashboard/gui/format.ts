import { percentile, type MessageMetric, type TurnSummary } from "./metrics.ts"

export function fmtNum(n: number | null | undefined): string {
  return n == null ? "—" : n.toLocaleString("en-US")
}

export function fmtCompact(n: number | null | undefined): string {
  if (n == null) return "—"
  const a = Math.abs(n)
  if (a >= 1e9) return (n / 1e9).toFixed(2) + "B"
  if (a >= 1e6) return (n / 1e6).toFixed(2) + "M"
  if (a >= 1e3) return (n / 1e3).toFixed(1) + "K"
  return String(n)
}

export function fmtCost(c: number | null | undefined): string {
  return "$" + (c == null ? "0" : c.toFixed(4))
}

export function fmtPct(p: number | null | undefined): string {
  return p == null ? "—" : p.toFixed(1) + "%"
}

export function fmtMs(ms: number | null | undefined): string {
  if (ms == null) return "—"
  return ms >= 1000 ? (ms / 1000).toFixed(2) + "s" : Math.round(ms) + "ms"
}

export function fmtDur(ms: number | null | undefined): string {
  if (ms == null) return "—"
  if (ms < 1000) return Math.round(ms) + "ms"
  const s = ms / 1000
  const trim = (v: number) => (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1))
  if (s < 60) return trim(s) + "s"
  const m = s / 60
  if (m < 60) return trim(m) + "m"
  return trim(m / 60) + "h"
}

export function fmtTps(t: number | null | undefined): string {
  return t == null ? "—" : t.toFixed(1)
}

// Plugin JS runs in UTC, so format epoch ms with the host-provided local UTC offset
// (`System.UtcOffset(ms)`, seconds east of UTC) instead of relying on Date's local getters.
function utcDate(ms: number, offsetSeconds: number): Date {
  return new Date(ms + (Number.isFinite(offsetSeconds) ? offsetSeconds : 0) * 1000)
}

export function fmtTime(ms: number | null | undefined, offsetSeconds = 0): string {
  if (!ms) return "—"
  const d = utcDate(ms, offsetSeconds)
  const p = (x: number) => String(x).padStart(2, "0")
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

export function fmtAxisTime(ms: number | null | undefined, offsetSeconds = 0): string {
  if (!ms) return "—"
  const d = utcDate(ms, offsetSeconds)
  const p = (x: number) => String(x).padStart(2, "0")
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
}

export function relTime(ms: number | null | undefined): string {
  if (!ms) return "—"
  const diff = Date.now() - ms
  const m = Math.floor(diff / 60000)
  if (m < 1) return "刚刚"
  if (m < 60) return m + " 分钟前"
  const h = Math.floor(m / 60)
  if (h < 24) return h + " 小时前"
  return Math.floor(h / 24) + " 天前"
}

export function modelName(m: any): string {
  return m ? m.id || m.modelID || "?" : "—"
}

export function modelLabel(m: any): string {
  if (!m) return "—"
  const provider = m.providerID ? m.providerID + "/" : ""
  const v = m.variant && m.variant !== "default" ? " " + m.variant : ""
  return provider + (m.id || m.modelID || "?") + v
}

export const STEP_LOW_HIT_PCT = 30
export const MIN_STEP_DENOM = 1000

export function hitDenom(x: MessageMetric): number {
  return (x.tokens?.input || 0) + (x.tokens?.cacheRead || 0)
}

export function lowStepHit(turn: TurnSummary | null | undefined, turnSteps: Map<number, MessageMetric[]>): MessageMetric | null {
  if (!turn) return null
  let worst: MessageMetric | null = null
  for (const s of turnSteps.get(turn.index) || []) {
    if (s.cacheHitRate == null || hitDenom(s) < MIN_STEP_DENOM) continue
    if (s.cacheHitRate >= STEP_LOW_HIT_PCT) continue
    if (s.seq === 1) continue
    if (!worst || s.cacheHitRate < worst.cacheHitRate!) worst = s
  }
  return worst
}

export function p95Tps(items: MessageMetric[]): number | null {
  const xs = items
    .map((m) => m.tps)
    .filter((v): v is number => v != null)
    .sort((a, b) => a - b)
  return percentile(xs, 95)
}
