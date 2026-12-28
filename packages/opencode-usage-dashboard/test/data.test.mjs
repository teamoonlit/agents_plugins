import assert from "node:assert/strict"
import test from "node:test"
import {
  buildTimeline,
  parseActive,
  parseMcp,
  parseProjects,
  parseSessions,
  projectName,
  query,
  refreshRaw,
  sessionsPath,
  withLocation,
} from "../gui/data.ts"

const ok = (json) => ({ ok: true, status: 200, json, text: JSON.stringify(json) })

function pageOf(url) {
  return {
    type: url.searchParams.get("type"),
    cursor: url.searchParams.get("cursor"),
    order: url.searchParams.get("order"),
    limit: url.searchParams.get("limit"),
  }
}

function assistant(id, created, extra = {}) {
  return {
    id,
    type: "assistant",
    time: { created, firstToken: created + 100, streamed: created + 1100, completed: created + 1200 },
    tokens: { input: 100, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    content: [{ type: "text" }],
    cost: 0.01,
    ...extra,
  }
}

test("URL helpers encode values and preserve existing query strings", () => {
  assert.equal(query({}), "")
  assert.equal(query({ a: 1, b: undefined, c: "", d: null, e: "x y" }), "?a=1&e=x%20y")
  assert.equal(withLocation("/api/mcp", undefined), "/api/mcp")
  assert.equal(withLocation("/api/mcp", "D:\\work space"), "/api/mcp?location[directory]=D%3A%5Cwork%20space")
  assert.equal(
    withLocation("/api/session?limit=5", "D:/x"),
    "/api/session?limit=5&location[directory]=D%3A%2Fx",
  )
  assert.equal(sessionsPath({ limit: 50, order: "desc", parentID: "null" }), "/api/session?limit=50&order=desc&parentID=null")
})

test("project and session parsers tolerate both list wrappers", () => {
  assert.equal(projectName(null), "global")
  assert.equal(projectName({ name: "Named" }), "Named")
  assert.equal(projectName({ canonical: "D:\\work\\project\\" }), "project")
  assert.equal(projectName({ canonical: "/" }), "global")
  assert.deepEqual(parseProjects({ data: [{ id: "p1", canonical: "/a/b" }] }), [
    { id: "p1", name: "b", canonical: "/a/b" },
  ])
  assert.deepEqual(parseProjects([{ id: "p2", name: "Two", canonical: "/two" }]), [
    { id: "p2", name: "Two", canonical: "/two" },
  ])
  assert.deepEqual(parseSessions({ data: [{ id: "s1" }] }), [{ id: "s1" }])
  assert.deepEqual(parseSessions([{ id: "s2" }]), [{ id: "s2" }])
  assert.deepEqual(parseSessions(null), [])
})

test("parseActive accepts the REST wrapper and a direct map", () => {
  assert.deepEqual([...parseActive({ data: { s1: { type: "running" }, s2: {} } })], ["s1", "s2"])
  assert.deepEqual([...parseActive({ s3: {} })], ["s3"])
  assert.deepEqual([...parseActive(null)], [])
})

test("parseMcp merges live status, config metadata, and config-only servers", () => {
  const mcpJson = {
    location: { directory: "D:/x" },
    data: [
      { name: "browse", status: { status: "connected" } },
      { name: "broken", status: { status: "failed", error: "spawn ENOENT" } },
      { name: "auth", status: "needs_auth" },
    ],
  }
  const configJson = [
    {
      type: "document",
      info: {
        mcp: {
          servers: {
            browse: { type: "local", command: ["browse", "mcp"] },
            disabledOne: { type: "remote", url: "https://disabled.example", enabled: false },
            enabledOne: { type: "remote", url: "https://enabled.example", disabled: false },
          },
        },
      },
    },
    {
      type: "document",
      info: { mcp: { projectServer: { type: "local", command: ["node", "server.js"] } } },
    },
  ]
  const parsed = parseMcp(mcpJson, configJson)
  assert.equal(parsed.error, null)
  assert.deepEqual(parsed.servers, [
    {
      name: "browse",
      status: "connected",
      error: null,
      type: "local",
      command: ["browse", "mcp"],
      url: null,
      enabled: null,
    },
    {
      name: "broken",
      status: "failed",
      error: "spawn ENOENT",
      type: null,
      command: null,
      url: null,
      enabled: null,
    },
    {
      name: "auth",
      status: "needs_auth",
      error: null,
      type: null,
      command: null,
      url: null,
      enabled: null,
    },
    {
      name: "disabledOne",
      status: "disabled",
      error: null,
      type: "remote",
      command: null,
      url: "https://disabled.example",
      enabled: false,
    },
    {
      name: "enabledOne",
      status: "unknown",
      error: null,
      type: "remote",
      command: null,
      url: "https://enabled.example",
      enabled: true,
    },
    {
      name: "projectServer",
      status: "unknown",
      error: null,
      type: "local",
      command: ["node", "server.js"],
      url: null,
      enabled: null,
    },
  ])
})

test("parseMcp surfaces request errors and accepts empty or legacy shapes", () => {
  const errored = parseMcp({ error: "HTTP 500" }, null)
  assert.equal(errored.error, "HTTP 500")
  assert.deepEqual(errored.servers, [])
  assert.equal(parseMcp(null, null).servers.length, 0)

  const legacy = parseMcp({ data: { name: "x", status: "connected" } }, null)
  assert.equal(legacy.servers.length, 0)

  const singleConfig = { info: { mcp: { servers: { one: { type: "local", command: ["one"], enabled: true } } } } }
  assert.equal(parseMcp({ data: [] }, singleConfig).servers[0].status, "unknown")
})

test("refreshRaw paginates all three message types on first load", async () => {
  const requests = []
  const server = {
    async RequestAsync(method, path) {
      requests.push({ method, path })
      const url = new URL(path, "http://local")
      const p = pageOf(url)
      assert.equal(url.searchParams.get("limit"), "200")
      if (p.type === "assistant") {
        if (!p.cursor) {
          assert.equal(p.order, "asc")
          return ok({ data: [{ id: "a1" }], cursor: { next: "next-a" } })
        }
        assert.equal(p.cursor, "next-a")
        assert.equal(p.order, null)
        return ok({ data: [{ id: "a2" }], cursor: {} })
      }
      if (p.type === "user") return ok({ data: [{ id: "u1" }], cursor: {} })
      return ok({ data: [], cursor: {} })
    },
  }
  const result = await refreshRaw(server, "ses/1", undefined)
  assert.equal(result.changed, true)
  assert.equal(result.raw.rev, 1)
  assert.deepEqual(result.raw.assistant.map((m) => m.id), ["a1", "a2"])
  assert.deepEqual(result.raw.users.map((m) => m.id), ["u1"])
  assert.deepEqual(result.raw.synthetics, [])
  assert.equal(requests.length, 4)
  assert.ok(requests.every((r) => r.method === "GET" && r.path.startsWith("/api/session/ses%2F1/message?")))
})

test("refreshRaw incrementally fetches new pages, sorts by created time, and detects no-op refreshes", async () => {
  const synthetic = { id: "sy1", time: { created: 10 } }
  const existing = {
    assistant: [assistant("a1", 100), assistant("a2", 200)],
    users: [{ id: "u1", time: { created: 50 } }],
    synthetics: [synthetic],
    rev: 3,
  }
  let calls = 0
  let changedA2 = false
  const server = {
    async RequestAsync(method, path) {
      calls++
      const url = new URL(path, "http://local")
      const p = pageOf(url)
      assert.equal(p.order, "desc")
      if (p.type === "assistant") {
        return ok({
          data: [assistant("a3", 300), changedA2 ? assistant("a2", 200, { finish: "length" }) : assistant("a2", 200)],
          cursor: {},
        })
      }
      if (p.type === "user") return ok({ data: [{ id: "u1", time: { created: 50 } }], cursor: {} })
      return ok({ data: [synthetic], cursor: {} })
    },
  }

  const first = await refreshRaw(server, "s1", existing)
  assert.equal(first.changed, true)
  assert.equal(first.raw.rev, 4)
  assert.deepEqual(first.raw.assistant.map((m) => m.id), ["a1", "a2", "a3"])
  assert.equal(calls, 3)

  calls = 0
  const unchanged = await refreshRaw(server, "s1", first.raw)
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.raw, first.raw)
  assert.equal(calls, 3)

  calls = 0
  changedA2 = true
  const updated = await refreshRaw(server, "s1", first.raw)
  assert.equal(updated.changed, true)
  assert.equal(updated.raw.rev, 5)
  assert.equal(updated.raw.assistant.find((m) => m.id === "a2").finish, "length")
  assert.deepEqual(updated.raw.assistant.map((m) => m.id), ["a1", "a2", "a3"])
})

test("refreshRaw propagates failed message requests", async () => {
  const server = {
    async RequestAsync() {
      return { ok: false, status: 503, error: "unavailable" }
    },
  }
  await assert.rejects(() => refreshRaw(server, "s1", undefined), /unavailable/)
  await assert.rejects(
    () => refreshRaw(server, "s1", { assistant: [], users: [], synthetics: [], rev: 1 }),
    /unavailable/,
  )
})

test("buildTimeline skips zero-token steps and maps turns, steps, and summaries", () => {
  const raw = {
    assistant: [
      assistant("a1", 1100, { cost: 0.1 }),
      assistant("zero", 1200, { tokens: {} }),
      assistant("a2", 1600, { cost: 0.2 }),
      assistant("a3", 9100, { cost: 0.3 }),
    ],
    users: [
      { id: "u1", time: { created: 1000 }, text: "first question" },
      { id: "u2", time: { created: 9000 }, text: "second question" },
    ],
    synthetics: [{ id: "sy1", time: { created: 5000 }, text: "system reminder" }],
  }
  const timeline = buildTimeline("s1", raw, new Map())
  assert.equal(timeline.sessionID, "s1")
  assert.deepEqual(timeline.items.map((m) => m.id), ["a1", "a2", "a3"])
  assert.deepEqual(timeline.items.map((m) => m.seq), [1, 2, 3])
  assert.equal(timeline.turns.length, 2)
  assert.deepEqual(timeline.turns.map((t) => t.question), ["first question", "second question"])
  assert.deepEqual(timeline.turns.map((t) => t.steps), [2, 1])
  assert.deepEqual(timeline.items.map((m) => m.turnIndex), [1, 1, 2])
  assert.deepEqual(timeline.turnSteps.get(1).map((m) => m.id), ["a1", "a2"])
  assert.deepEqual(timeline.turnSteps.get(2).map((m) => m.id), ["a3"])
  assert.equal(timeline.users.length, 2)
  assert.equal(timeline.users[0].text, "first question")
  assert.equal(timeline.summary.steps, 3)
  assert.equal(timeline.turnSummary.turns, 2)
})

test("buildTimeline handles an empty session", () => {
  const timeline = buildTimeline("empty", { assistant: [], users: [], synthetics: [] }, new Map())
  assert.equal(timeline.items.length, 0)
  assert.equal(timeline.turns.length, 0)
  assert.equal(timeline.summary.tps, null)
  assert.equal(timeline.turnSummary.turns, 0)
})
