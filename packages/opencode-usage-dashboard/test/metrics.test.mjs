import assert from "node:assert/strict"
import test from "node:test"
import {
  MIN_REASON_TOKENS,
  aggregateMessages,
  aggregateTurns,
  buildPriceMap,
  buildTurns,
  cacheHitRate,
  estimateCost,
  messageMetrics,
  modelKey,
  percentile,
  priceTier,
  resolveCost,
  streamEnd,
  summarizeTurn,
  tokenTotal,
} from "../gui/metrics.ts"

function msg(overrides = {}) {
  return {
    id: "a1",
    type: "assistant",
    time: { created: 1000, firstToken: 1200, streamed: 2200, completed: 3000 },
    tokens: { input: 100, output: 50, reasoning: 60, cache: { read: 900, write: 100 } },
    content: [{ type: "reasoning", time: { created: 1210, completed: 1610 } }],
    agent: "build",
    finish: "stop",
    cost: 0,
    model: { providerID: "p", id: "m" },
    ...overrides,
  }
}

const close = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`)

test("tokenTotal and cacheHitRate use the five token components", () => {
  assert.equal(tokenTotal(undefined), 0)
  assert.equal(tokenTotal({ input: 100, output: 20, reasoning: 30, cache: { read: 400, write: 50 } }), 600)
  assert.equal(cacheHitRate(0, 0), null)
  assert.equal(cacheHitRate(900, 100), 90)
  assert.equal(cacheHitRate(0, 500), 0)
})

test("modelKey and buildPriceMap index models by provider/id and keep tiers", () => {
  assert.equal(modelKey({ providerID: "p", id: "m" }), "p/m")
  assert.equal(modelKey({ modelID: "m" }), "m")
  assert.equal(modelKey({}), null)
  const tiers = [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }]
  const map = buildPriceMap({ data: [{ providerID: "p", id: "m", cost: tiers }, { id: "skip" }] })
  assert.equal(map.size, 1)
  assert.deepEqual(map.get("p/m"), tiers)
})

test("priceTier picks the highest matching context tier and estimateCost prices all components", () => {
  const tiers = [
    { input: 1, output: 2, cache: { read: 0.1, write: 0.2 } },
    { tier: { type: "context", size: 100000 }, input: 2, output: 4, cache: { read: 0.2, write: 0.4 } },
  ]
  assert.equal(priceTier(tiers, 100000), tiers[0])
  assert.equal(priceTier(tiers, 100001), tiers[1])
  assert.equal(priceTier(undefined, 10), null)

  const tokens = { input: 1_000, output: 500, reasoning: 500, cache: { read: 2_000, write: 1_000 } }
  // Context is 4000 (input + cache.read + cache.write), so tier 0 applies:
  // (1000*1 + 1000*2 + 2000*0.1 + 1000*0.2) / 1e6 = 0.0034
  close(estimateCost(tokens, tiers), 0.0034)
  // Context > 100000 selects tier 1 (input 2, output 4, cache read 0.2, write 0.4):
  // (100000*2 + 1000*4 + 2000*0.2 + 1000*0.4) / 1e6 = 0.2048
  const large = { ...tokens, input: 100_000 }
  close(estimateCost(large, tiers), 0.2048)
  // Exactly at the boundary still uses tier 0; one token more switches tier.
  close(estimateCost({ ...tokens, input: 97_000 }, tiers), 0.0994)
  close(estimateCost({ ...tokens, input: 97_001 }, tiers), 0.198802)
  assert.equal(estimateCost(undefined, tiers), 0)
  assert.equal(estimateCost(tokens, []), 0)
})

test("resolveCost prefers a positive stored cost and falls back to pricing", () => {
  const tiers = [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }]
  const priceMap = buildPriceMap([{ providerID: "p", id: "m", cost: tiers }])
  const tokens = { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  assert.equal(resolveCost(0.123, tokens, { providerID: "p", id: "m" }, priceMap), 0.123)
  assert.equal(resolveCost(0, tokens, { providerID: "p", id: "m" }, priceMap), 1)
  assert.equal(resolveCost(null, tokens, { providerID: "p", id: "missing" }, priceMap), 0)
})

test("streamEnd prefers streamed and falls back to completed", () => {
  assert.equal(streamEnd({ streamed: 2000, completed: 3000 }), 2000)
  assert.equal(streamEnd({ completed: 3000 }), 3000)
  assert.equal(streamEnd({}), null)
})

test("messageMetrics skips zero-token steps and computes all per-step metrics", () => {
  assert.equal(messageMetrics(msg({ tokens: {} }), 1), null)
  const m = messageMetrics(msg(), 1)
  assert.equal(m.seq, 1)
  assert.equal(m.time, 1000)
  assert.equal(m.tokens.total, 1210)
  assert.equal(m.cacheHitRate, 90)
  assert.equal(m.genSource, "streamed")
  assert.equal(m.fullMs, 1200)
  assert.equal(m.latencyMs, 2000)
  close(m.tps, 110 / 1.2)
  assert.equal(m.ttftMs, 200)
  assert.equal(m.reasonMs, 400)
  close(m.reasonTps, 110 / 0.4)
})

test("TTFT prefers time.firstToken and falls back to reasoning.created", () => {
  const withFirstToken = messageMetrics(
    msg({
      time: { created: 1000, firstToken: 1100, streamed: 2100, completed: 3000 },
      content: [{ type: "reasoning", time: { created: 1600, completed: 2000 } }],
    }),
    1,
  )
  assert.equal(withFirstToken.ttftMs, 100)

  const withoutFirstToken = messageMetrics(
    msg({
      time: { created: 1000, streamed: 2100, completed: 3000 },
      content: [{ type: "reasoning", time: { created: 1600, completed: 2000 } }],
    }),
    1,
  )
  assert.equal(withoutFirstToken.ttftMs, 600)

  const withoutReasoningOrFirstToken = messageMetrics(
    msg({ time: { created: 1000, streamed: 2100, completed: 3000 }, content: [{ type: "text" }] }),
    1,
  )
  assert.equal(withoutReasoningOrFirstToken.ttftMs, null)
})

test("messageMetrics falls back to completed when streamed is missing and filters small reasoning samples", () => {
  const m = messageMetrics(
    msg({
      time: { created: 1000, firstToken: 1200, completed: 6000 },
      tokens: { input: 10, output: 50, reasoning: MIN_REASON_TOKENS - 1, cache: { read: 0, write: 0 } },
      content: [{ type: "reasoning", time: { created: 1300, completed: 1500 } }],
    }),
    1,
  )
  assert.equal(m.genSource, "completed")
  assert.equal(m.fullMs, 5000)
  close(m.tps, (50 + MIN_REASON_TOKENS - 1) / 5)
  assert.equal(m.reasonMs, 200)
  assert.equal(m.reasonTps, null)

  const atThreshold = messageMetrics(
    msg({
      tokens: { input: 10, output: 50, reasoning: MIN_REASON_TOKENS, cache: { read: 0, write: 0 } },
      content: [{ type: "reasoning", time: { created: 1300, completed: 1500 } }],
    }),
    1,
  )
  assert.ok(atThreshold.reasonTps != null)
  assert.equal(messageMetrics(msg({ content: [{ type: "reasoning", time: { created: 1300 } }] }), 1).reasonTps, null)
})

test("messageMetrics estimates cost from pricing when stored cost is zero", () => {
  const priceMap = buildPriceMap([
    { providerID: "p", id: "m", cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0 } }] },
  ])
  const estimated = messageMetrics(msg({ cost: 0 }), 1, priceMap)
  // 100*1 + 110*2 + 900*0.1 = 410 (in dollars per million) / 1e6
  close(estimated.cost, 0.00041)
  assert.equal(messageMetrics(msg({ cost: 0.5 }), 1, priceMap).cost, 0.5)
})

test("percentile uses linear interpolation and handles empty and single samples", () => {
  assert.equal(percentile([], 50), null)
  assert.equal(percentile([7], 95), 7)
  assert.equal(percentile([0, 10], 50), 5)
  assert.equal(percentile([0, 10, 20, 30, 40], 95), 38)
})

test("aggregateMessages uses weighted rates, filters reasoning like steps, and aggregates percentiles", () => {
  const empty = aggregateMessages([])
  assert.equal(empty.steps, 0)
  assert.equal(empty.tps, null)
  assert.equal(empty.reasonTps, null)
  assert.equal(empty.ttftMs.p95, null)

  const mk = (extra) =>
    messageMetrics(
      msg({
        tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 100, write: 0 } },
        content: [{ type: "text" }],
        cost: 0.1,
        ...extra,
      }),
      1,
    )
  const items = [
    mk({ id: "a", time: { created: 0, firstToken: 100, streamed: 1000, completed: 1200 } }), // tps 100, ttft 100, lat 1200
    mk({
      id: "b",
      time: { created: 2000, firstToken: 2300, streamed: 5000, completed: 5400 },
      tokens: { input: 100, output: 600, reasoning: 0, cache: { read: 300, write: 0 } },
    }), // tps 200, ttft 300, lat 3400
    mk({
      id: "c",
      time: { created: 6000, firstToken: 6500, streamed: 7000, completed: 9000 },
      tokens: { input: 100, output: 100, reasoning: MIN_REASON_TOKENS - 1, cache: { read: 100, write: 0 } },
      content: [{ type: "reasoning", time: { created: 6100, completed: 6300 } }],
    }), // reasoning < threshold: excluded from reasonTps
    mk({
      id: "d",
      time: { created: 10000, firstToken: 10900, streamed: 11000, completed: 12000 },
      tokens: { input: 100, output: 100, reasoning: MIN_REASON_TOKENS, cache: { read: 100, write: 0 } },
      content: [{ type: "reasoning", time: { created: 10100, completed: 10400 } }],
    }), // included in reasonTps: (100+50)/0.3 = 500
  ]
  const agg = aggregateMessages(items)
  assert.equal(agg.steps, 4)
  assert.equal(agg.tokens.total, 1999)
  // Generation windows: 1000, 3000, 1000, 1000 (ms), output+reasoning: 100, 600, 149, 150
  close(agg.tps, ((100 + 600 + 149 + 150) / 6000) * 1000)
  // Only step d contributes to reasoning throughput.
  close(agg.reasonTps, (150 / 300) * 1000)
  close(agg.cacheHitRate, 60)
  close(agg.cost, 0.4)
  assert.equal(agg.ttftMs.count, 4)
  assert.equal(agg.ttftMs.avg, (100 + 300 + 500 + 900) / 4)
  assert.equal(agg.ttftMs.p50, 400)
  close(agg.ttftMs.p95, 500 + 0.85 * 400)
  assert.equal(agg.latencyMs.p50, 2500)
})

test("buildTurns, summarizeTurn, low-hit handling, and aggregateTurns", () => {
  const mk = (id, created, firstToken, streamed, tokens, content = [{ type: "text" }]) =>
    messageMetrics(
      msg({ id, time: { created, firstToken, streamed, completed: streamed + 100 }, tokens, content, cost: 0.1 }),
      1,
    )
  const a = mk("a", 1100, 1300, 2100, { input: 100, output: 100, reasoning: 0, cache: { read: 900, write: 0 } })
  const b = mk("b", 5000, 5400, 9000, { input: 1200, output: 600, reasoning: 0, cache: { read: 0, write: 0 } })
  const c = mk("c", 21000, 21100, 22000, { input: 100, output: 50, reasoning: 0, cache: { read: 100, write: 0 } })
  const items = [a, b, c]
  items.forEach((m, i) => {
    m.seq = i + 1
  })
  const boundaries = [
    { time: 1000, text: "q1", kind: "user" },
    { time: 10000, text: "system reminder", kind: "synthetic" },
    { time: 20000, text: "q2", kind: "user" },
  ]
  const rawTurns = buildTurns(items, boundaries)
  assert.equal(rawTurns.length, 2)
  assert.deepEqual(rawTurns[0].steps.map((m) => m.id), ["a", "b"])
  assert.deepEqual(rawTurns[1].steps.map((m) => m.id), ["c"])
  assert.equal(rawTurns[0].question, "q1")
  assert.equal(rawTurns[1].question, "q2")

  const t1 = summarizeTurn(rawTurns[0])
  assert.equal(t1.index, 1)
  assert.equal(t1.steps, 2)
  assert.equal(t1.startTime, 1000)
  assert.equal(t1.turnMs, 8000) // last message ends at 5000+4000
  close(t1.avgTps, (700 / 5000) * 1000)
  assert.equal(t1.firstTtftMs, a.ttftMs)
  assert.equal(t1.ttftMs.p50, 300)
  assert.equal(t1.tokens.cacheRead, 900)
  assert.equal(t1.tokens.input, 1300)
  close(t1.cacheHitRate, (900 / 2200) * 100)
  assert.equal(t1.avgTpsZeroReason, null)

  const t2 = summarizeTurn(rawTurns[1])
  assert.equal(t2.turnMs, 2000)
  close(t2.avgTps, 50)

  const agg = aggregateTurns([t1, t2])
  assert.equal(agg.turns, 2)
  close(agg.avgTps, (t1.avgTps + t2.avgTps) / 2)
  assert.equal(agg.reasonTps, null)
  assert.equal(agg.ttftMs.count, 2)
  assert.equal(agg.ttftMs.avg, (300 + 100) / 2)
  assert.equal(agg.ttftMs.p50, 200)
  assert.equal(agg.turnMs.avg, 5000)
  assert.equal(agg.turnMs.p50, 5000)
  close(agg.turnMs.p95, 2000 + 0.95 * 6000)
})

test("summarizeTurn reports why generation speed is unavailable", () => {
  const m = messageMetrics(
    msg({
      time: { created: 1000, firstToken: 1200 },
      tokens: { input: 100, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      content: [{ type: "text" }],
    }),
    1,
  )
  const turn = summarizeTurn(buildTurns([m], [{ time: 900, text: "q", kind: "user" }])[0])
  assert.equal(turn.avgTps, null)
  assert.equal(turn.avgTpsZeroReason, "本轮无输出/思考 token")
})
