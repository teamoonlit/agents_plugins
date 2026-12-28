// Metric definitions for the usage dashboard. Keep docs/METRICS.md in sync when
// changing any formula or threshold in this file.

export const MIN_REASON_TOKENS = 50

export interface RawTokens {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export interface RawModel {
  id?: string
  modelID?: string
  providerID?: string
  variant?: string
}

export interface RawTime {
  created?: number
  firstToken?: number
  streamed?: number
  completed?: number
}

export interface RawContent {
  type?: string
  time?: { created?: number; completed?: number }
}

export interface RawAssistant {
  id: string
  type?: string
  time?: RawTime
  agent?: string
  model?: RawModel
  content?: RawContent[]
  finish?: string
  cost?: number
  tokens?: RawTokens
}

export interface TokenStats {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
}

export interface MessageMetric {
  id: string
  seq: number
  turnIndex?: number
  time: number | null
  agent: string | null
  model: RawModel | null
  finish: string | null
  tokens: TokenStats
  cacheHitRate: number | null
  cost: number
  latencyMs: number | null
  genSource: "streamed" | "completed" | null
  fullMs: number | null
  tps: number | null
  ttftMs: number | null
  reasonMs: number | null
  reasonTps: number | null
}

export interface Boundary {
  time: number
  text: string
  kind: "user" | "synthetic"
}

export interface Turn {
  index: number
  startTime: number | null
  question: string | null
  questionKind: string
  steps: MessageMetric[]
}

export interface TurnSummary {
  index: number
  question: string | null
  questionKind: string
  steps: number
  startTime: number | null
  turnMs: number | null
  firstTtftMs: number | null
  ttftMs: { avg: number | null; p50: number | null; p95: number | null; count: number }
  avgTps: number | null
  avgTpsZeroReason: string | null
  reasonTps: number | null
  tokens: TokenStats
  cost: number
  cacheHitRate: number | null
}

export interface Aggregate {
  steps: number
  tokens: TokenStats
  cost: number
  tps: number | null
  reasonTps: number | null
  cacheHitRate: number | null
  ttftMs: { avg: number | null; p50: number | null; p95: number | null; count: number }
  latencyMs: { avg: number | null; p50: number | null; p95: number | null }
}

export interface TurnAggregate {
  turns: number
  avgTps: number | null
  reasonTps: number | null
  ttftMs: { avg: number | null; p50: number | null; p95: number | null; count: number }
  turnMs: { avg: number | null; p50: number | null; p95: number | null }
}

export type PriceMap = Map<string, any[]>

export function tokenTotal(t: RawTokens | undefined): number {
  if (!t) return 0
  return (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (t.cache?.read || 0) + (t.cache?.write || 0)
}

export function cacheHitRate(cacheRead: number | undefined, input: number | undefined): number | null {
  const denom = (input || 0) + (cacheRead || 0)
  if (denom <= 0) return null
  return ((cacheRead || 0) / denom) * 100
}

export function modelKey(model: RawModel | null | undefined): string | null {
  if (!model) return null
  const id = model.id || model.modelID
  if (!id) return null
  return (model.providerID ? model.providerID + "/" : "") + id
}

export function buildPriceMap(models: any): PriceMap {
  const map: PriceMap = new Map()
  const list = Array.isArray(models) ? models : models?.data || []
  for (const m of list) {
    const k = modelKey(m)
    if (!k) continue
    const tiers = Array.isArray(m.cost) ? m.cost.filter((c: any) => c && c.input != null) : []
    if (tiers.length) map.set(k, tiers)
  }
  return map
}

export function priceTier(tiers: any[] | undefined, contextTokens: number): any | null {
  if (!tiers || !tiers.length) return null
  let chosen = tiers[0]
  for (const tier of tiers) {
    const size = tier.tier?.size
    if (size != null && (contextTokens || 0) > size) chosen = tier
  }
  return chosen
}

export function estimateCost(t: RawTokens | undefined, tiers: any[] | undefined): number {
  if (!t || !tiers || !tiers.length) return 0
  const input = t.input || 0
  const output = t.output || 0
  const reasoning = t.reasoning || 0
  const cacheRead = t.cache?.read || 0
  const cacheWrite = t.cache?.write || 0
  const p = priceTier(tiers, input + cacheRead + cacheWrite)
  if (!p) return 0
  return (
    (input * p.input +
      (output + reasoning) * p.output +
      cacheRead * (p.cache?.read || 0) +
      cacheWrite * (p.cache?.write || 0)) /
    1e6
  )
}

export function resolveCost(
  storedCost: number | null | undefined,
  rawTokens: RawTokens | undefined,
  model: RawModel | null | undefined,
  priceMap: PriceMap | undefined,
): number {
  if (storedCost != null && storedCost > 0) return storedCost
  return estimateCost(rawTokens, priceMap?.get?.(modelKey(model) || ""))
}

export function streamEnd(time: RawTime | undefined): number | null {
  if (!time) return null
  return time.streamed ?? time.completed ?? null
}

export function messageMetrics(msg: RawAssistant, seq: number, priceMap?: PriceMap): MessageMetric | null {
  const t = msg.tokens || {}
  const input = t.input || 0
  const output = t.output || 0
  const reasoning = t.reasoning || 0
  const cacheRead = t.cache?.read || 0
  const cacheWrite = t.cache?.write || 0
  const total = input + output + reasoning + cacheRead + cacheWrite
  if (total === 0) return null

  const created = msg.time?.created ?? null
  const streamed = msg.time?.streamed ?? null
  const completed = msg.time?.completed ?? null
  const end = streamEnd(msg.time)
  const latencyMs = created != null && completed != null ? completed - created : null
  const fullMs = created != null && end != null ? end - created : null
  const tps = fullMs != null && fullMs > 0 ? ((output + reasoning) / fullMs) * 1000 : null

  const rp = (msg.content || []).find((c) => c.type === "reasoning" && c.time && c.time.created != null)
  // 新版 OpenCode 在 assistant 消息上记录 time.firstToken（任意首 token，含纯文本响应）；
  // 旧消息没有该字段时回退到 reasoning part 的 created 时间。
  const firstToken = msg.time?.firstToken ?? null
  const ttftMs =
    created != null && firstToken != null
      ? firstToken - created
      : created != null && rp?.time?.created != null
        ? rp.time.created - created
        : null
  const reasonMs =
    rp?.time?.created != null && rp?.time?.completed != null ? rp.time.completed - rp.time.created : null
  const reasonTps =
    reasonMs != null && reasonMs > 0 && reasoning >= MIN_REASON_TOKENS
      ? ((output + reasoning) / reasonMs) * 1000
      : null

  return {
    id: msg.id,
    seq,
    time: created,
    agent: msg.agent || null,
    model: msg.model || null,
    finish: msg.finish || null,
    tokens: { input, output, reasoning, cacheRead, cacheWrite, total },
    cacheHitRate: cacheHitRate(cacheRead, input),
    cost: resolveCost(msg.cost, msg.tokens, msg.model, priceMap),
    latencyMs,
    genSource: streamed != null ? "streamed" : completed != null ? "completed" : null,
    fullMs,
    tps,
    ttftMs,
    reasonMs,
    reasonTps,
  }
}

export function percentile(sortedAsc: number[], p: number): number | null {
  const n = sortedAsc.length
  if (n === 0) return null
  if (n === 1) return sortedAsc[0]
  const idx = (p / 100) * (n - 1)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sortedAsc[lo]
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo)
}

export function aggregateMessages(items: MessageMetric[]): Aggregate {
  const acc: Aggregate = {
    steps: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    cost: 0,
    tps: null,
    reasonTps: null,
    cacheHitRate: null,
    ttftMs: { avg: null, p50: null, p95: null, count: 0 },
    latencyMs: { avg: null, p50: null, p95: null },
  }
  const ttftSamples: number[] = []
  const latSamples: number[] = []
  let tokSum = 0
  let winSum = 0
  let reasonTokSum = 0
  let reasonMsSum = 0

  for (const m of items) {
    if (!m) continue
    acc.steps++
    acc.tokens.input += m.tokens.input
    acc.tokens.output += m.tokens.output
    acc.tokens.reasoning += m.tokens.reasoning
    acc.tokens.cacheRead += m.tokens.cacheRead
    acc.tokens.cacheWrite += m.tokens.cacheWrite
    acc.tokens.total += m.tokens.total
    acc.cost += m.cost || 0

    if (m.fullMs != null && m.fullMs > 0) {
      tokSum += m.tokens.output + m.tokens.reasoning
      winSum += m.fullMs
    }
    if (m.reasonMs != null && m.reasonMs > 0 && m.tokens.reasoning >= MIN_REASON_TOKENS) {
      reasonTokSum += m.tokens.output + m.tokens.reasoning
      reasonMsSum += m.reasonMs
    }
    if (m.ttftMs != null) ttftSamples.push(m.ttftMs)
    if (m.latencyMs != null) latSamples.push(m.latencyMs)
  }

  const ttftSorted = [...ttftSamples].sort((a, b) => a - b)
  const latSorted = [...latSamples].sort((a, b) => a - b)

  acc.tps = winSum > 0 ? (tokSum / winSum) * 1000 : null
  acc.reasonTps = reasonMsSum > 0 ? (reasonTokSum / reasonMsSum) * 1000 : null
  acc.cacheHitRate = cacheHitRate(acc.tokens.cacheRead, acc.tokens.input)
  acc.ttftMs = {
    avg: ttftSamples.length ? ttftSamples.reduce((a, b) => a + b, 0) / ttftSamples.length : null,
    p50: percentile(ttftSorted, 50),
    p95: percentile(ttftSorted, 95),
    count: ttftSamples.length,
  }
  acc.latencyMs = {
    avg: latSamples.length ? latSamples.reduce((a, b) => a + b, 0) / latSamples.length : null,
    p50: percentile(latSorted, 50),
    p95: percentile(latSorted, 95),
  }
  return acc
}

export function buildTurns(items: MessageMetric[], boundaries: Boundary[]): Turn[] {
  if (!items.length && !boundaries.length) return []
  const bnd = [...boundaries].sort((a, b) => a.time - b.time)

  function newTurn(index: number, boundary: Boundary | undefined): Turn {
    return {
      index,
      startTime: boundary ? boundary.time : null,
      question: boundary ? (boundary.text || "").slice(0, 200) : null,
      questionKind: boundary ? boundary.kind : "none",
      steps: [],
    }
  }

  const turns: Turn[] = []
  let cur = newTurn(1, bnd[0])
  let bi = 0
  for (const m of items) {
    while (bi + 1 < bnd.length && m.time != null && m.time >= bnd[bi + 1].time) {
      turns.push(cur)
      bi++
      cur = newTurn(0, bnd[bi])
    }
    cur.steps.push(m)
  }
  turns.push(cur)
  return turns.filter((t) => t.steps.length > 0).map((t, i) => ({ ...t, index: i + 1 }))
}

export function summarizeTurn(turn: Turn): TurnSummary {
  const s = aggregateMessages(turn.steps)
  const first = turn.steps[0]
  const last = turn.steps[turn.steps.length - 1]

  let tokSum = 0
  let winSum = 0
  for (const m of turn.steps) {
    if (m.fullMs != null && m.fullMs > 0) {
      tokSum += m.tokens.output + m.tokens.reasoning
      winSum += m.fullMs
    }
  }
  const avgTps = winSum > 0 ? (tokSum / winSum) * 1000 : null
  let zeroReason: string | null = null
  if (avgTps == null) {
    if (tokSum === 0) zeroReason = "本轮无输出/思考 token"
    else zeroReason = "缺少 created/streamed 时间戳"
  }

  const endTime =
    last?.time != null && last?.fullMs != null
      ? last.time + last.fullMs
      : last?.time != null
        ? last.time + (last.latencyMs || 0)
        : null
  const startTime = turn.startTime ?? first?.time ?? null
  const turnMs = startTime != null && endTime != null ? endTime - startTime : null

  return {
    index: turn.index,
    question: turn.question,
    questionKind: turn.questionKind || "none",
    steps: turn.steps.length,
    startTime,
    turnMs,
    firstTtftMs: first?.ttftMs ?? null,
    ttftMs: s.ttftMs,
    avgTps,
    avgTpsZeroReason: zeroReason,
    reasonTps: s.reasonTps,
    tokens: s.tokens,
    cost: s.cost,
    cacheHitRate: s.cacheHitRate,
  }
}

export function aggregateTurns(turns: TurnSummary[]): TurnAggregate {
  const acc: TurnAggregate = {
    turns: turns.length,
    avgTps: null,
    reasonTps: null,
    ttftMs: { avg: null, p50: null, p95: null, count: 0 },
    turnMs: { avg: null, p50: null, p95: null },
  }
  const ttfts: number[] = []
  const durs: number[] = []
  for (const t of turns) {
    if (t.ttftMs?.p50 != null) ttfts.push(t.ttftMs.p50)
    if (t.turnMs != null) durs.push(t.turnMs)
  }
  const rateAvg = (key: "avgTps" | "reasonTps") => {
    const xs = turns.map((t) => t[key]).filter((v): v is number => v != null)
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null
  }
  acc.avgTps = rateAvg("avgTps")
  acc.reasonTps = rateAvg("reasonTps")
  acc.ttftMs = {
    avg: ttfts.length ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : null,
    p50: percentile([...ttfts].sort((a, b) => a - b), 50),
    p95: percentile([...ttfts].sort((a, b) => a - b), 95),
    count: ttfts.length,
  }
  acc.turnMs = {
    avg: durs.length ? durs.reduce((a, b) => a + b, 0) / durs.length : null,
    p50: percentile([...durs].sort((a, b) => a - b), 50),
    p95: percentile([...durs].sort((a, b) => a - b), 95),
  }
  return acc
}
