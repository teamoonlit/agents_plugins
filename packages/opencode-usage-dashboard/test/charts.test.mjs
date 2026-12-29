import assert from "node:assert/strict"
import test from "node:test"
import {
  adjustChartWindow,
  buildTrendRows,
  chartWindow,
  interpolatePositiveSeries,
  maxZoomFactor,
  selectTrendRows,
  TREND_RECENT_LIMIT,
  trendRowLabel,
  trendRowTitle,
} from "../gui/charts.ts"
import { buildTimeline } from "../gui/data.ts"
import {
  fmtAxisTime,
  fmtCompact,
  fmtCost,
  fmtDur,
  fmtMs,
  fmtPct,
  fmtTime,
  fmtTps,
  lowStepHit,
  p95Tps,
} from "../gui/format.ts"

test("chartWindow clamps zoom and start to valid bounds", () => {
  assert.deepEqual(chartWindow(0, 4, 3), { total: 0, factor: 1, visible: 0, start: 0, end: 0, maxStart: 0 })
  assert.deepEqual(chartWindow(10, 1, 0), { total: 10, factor: 1, visible: 10, start: 0, end: 10, maxStart: 0 })
  assert.deepEqual(chartWindow(10, 4, 0), { total: 10, factor: 4, visible: 3, start: 0, end: 3, maxStart: 7 })
  assert.deepEqual(chartWindow(10, 4, 99), { total: 10, factor: 4, visible: 3, start: 7, end: 10, maxStart: 7 })
  assert.deepEqual(chartWindow(10, 0, -5), { total: 10, factor: 1, visible: 10, start: 0, end: 10, maxStart: 0 })
  assert.deepEqual(chartWindow(1, 8, 0), { total: 1, factor: 8, visible: 1, start: 0, end: 1, maxStart: 0 })
})

test("adjustChartWindow zooms around the visible center, pans in quarter-window steps, and resets", () => {
  assert.equal(maxZoomFactor(0), 1)
  assert.equal(maxZoomFactor(2), 1)
  assert.equal(maxZoomFactor(3), 1)
  assert.equal(maxZoomFactor(4), 2)
  assert.equal(maxZoomFactor(10), 5)

  const zoomed = adjustChartWindow(10, 1, 0, "in")
  assert.deepEqual(zoomed, { zoom: 2, start: 3 })
  const zoomedAgain = adjustChartWindow(10, zoomed.zoom, zoomed.start, "in")
  assert.deepEqual(zoomedAgain, { zoom: 4, start: 4 })
  const maxed = adjustChartWindow(10, zoomedAgain.zoom, zoomedAgain.start, "in")
  assert.deepEqual(maxed, { zoom: 5, start: 5 })
  assert.deepEqual(adjustChartWindow(10, maxed.zoom, maxed.start, "in"), maxed)

  assert.deepEqual(adjustChartWindow(10, 2, 3, "out"), { zoom: 1, start: 0 })
  assert.deepEqual(adjustChartWindow(10, 1, 0, "out"), { zoom: 1, start: 0 })

  assert.deepEqual(adjustChartWindow(10, 2, 3, "left"), { zoom: 2, start: 2 })
  assert.deepEqual(adjustChartWindow(10, 2, 3, "right"), { zoom: 2, start: 4 })
  assert.deepEqual(adjustChartWindow(10, 1, 0, "right"), { zoom: 1, start: 0 })
  assert.deepEqual(adjustChartWindow(10, 1, 0, "left"), { zoom: 1, start: 0 })
  assert.deepEqual(adjustChartWindow(10, 2, 7, "right"), { zoom: 2, start: 5 })

  assert.deepEqual(adjustChartWindow(10, 4, 5, "reset"), { zoom: 1, start: 0 })
  assert.deepEqual(adjustChartWindow(0, 4, 5, "in"), { zoom: 1, start: 0 })
})

test("formatting helpers handle missing and large values", () => {
  assert.equal(fmtCompact(999), "999")
  assert.equal(fmtCompact(1500), "1.5K")
  assert.equal(fmtCompact(2_500_000), "2.50M")
  assert.equal(fmtCompact(null), "—")
  assert.equal(fmtCost(0.012345), "$0.0123")
  assert.equal(fmtCost(0), "$0.0000")
  assert.equal(fmtCost(undefined), "$0")
  assert.equal(fmtPct(42.25), "42.3%")
  assert.equal(fmtPct(null), "—")
  assert.equal(fmtMs(null), "—")
  assert.equal(fmtMs(450.6), "451ms")
  assert.equal(fmtMs(1234), "1.23s")
  assert.equal(fmtDur(999), "999ms")
  assert.equal(fmtDur(1500), "1.5s")
  assert.equal(fmtDur(60_000), "1m")
  assert.equal(fmtDur(90_000), "1.5m")
  assert.equal(fmtDur(3_600_000), "1h")
  assert.equal(fmtTps(12.34), "12.3")
  assert.equal(fmtTps(null), "—")
  assert.equal(fmtAxisTime(null), "—")
  assert.match(fmtAxisTime(Date.UTC(2026, 0, 2, 3, 4, 5)), /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  // Offset is seconds east of UTC (host System.UtcOffset), independent of the JS runtime timezone.
  assert.equal(fmtTime(Date.UTC(2026, 0, 2, 23, 4), 8 * 3600), "2026-01-03 07:04")
  assert.equal(fmtAxisTime(Date.UTC(2026, 0, 2, 23, 4, 5), 8 * 3600), "01-03 07:04:05")
  assert.equal(fmtTime(Date.UTC(2026, 0, 2, 3, 4), -5 * 3600), "2026-01-01 22:04")
})

function assistant(id, created, extra = {}) {
  return {
    id,
    type: "assistant",
    time: { created, firstToken: created + 100, streamed: created + 1000, completed: created + 1100 },
    tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    content: [{ type: "text" }],
    cost: 0.01,
    model: { providerID: "p", id: "m" },
    agent: "build",
    ...extra,
  }
}

function sampleTimeline() {
  const raw = {
    assistant: [
      // seq 1: 0% hit is ignored for low-hit marking because it is the first step of the session
      assistant("a1", 1100, { tokens: { input: 2000, output: 100, cache: { read: 0, write: 0 } } }),
      // seq 2: low hit step (0% < 30%, denominator 1500 >= 1000)
      assistant("a2", 1600, { tokens: { input: 1500, output: 100, cache: { read: 0, write: 0 } } }),
      // turn 2, seq 3: low hit too
      assistant("a3", 9100, { tokens: { input: 1200, output: 100, cache: { read: 0, write: 0 } } }),
    ],
    users: [
      { id: "u1", time: { created: 1000 }, text: "first" },
      { id: "u2", time: { created: 9000 }, text: "second" },
    ],
    synthetics: [],
  }
  return buildTimeline("s1", raw, new Map())
}

test("buildTrendRows derives turn rows with low-hit markers and message rows with models", () => {
  const timeline = sampleTimeline()
  const turnRows = buildTrendRows(timeline, "turns")
  assert.equal(turnRows.length, 2)
  assert.equal(turnRows[0].key, "t1")
  assert.equal(turnRows[0].index, 1)
  assert.equal(turnRows[0].question, "first")
  assert.equal(turnRows[0].steps, 2)
  assert.equal(turnRows[0].durationMs, timeline.turns[0].turnMs)
  assert.equal(turnRows[0].lowHit.id, "a2")
  assert.equal(turnRows[0].tokens.total, timeline.turns[0].tokens.total)
  assert.equal(turnRows[1].index, 2)
  assert.equal(turnRows[1].lowHit.id, "a3")

  const messageRows = buildTrendRows(timeline, "messages")
  assert.equal(messageRows.length, 3)
  assert.deepEqual(messageRows.map((r) => r.seq), [1, 2, 3])
  assert.deepEqual(messageRows.map((r) => r.key), ["m1", "m2", "m3"])
  assert.equal(messageRows[0].lowHit, null)
  assert.equal(messageRows[0].model.id, "m")
  assert.equal(messageRows[0].agent, "build")
  assert.equal(messageRows[0].durationMs, timeline.items[0].fullMs)
})

test("selectTrendRows keeps the latest 100 rows for recent and all rows otherwise", () => {
  assert.equal(TREND_RECENT_LIMIT, 100)
  const rows = buildTrendRows(sampleTimeline(), "messages")
  const many = Array.from({ length: 105 }, (_, i) => ({ ...rows[0], key: "m" + (i + 1), seq: i + 1 }))
  const recent = selectTrendRows(many, "recent")
  assert.equal(recent.length, 100)
  assert.equal(recent[0].seq, 6)
  assert.equal(recent.at(-1).seq, 105)
  assert.equal(selectTrendRows(many, "all"), many)
  assert.equal(selectTrendRows(many, "all").length, 105)
})

test("interpolatePositiveSeries fills zero/null gaps linearly and extends nearest positive edges", () => {
  assert.deepEqual(interpolatePositiveSeries([0, 10, 0, 0, 40, 0]), [10, 10, 20, 30, 40, 40])
  assert.deepEqual(interpolatePositiveSeries([null, 30, undefined, 0]), [30, 30, 30, 30])
  assert.deepEqual(interpolatePositiveSeries([5, null, 5]), [5, 5, 5])
  assert.deepEqual(interpolatePositiveSeries([0, null, 0]), [0, 0, 0])
  assert.deepEqual(interpolatePositiveSeries([]), [])
})

test("trend labels use indexes, message numbers, or local axis times", () => {
  const rows = buildTrendRows(sampleTimeline(), "turns")
  assert.equal(trendRowLabel(rows[0], 0, false, "turns"), "第1轮")
  assert.equal(trendRowTitle(rows[1], 1, "turns"), "第2轮")
  assert.equal(trendRowLabel({ ...rows[0], index: undefined }, 4, false, "turns"), "第5轮")
  assert.equal(trendRowTitle({ ...rows[0], index: undefined }, 4, "turns"), "第5轮")
  assert.equal(trendRowLabel({ ...rows[0], seq: 7 }, 0, false, "messages"), "#7")
  assert.equal(trendRowTitle({ ...rows[0], seq: undefined }, 2, "messages"), "#3")
  assert.equal(trendRowLabel(rows[0], 0, true, "turns"), fmtAxisTime(rows[0].time))
})

test("lowStepHit skips tiny denominators, seq 1, and healthy steps, and picks the worst step", () => {
  const timeline = sampleTimeline()
  const items = timeline.items
  assert.equal(lowStepHit({ index: 1 }, new Map([[1, [items[0]]]])), null)
  assert.equal(lowStepHit({ index: 1 }, new Map([[1, [items[0], items[1]]]])).id, "a2")
  assert.equal(lowStepHit({ index: 1 }, new Map([[1, [items[0], { ...items[1], seq: 2, cacheHitRate: 29, tokens: { ...items[1].tokens, input: 999, cacheRead: 0 } }]]])), null)
  const worst = { ...items[1], seq: 3, cacheHitRate: 10, tokens: { ...items[1].tokens, input: 1200, cacheRead: 0 } }
  const worse = { ...items[1], seq: 4, cacheHitRate: 20 }
  assert.equal(lowStepHit({ index: 1 }, new Map([[1, [worst, worse]]])).seq, 3)
  assert.equal(lowStepHit(null, new Map()), null)
})

test("p95Tps ignores missing values and returns null for an empty sample", () => {
  assert.equal(p95Tps([]), null)
  assert.equal(p95Tps([{ tps: null }, { tps: undefined }]), null)
  const result = p95Tps([{ tps: 10 }, { tps: 50 }, { tps: null }, { tps: 20 }, { tps: 30 }])
  // sorted [10, 20, 30, 50]; 95% index = 2.85 -> 30 + 0.85*20 = 47
  assert.ok(Math.abs(result - 47) < 1e-9)
})
