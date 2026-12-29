import assert from "node:assert/strict"
import test from "node:test"
import { registerHooks } from "node:module"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/ui") {
      return { url: new URL("./ui-stub.mjs", import.meta.url).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

globalThis.task = {
  spawn(fn) {
    Promise.resolve().then(fn).catch(() => {})
  },
  wait() {
    return Promise.resolve(0)
  },
}

const { createDashboardState, renderDashboard, renderMcpPopover } = await import("../gui/dashboard.ts")

const flush = () => new Promise((resolve) => setTimeout(resolve, 20))

const MODEL = { providerID: "p1", id: "m1", variant: "high" }
const tokens = (input, output, reasoning, cacheRead = 0) => ({
  input,
  output,
  reasoning,
  cache: { read: cacheRead, write: 0 },
})

function assistant(id, created, firstToken, streamed, completed, tk, cost) {
  return {
    id,
    type: "assistant",
    time: { created, firstToken, streamed, completed },
    agent: "build",
    model: MODEL,
    content: reasoningParts(tk.reasoning),
    finish: "stop",
    cost,
    tokens: tk,
  }
}

function reasoningParts(reasoning) {
  if (!reasoning) return [{ type: "text", text: "answer" }]
  return [{ type: "reasoning", text: "think", time: { created: 0, completed: Math.max(1, reasoning * 10) } }]
}

const rawAssistant = [
  assistant("a1", 1100, 1300, 2100, 2200, tokens(1000, 100, 60, 100), 0.001),
  assistant("a2", 2500, 2900, 3900, 4000, tokens(1200, 200, 0, 0), 0.002),
  assistant("a3", 5100, 5600, 8100, 8200, tokens(200, 300, 0, 800), 0.003),
  assistant("a4", 9100, 9300, 10100, 10200, tokens(100, 400, 50, 900), 0.004),
  assistant("a5", 12100, 12600, 15100, 15200, tokens(100, 500, 100, 900), 0.005),
]
const rawUsers = [
  { id: "u1", type: "user", time: { created: 1000 }, text: "First question" },
  { id: "u2", type: "user", time: { created: 5000 }, text: "Second question" },
  { id: "u3", type: "user", time: { created: 9000 }, text: "Third question" },
  { id: "u4", type: "user", time: { created: 12000 }, text: "Fourth question" },
]

const session = (id, title, parentID, updated, tk) => ({
  id,
  projectID: "p1",
  title,
  parentID,
  model: MODEL,
  cost: 0.01,
  tokens: tk,
  outcome: "succeeded",
  time: { created: 1000, updated },
  location: { directory: "D:/x" },
})

const rootSessions = [
  session("s1", "Test session", undefined, 15200, tokens(2600, 1500, 210, 2700)),
  session("s2", "Older session", undefined, 5000, tokens(100, 50, 0, 500)),
]
const childSession = session("s1c", "Child session", "s1", 14000, tokens(300, 100, 0, 200))
const allSessions = [rootSessions[0], rootSessions[1], childSession]

const projects = [
  { id: "p1", canonical: "D:/x", name: "Project X" },
  { id: "p2", canonical: "D:/y/z" },
]
const active = { data: { s1: { type: "running" } } }
const models = {
  location: { directory: "D:/x" },
  data: [
    {
      id: "m1",
      providerID: "p1",
      cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0.2 } }],
    },
  ],
}
const mcp = {
  location: { directory: "D:/x" },
  data: [
    { name: "browse", status: { status: "connected" } },
    { name: "broken", status: { status: "failed", error: "spawn ENOENT" } },
    { name: "auth", status: { status: "needs_auth" } },
  ],
}
const config = [
  {
    type: "document",
    path: "global",
    info: {
      mcp: {
        servers: {
          browse: { type: "local", command: ["browse", "mcp"] },
          disabledOne: { type: "remote", url: "https://disabled.example/mcp", enabled: false },
        },
      },
    },
  },
]

function makeEnv(options = {}) {
  let generation = 0
  let version = 0
  const calls = []
  const popoverCalls = []
  const toasts = []
  const resource = (json, extra = {}) => ({
    status: extra.status || "ready",
    generation: ++generation,
    json,
    error: extra.error,
    text: undefined,
    items: undefined,
  })
  const server = {
    Resource(path) {
      calls.push(path)
      if (path.startsWith("/api/project")) return resource(projects)
      if (path.startsWith("/api/session/active")) return resource(active)
      if (path.startsWith("/api/session")) {
        const url = new URL(path, "http://local")
        if (url.searchParams.get("parentID") === "null") return resource({ data: rootSessions, cursor: {} })
        if (url.searchParams.get("parentID") === "s1") return resource({ data: [childSession], cursor: {} })
        return resource({ data: allSessions, cursor: {} })
      }
      if (path.startsWith("/api/model")) return resource(models)
      if (path.startsWith("/api/mcp")) {
        if (options.mcpLoading) return resource(undefined, { status: "loading" })
        if (options.mcpError) return resource(undefined, { error: "HTTP 500" })
        return resource(mcp)
      }
      if (path.startsWith("/api/config")) return resource(options.emptyConfig ? [] : config)
      return resource({})
    },
    async RequestAsync(method, path) {
      if (options.requestError) throw new Error("network down")
      const url = new URL(path, "http://local")
      if (url.pathname.endsWith("/message")) {
        const type = url.searchParams.get("type")
        if (url.searchParams.get("cursor")) return { ok: true, status: 200, json: { data: [], cursor: {} }, text: "" }
        const data = type === "assistant" ? rawAssistant : type === "user" ? rawUsers : []
        return { ok: true, status: 200, json: { data, cursor: {} }, text: "" }
      }
      if (url.pathname === "/api/session" && url.searchParams.get("parentID") === "s1") {
        return { ok: true, status: 200, json: { data: [childSession], cursor: {} }, text: "" }
      }
      return { ok: true, status: 200, json: { data: rootSessions, cursor: {} }, text: "" }
    },
  }
  const env = {
    changed: {
      Version: () => version,
      Fire: () => {
        version++
      },
    },
    Sessions: {
      Routed: () => ({ id: "s1", directory: "D:/x" }),
      Get: (id) =>
        id === "s1"
          ? {
              id: "s1",
              title: "Test session",
              directory: "D:/x",
              projectId: "p1",
              updated: 15200,
              created: 1000,
              providerId: "p1",
              modelId: "m1",
              usage: { input: 10, output: 20, reasoning: 0, cacheRead: 30, cacheWrite: 0 },
            }
          : null,
    },
    Server: server,
    Toast: { Show: (toast) => toasts.push(toast) },
    Popover: { Toggle: (spec) => popoverCalls.push(spec) },
    System: { UtcOffset: () => options.utcOffsetSeconds ?? 8 * 3600 },
    searchEditor: { Text: () => "", Version: () => 0 },
    state: createDashboardState(),
  }
  return { env, calls, popoverCalls, toasts }
}

function makeView() {
  const memo = new Map()
  return {
    Memo(key, version, build) {
      const hit = memo.get(key)
      if (hit && hit.version === version) return hit.node
      const node = build()
      memo.set(key, { version, node })
      return node
    },
    Handler(fn) {
      return fn
    },
  }
}

function walk(node, visit) {
  if (node == null) return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit)
    return
  }
  if (typeof node !== "object") return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

function findAll(tree, predicate) {
  const found = []
  walk(tree, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

function byKey(tree, key) {
  const found = findAll(tree, (node) => node.props?.key === key)
  assert.equal(found.length, 1, `expected one node with key ${key}, found ${found.length}`)
  return found[0]
}

function allText(tree) {
  return findAll(tree, (node) => typeof node.props?.text === "string")
    .map((node) => node.props.text)
    .join("\n")
}

function hasText(tree, text) {
  return allText(tree).includes(text)
}

const baseProps = { sessionId: "s1", directory: "D:/x", width: 520, height: 900, placement: "side", active: true }

async function mount(options = {}) {
  const holder = makeEnv(options)
  const view = makeView()
  const render = (props = baseProps) => renderDashboard(holder.env, view, props)
  let tree = render()
  await flush()
  tree = render()
  return { ...holder, view, render, get tree() { return tree }, set tree(next) { tree = next } }
}

test("renderDashboard shows compact cards, four charts, and live session data", async () => {
  const app = await mount()
  const tree = app.tree
  assert.equal(tree.kind, "col")
  assert.equal(byKey(tree, "ud-root").kind, "col")

  // 2.6.7 REST shapes: project list is an array, session list is wrapped in { data }.
  assert.ok(hasText(tree, "Test session"))
  assert.ok(hasText(tree, "Project X"))
  assert.ok(hasText(tree, "会话 · 2"))

  // 6 summary cards in a 3-column grid at panel width.
  const cards = findAll(
    tree,
    (node) => node.kind === "col" && node.props.pad === 6 && node.props.radius === 7 && node.props.fill === "surface-1",
  )
  assert.equal(cards.length, 6)
  const grid = findAll(tree, (node) => node.kind === "box" && node.props.cols != null)
  assert.equal(grid.length, 1)
  assert.equal(grid[0].props.cols, 3)
  for (const label of ["总 Tokens", "缓存命中率", "成本", "生成速率", "TTFT P95", "思考速率"]) {
    assert.ok(hasText(tree, label), `missing card ${label}`)
  }

  // Narrow panels fall back to two card columns.
  app.tree = app.render({ ...baseProps, width: 320 })
  const narrowGrid = findAll(app.tree, (node) => node.kind === "box" && node.props.cols != null)
  assert.equal(narrowGrid[0].props.cols, 2)

  // Timeline loaded asynchronously from /message and built four turns / five steps.
  assert.equal(app.env.state.rawBySession.get("s1").assistant.length, 5)
  const text = allText(app.tree)
  assert.ok(text.includes("4 轮"))
  assert.ok(text.includes("5 步"))

  const chartKeys = findAll(app.tree, (node) => node.kind === "chart").map((node) => node.props.key)
  assert.deepEqual(chartKeys, ["ud-speed-chart", "ud-latency-chart", "ud-hit-chart", "ud-token-chart"])
  const checkboxes = findAll(app.tree, (node) => node.kind === "checkbox").map((node) => node.props.key)
  assert.deepEqual(checkboxes, ["ud-chart-speed", "ud-chart-latency", "ud-chart-hit", "ud-chart-token"])

  const speed = byKey(app.tree, "ud-speed-chart")
  assert.deepEqual(speed.props.series.map((s) => s.name), ["本轮生成速率 tok/s", "思考速率 tok/s"])
  assert.equal(speed.props.labels.length, 4)
  assert.equal(speed.props.height, 112)
  const latency = byKey(app.tree, "ud-latency-chart")
  assert.deepEqual(latency.props.series.map((s) => s.name), ["TTFT 秒"])
  const hit = byKey(app.tree, "ud-hit-chart")
  assert.deepEqual(hit.props.series.map((s) => s.name), ["缓存命中率 %"])
  assert.deepEqual(hit.props.range, [0, 100])
  const token = byKey(app.tree, "ud-token-chart")
  assert.deepEqual(token.props.series.map((s) => s.name), ["输出", "思考", "输入", "命中读取"])
  assert.equal(token.props.height, 120)
})

test("hover readouts are shared across trend charts and independent for tokens", async () => {
  const app = await mount()
  let tree = app.tree
  assert.equal(hasText(tree, "悬停任一趋势图查看该点实际数值"), true)

  const speed = byKey(tree, "ud-speed-chart")
  speed.props.onHover({ index: 0 })
  tree = app.render()
  assert.equal(app.env.state.trendHover, 0)
  assert.ok(byKey(tree, "ud-trend-readout"))
  assert.equal(byKey(tree, "ud-latency-chart").props.hoveredIndex, 0)
  assert.equal(byKey(tree, "ud-hit-chart").props.hoveredIndex, 0)
  const readout = allText(byKey(tree, "ud-trend-readout"))
  assert.ok(readout.includes("第1轮"))
  assert.ok(readout.includes("时间"))
  assert.ok(readout.includes("生成速率"))
  assert.ok(readout.includes("低命中"))
  assert.ok(readout.includes("第2步"))

  byKey(tree, "ud-latency-chart").props.onHover({ index: 2 })
  tree = app.render()
  assert.equal(app.env.state.trendHover, 2)
  assert.ok(allText(byKey(tree, "ud-trend-readout")).includes("第3轮"))

  byKey(tree, "ud-speed-chart").props.onHover({ index: null })
  tree = app.render()
  assert.equal(app.env.state.trendHover, null)

  byKey(tree, "ud-token-chart").props.onHover({ index: 1 })
  tree = app.render()
  assert.equal(app.env.state.tokenHover, 1)
  assert.equal(byKey(tree, "ud-token-chart").props.hoveredIndex, 1)
  const tokenReadout = allText(byKey(tree, "ud-token-readout"))
  assert.ok(tokenReadout.includes("#2"))
  assert.ok(tokenReadout.includes("输出"))
  assert.ok(tokenReadout.includes("p1/m1 high"))
})

test("chart visibility checkboxes hide and restore individual charts", async () => {
  const app = await mount()
  let tree = app.tree
  byKey(tree, "ud-chart-speed").props.onChange({ checked: false })
  tree = app.render()
  assert.equal(app.env.state.showSpeedChart, false)
  assert.equal(findAll(tree, (node) => node.kind === "chart" && node.props.key === "ud-speed-chart").length, 0)
  assert.equal(findAll(tree, (node) => node.kind === "chart").length, 3)
  assert.equal(byKey(tree, "ud-chart-token").props.checked, true)

  byKey(tree, "ud-chart-speed").props.onChange({ checked: true })
  byKey(tree, "ud-chart-token").props.onChange({ checked: false })
  tree = app.render()
  assert.equal(app.env.state.showTokenChart, false)
  assert.equal(findAll(tree, (node) => node.kind === "chart").length, 3)
  assert.equal(findAll(tree, (node) => node.props?.key === "ud-token-chart").length, 0)
  assert.ok(hasText(tree, "Token 构成"))
  assert.equal(byKey(tree, "ud-chart-token").kind, "checkbox")
})

test("trend zoom/pan controls update the shared window and view tabs reset it", async () => {
  const app = await mount()
  let tree = app.tree

  assert.equal(byKey(tree, "ud-trend-zoom-out").props.disabled, true)
  assert.equal(byKey(tree, "ud-trend-pan-left").props.disabled, true)
  assert.equal(byKey(tree, "ud-trend-pan-right").props.disabled, true)

  byKey(tree, "ud-trend-zoom-in").props.onPress()
  tree = app.render()
  assert.equal(app.env.state.trendZoom, 2)
  assert.equal(app.env.state.trendStart, 1)
  assert.deepEqual(byKey(tree, "ud-speed-chart").props.labels, ["第2轮", "第3轮"])
  assert.equal(byKey(tree, "ud-latency-chart").props.labels.length, 2)
  assert.equal(byKey(tree, "ud-trend-zoom-out").props.disabled, false)
  assert.equal(byKey(tree, "ud-trend-pan-left").props.disabled, false)
  assert.equal(byKey(tree, "ud-trend-pan-right").props.disabled, false)

  byKey(tree, "ud-trend-pan-right").props.onPress()
  tree = app.render()
  assert.equal(app.env.state.trendStart, 2)
  assert.deepEqual(byKey(tree, "ud-token-chart").props.labels.length, 5)

  byKey(tree, "ud-trend-pan-left").props.onPress()
  tree = app.render()
  assert.equal(app.env.state.trendStart, 1)

  // The token chart keeps its own zoom window.
  byKey(tree, "ud-token-zoom-in").props.onPress()
  tree = app.render()
  assert.equal(app.env.state.tokenZoom, 2)
  assert.equal(app.env.state.tokenStart, 1)
  assert.equal(byKey(tree, "ud-token-chart").props.labels.length, 3)
  assert.deepEqual(byKey(tree, "ud-token-chart").props.labels, ["#2", "#3", "#4"])
  assert.deepEqual(byKey(tree, "ud-speed-chart").props.labels, ["第2轮", "第3轮"])

  byKey(tree, "ud-trend-zoom-reset").props.onPress()
  tree = app.render()
  assert.equal(app.env.state.trendZoom, 1)
  assert.equal(app.env.state.trendStart, 0)
  assert.equal(byKey(tree, "ud-token-chart").props.labels.length, 3)

  // Switching to per-message view resets the trend window.
  byKey(tree, "ud-view-tabs").props.onChange({ value: "messages" })
  tree = app.render()
  assert.equal(app.env.state.view, "messages")
  assert.equal(app.env.state.trendZoom, 1)
  assert.equal(byKey(tree, "ud-speed-chart").props.labels.length, 5)
  assert.deepEqual(byKey(tree, "ud-speed-chart").props.labels, ["#1", "#2", "#3", "#4", "#5"])
  assert.equal(byKey(tree, "ud-token-chart").props.labels.length, 3)

  // Per-message view hides the turn-duration toggle.
  assert.equal(findAll(tree, (node) => node.props?.key === "ud-tg-ms").length, 0)
  assert.equal(byKey(tree, "ud-speed-chart").props.series[0].name, "生成速率 tok/s")
})

test("trend range segmented control switches between recent 100 rows and all rows and resets the trend window", async () => {
  const app = await mount()
  let tree = app.tree
  assert.equal(app.env.state.trendRange, "recent")
  const rangeControl = byKey(tree, "ud-trend-range")
  assert.deepEqual(rangeControl.props.items.map((item) => item.label), ["最近100条", "全部"])
  assert.equal(rangeControl.props.value, "recent")

  byKey(tree, "ud-trend-zoom-in").props.onPress()
  byKey(tree, "ud-speed-chart").props.onHover({ index: 1 })
  tree = app.render()
  assert.equal(app.env.state.trendZoom, 2)
  assert.equal(app.env.state.trendHover, 1)

  byKey(tree, "ud-trend-range").props.onChange({ value: "all" })
  tree = app.render()
  assert.equal(app.env.state.trendRange, "all")
  assert.equal(app.env.state.trendZoom, 1)
  assert.equal(app.env.state.trendStart, 0)
  assert.equal(app.env.state.trendHover, null)
  assert.equal(byKey(tree, "ud-trend-range").props.value, "all")

  byKey(tree, "ud-trend-zoom-in").props.onPress()
  tree = app.render()
  byKey(tree, "ud-trend-range").props.onChange({ value: "recent" })
  tree = app.render()
  assert.equal(app.env.state.trendRange, "recent")
  assert.equal(app.env.state.trendZoom, 1)
  assert.equal(byKey(tree, "ud-trend-range").props.value, "recent")
})

test("dashboard buttons and switches use one host control size and reasoning zeros are interpolated", async () => {
  const app = await mount()
  const tree = app.tree
  const buttons = findAll(tree, (node) => node.kind === "button" || node.kind === "iconButton")
  assert.ok(buttons.length > 0)
  for (const button of buttons) assert.ok(button.props.size == null || button.props.size === "normal")
  const segmented = findAll(tree, (node) => node.kind === "segmented").map((node) => node.props.key)
  assert.deepEqual(segmented, ["ud-view-tabs", "ud-trend-range", "ud-token-range"])
  assert.equal(byKey(tree, "ud-tg-time").kind, "button")
  assert.equal(byKey(tree, "ud-tg-time").props.variant, "ghost")
  assert.equal(byKey(tree, "ud-tg-reason").props.variant, "neutral")
  assert.equal(byKey(tree, "ud-tg-reason").props.pressed, true)
  assert.equal(byKey(tree, "mcp-btn").props.h, 28)
  assert.equal(byKey(tree, "mcp-btn").props.radius, 6)

  const speed = byKey(tree, "ud-speed-chart")
  const reasonValues = speed.props.series.find((s) => s.name === "思考速率 tok/s").values
  assert.equal(reasonValues.length, 4)
  assert.ok(reasonValues.every((v) => v > 0))
  assert.ok(Math.abs(reasonValues[1] - (reasonValues[0] + reasonValues[2]) / 2) < 0.02)
})

test("times use the host System.UtcOffset instead of the plugin runtime timezone", async () => {
  const app = await mount({ utcOffsetSeconds: 8 * 3600 })
  let tree = app.tree
  byKey(tree, "ud-speed-chart").props.onHover({ index: 0 })
  tree = app.render()
  // First turn starts at the user boundary timestamp 1000 ms (1970-01-01 00:00:01 UTC).
  assert.ok(allText(byKey(tree, "ud-trend-readout")).includes("1970-01-01 08:00"))

  byKey(tree, "ud-tg-time").props.onPress()
  tree = app.render()
  assert.deepEqual(byKey(tree, "ud-speed-chart").props.labels, [
    "01-01 08:00:01",
    "01-01 08:00:05",
    "01-01 08:00:09",
    "01-01 08:00:12",
  ])

  const shifted = await mount({ utcOffsetSeconds: -5 * 3600 })
  let shiftedTree = shifted.tree
  byKey(shiftedTree, "ud-speed-chart").props.onHover({ index: 0 })
  shiftedTree = shifted.render()
  assert.ok(allText(byKey(shiftedTree, "ud-trend-readout")).includes("1969-12-31 19:00"))
})

test("session list expands children, toolbar refreshes, and MCP button opens the popover", async () => {
  const app = await mount()
  let tree = app.tree

  // Expand the sessions section.
  byKey(tree, "ud-sessions-head").props.onPress()
  tree = app.render()
  assert.equal(app.env.state.showSessions, true)
  const list = byKey(tree, "ud-session-list")
  assert.equal(list.kind, "virtualList")
  assert.equal(list.props.count, 2)

  // Expand the first root's child session (the child count comes from the full list).
  const firstRow = list.props.renderRow(0)
  byKey(firstRow, "s-s1-expand").props.onPress()
  await flush()
  tree = app.render()
  assert.deepEqual(app.env.state.childrenMap.get("s1").map((s) => s.id), ["s1c"])
  assert.equal(byKey(tree, "ud-session-list").props.count, 3)
  const childRow = byKey(tree, "ud-session-list").props.renderRow(1)
  assert.ok(allText(childRow).includes("Child session"))

  // Manual refresh bumps both ticks and settles back to idle.
  byKey(tree, "ud-refresh").props.onPress()
  assert.equal(app.env.state.refreshSeq, 1)
  assert.equal(app.env.state.tick, 1)
  tree = app.render() // the re-render starts the refreshed timeline load
  await flush()
  await flush()
  tree = app.render()
  assert.equal(app.env.state.refreshState, "idle")
  assert.equal(byKey(tree, "ud-refresh").props.text, "刷新")

  // MCP toolbar pill toggles the popover anchored to itself.
  byKey(tree, "mcp-btn").props.onPress()
  assert.deepEqual(app.popoverCalls, [
    { id: "mcp", anchorKey: "mcp-btn", triggerKey: "mcp-btn", side: "bottom", align: "end" },
  ])
  assert.ok(hasText(tree, "MCP 1/4"))
})

test("MCP popover renders its own card surface, status rows, errors, and loading state", async () => {
  const app = await mount()
  const pop = renderMcpPopover(app.env, app.view)
  const card = byKey(pop, "mcp-popover-card")
  assert.equal(card.kind, "col")
  assert.equal(card.props.w, 300)
  assert.equal(card.props.pad, 12)
  assert.equal(card.props.radius, 10)
  assert.equal(card.props.fill, "surface-1")
  assert.equal(card.props.border, "border-weak")
  assert.equal(card.props.shadow, "floating")

  const text = allText(pop)
  assert.ok(text.includes("MCP 服务器"))
  assert.ok(text.includes("已连接 1/4"))
  assert.ok(text.includes("D:/x"))
  assert.ok(text.includes("browse"))
  assert.ok(text.includes("已连接"))
  assert.ok(text.includes("broken"))
  assert.ok(text.includes("连接失败"))
  assert.ok(text.includes("spawn ENOENT"))
  assert.ok(text.includes("auth"))
  assert.ok(text.includes("需要授权"))
  assert.ok(text.includes("disabledOne"))
  assert.ok(text.includes("已禁用"))
  assert.ok(text.includes("local · browse mcp"))
  assert.ok(text.includes("https://disabled.example/mcp"))

  const list = byKey(pop, "mcp-popover-list")
  assert.equal(list.props.scrollY, true)
  assert.equal(list.props.maxH, 360)

  byKey(pop, "mcp-pop-refresh").props.onPress()
  assert.equal(app.env.state.refreshState, "busy")
  // The open panel re-renders from the refresh signal and reloads the selected timeline.
  app.tree = app.render()
  await flush()
  app.tree = app.render()
  await flush()
  assert.equal(app.env.state.refreshState, "idle")

  const errored = await mount({ mcpError: true })
  const errorPop = renderMcpPopover(errored.env, errored.view)
  assert.ok(allText(errorPop).includes("获取失败：HTTP 500"))
  assert.equal(byKey(errorPop, "mcp-popover-card").props.w, 300)

  const loading = await mount({ mcpLoading: true })
  const loadingPop = renderMcpPopover(loading.env, loading.view)
  assert.ok(allText(loadingPop).includes("正在读取 MCP 状态…"))
  assert.equal(byKey(loadingPop, "mcp-popover-card").props.w, 300)
})

test("dashboard displays request errors and can retry", async () => {
  const app = await mount({ requestError: true })
  assert.ok(hasText(app.tree, "加载会话指标失败"))
  assert.ok(hasText(app.tree, "network down"))
  const retry = byKey(app.tree, "ud-retry")
  retry.props.onPress()
  app.tree = app.render() // schedules the retried timeline load
  await flush()
  app.tree = app.render()
  assert.ok(hasText(app.tree, "加载会话指标失败"))
  assert.equal(app.env.state.timelineRequested.get("s1"), app.env.state.timelineTick)
})
