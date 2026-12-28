import assert from "node:assert/strict"
import test from "node:test"
import {
  createDashboardState,
  ensureTimeline,
  refreshNow,
  resetChartView,
  sessionCacheRate,
  sessionFromHost,
  timelineFor,
} from "../gui/state.ts"

globalThis.task = {
  spawn(fn) {
    Promise.resolve().then(fn).catch(() => {})
  },
  wait(seconds) {
    return new Promise((resolve) => setTimeout(resolve, seconds * 10))
  },
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 25))

function makeEnv(server) {
  const state = createDashboardState()
  let version = 0
  return {
    state,
    changed: {
      Version: () => version,
      Fire: () => {
        version++
      },
    },
    Sessions: { Routed: () => null, Get: () => null },
    Server: server,
    Toast: { Show: () => {} },
    Popover: { Toggle: () => {} },
    searchEditor: { Text: () => "", Version: () => 0 },
  }
}

test("createDashboardState has defaults and resetChartView clears hover and zoom", () => {
  const state = createDashboardState()
  assert.equal(state.project, "__all__")
  assert.equal(state.view, "turns")
  assert.equal(state.refreshMs, 0)
  assert.equal(state.showSpeedChart, true)
  assert.equal(state.showLatencyChart, true)
  assert.equal(state.showHitChart, true)
  assert.equal(state.showTokenChart, true)
  assert.equal(state.byTime, false)
  assert.equal(state.showReason, true)
  assert.equal(state.mcpDirectory, undefined)

  state.trendHover = 3
  state.tokenHover = 4
  state.trendZoom = 4
  state.trendStart = 2
  state.tokenZoom = 2
  state.tokenStart = 1
  resetChartView(state)
  assert.deepEqual(
    [state.trendHover, state.tokenHover, state.trendZoom, state.trendStart, state.tokenZoom, state.tokenStart],
    [null, null, 1, 0, 1, 0],
  )
})

test("sessionFromHost maps host Session fields and prefers the usage model", () => {
  const mapped = sessionFromHost({
    id: "s1",
    title: "Hello",
    projectId: "p1",
    directory: "D:/x",
    busy: false,
    cost: 1.25,
    created: 100,
    updated: 200,
    providerId: "cur-provider",
    modelId: "cur-model",
    usageProviderId: "usage-provider",
    usageModelId: "usage-model",
    usage: { input: 10, output: 20, reasoning: 30, cacheRead: 40, cacheWrite: 50 },
  })
  assert.deepEqual(mapped, {
    id: "s1",
    title: "Hello",
    projectID: "p1",
    cost: 1.25,
    tokens: { input: 10, output: 20, reasoning: 30, cache: { read: 40, write: 50 } },
    model: { providerID: "usage-provider", id: "usage-model", variant: undefined },
    outcome: "succeeded",
    time: { created: 100, updated: 200 },
    location: { directory: "D:/x" },
  })

  const running = sessionFromHost({ id: "s2", busy: true, providerId: "p", modelId: "m" })
  assert.equal(running.outcome, undefined)
  assert.equal(running.title, "(无标题)")
  assert.deepEqual(running.model, { providerID: "p", id: "m", variant: undefined })
  assert.deepEqual(running.tokens, { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } })
})

test("sessionCacheRate computes hit rate from session token totals", () => {
  assert.equal(sessionCacheRate({ tokens: { input: 100, cache: { read: 300 } } }), 75)
  assert.equal(sessionCacheRate({ tokens: { input: 0, cache: { read: 0 } } }), null)
  assert.equal(sessionCacheRate(null), null)
})

test("refreshNow drives timeline loading and returns refreshState to idle", async () => {
  let calls = 0
  const server = {
    async RequestAsync(method, path) {
      calls++
      const type = new URL(path, "http://local").searchParams.get("type")
      const data =
        type === "assistant"
          ? [
              {
                id: "a1",
                time: { created: 1000, firstToken: 1100, streamed: 2000, completed: 2100 },
                tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [],
              },
            ]
          : type === "user"
            ? [{ id: "u1", time: { created: 900 }, text: "hi" }]
            : []
      return { ok: true, status: 200, json: { data, cursor: {} }, text: "" }
    },
  }
  const env = makeEnv(server)
  env.state.selectedID = "s1"

  refreshNow(env)
  assert.equal(env.state.refreshSeq, 1)
  assert.equal(env.state.refreshState, "busy")
  assert.equal(env.state.tick, 1)
  assert.equal(env.state.timelineTick, 1)
  assert.equal(env.changed.Version(), 1)

  // A second refresh while busy is ignored.
  refreshNow(env)
  assert.equal(env.state.refreshSeq, 1)

  ensureTimeline(env, "s1", env.state.timelineTick)
  await flush()
  assert.equal(env.state.rawBySession.get("s1").assistant.length, 1)
  assert.equal(env.state.timelineLoading.size, 0)
  assert.equal(env.state.timelineError.size, 0)
  assert.equal(env.state.refreshState, "idle")

  // Same tick is a no-op, so the cached raw bundle is reused without new requests.
  const before = calls
  ensureTimeline(env, "s1", env.state.timelineTick)
  await flush()
  assert.equal(calls, before)
})

test("ensureTimeline records errors and clears loading state", async () => {
  const server = {
    async RequestAsync() {
      return { ok: false, status: 500, error: "boom" }
    },
  }
  const env = makeEnv(server)
  env.state.selectedID = "s1"
  refreshNow(env)
  ensureTimeline(env, "s1", env.state.timelineTick)
  await flush()
  assert.equal(env.state.timelineError.get("s1"), "boom")
  assert.equal(env.state.timelineLoading.has("s1"), false)
  assert.equal(env.state.refreshState, "idle")
})

test("refreshNow without a selected session completes immediately", async () => {
  const env = makeEnv({ RequestAsync: async () => ({ ok: true, status: 200, json: {} }) })
  refreshNow(env)
  assert.equal(env.state.refreshState, "done")
  await flush()
  assert.equal(env.state.refreshState, "idle")
})

test("timelineFor caches by raw revision and price generation", () => {
  const env = makeEnv({ RequestAsync: async () => ({ ok: true, status: 200, json: {} }) })
  const raw = {
    assistant: [
      {
        id: "a1",
        time: { created: 1000, firstToken: 1100, streamed: 2000, completed: 2100 },
        tokens: { input: 10, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        content: [],
        model: { providerID: "p", id: "m" },
      },
    ],
    users: [],
    synthetics: [],
    rev: 1,
  }
  const first = timelineFor(env, "s1", raw, 10, new Map())
  const second = timelineFor(env, "s1", raw, 10, new Map())
  assert.equal(second, first)
  assert.equal(env.state.timelineCache.size, 1)
  const repriced = timelineFor(env, "s1", raw, 11, new Map())
  assert.notEqual(repriced, first)
})
