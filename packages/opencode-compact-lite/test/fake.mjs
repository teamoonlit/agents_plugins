/**
 * Minimal in-memory OpenCode plugin context for testing the server part.
 */

export function assistantUsage(tokens, { text = "ok", providerID = "p", modelID = "m" } = {}) {
  return {
    id: `msg_${Math.random().toString(36).slice(2, 10)}`,
    type: "assistant",
    agent: "build",
    model: { providerID, id: modelID },
    content: [{ type: "text", text }],
    tokens: {
      input: tokens,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    time: { created: Date.now() },
  }
}

export function makeSession(id, overrides = {}) {
  const now = Date.now()
  return {
    id,
    projectID: "proj",
    model: { providerID: "p", id: "m" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: now - 60_000, updated: now, idle: now },
    location: { directory: "D:/test" },
    ...overrides,
  }
}

export function createFakeContext(options = {}) {
  const sessions = new Map(options.sessions ?? [])
  const messages = new Map(options.messages ?? [])
  const models = options.models ?? [
    { providerID: "p", id: "m", modelID: "m", limit: { context: 200_000, output: 32_000 } },
  ]
  const store = options.store instanceof Map ? options.store : new Map(Object.entries(options.storage ?? {}))

  const compactCalls = []
  const rpcEvents = []
  const rpcReloads = []
  const hooks = new Map()
  let rpcHandlers
  let rpcDisposed = 0
  let toolDisposed = 0
  let hookDisposed = 0

  const eventQueue = []
  const eventWaiters = []
  let inFlightEvents = 0

  function emit(type, data) {
    const event = { type, data }
    const waiter = eventWaiters.shift()
    if (waiter) waiter.resolve(event)
    else eventQueue.push(event)
  }

  async function *subscribe(opts = {}) {
    const signal = opts.signal
    const types = opts.types
    while (!signal?.aborted) {
      let event = eventQueue.shift()
      if (event === undefined) {
        event = await new Promise((resolve) => {
          const waiter = { resolve }
          eventWaiters.push(waiter)
          const onAbort = () => {
            const index = eventWaiters.indexOf(waiter)
            if (index >= 0) eventWaiters.splice(index, 1)
            resolve(undefined)
          }
          if (signal) {
            if (signal.aborted) onAbort()
            else signal.addEventListener("abort", onAbort, { once: true })
          }
        })
      }
      if (signal?.aborted) break
      if (event === undefined) continue
      if (types && !types.includes(event.type)) continue
      inFlightEvents += 1
      try {
        yield event
      } finally {
        inFlightEvents -= 1
      }
    }
  }

  async function flushEvents() {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve))
      if (inFlightEvents === 0 && eventQueue.length === 0) {
        await new Promise((resolve) => setImmediate(resolve))
        if (inFlightEvents === 0 && eventQueue.length === 0) return
      }
    }
    throw new Error("fake ctx: events were not drained")
  }

  let toolTransforms = new Set()
  let tools = new Map()

  function rebuildTools() {
    tools = new Map()
    for (const transform of toolTransforms) {
      transform({
        list: () => Array.from(tools.values()),
        get: (id) => tools.get(id),
        namespace: () => {},
        add: (tool) => {
          tools.set(tool.name, tool)
        },
        update: (id, update) => {
          const existing = tools.get(id)
          if (!existing) return
          update(existing)
        },
        remove: (id) => {
          tools.delete(id)
        },
      })
    }
  }

  const ctx = {
    app: { version: "test", channel: "test" },
    location: { directory: "D:/test" },
    options: {},
    storage: {
      async get(key) {
        return store.get(key)
      },
      async set(key, value) {
        store.set(key, structuredClone(value))
      },
      async remove(key) {
        store.delete(key)
      },
      async scan() {
        return { entries: [] }
      },
    },
    model: {
      async list() {
        return { location: { directory: "D:/test" }, data: structuredClone(models) }
      },
    },
    event: {
      subscribe(opts) {
        return { [Symbol.asyncIterator]: () => subscribe(opts) }
      },
    },
    session: {
      async get({ sessionID }) {
        const session = sessions.get(sessionID)
        if (!session) throw new Error(`Session not found: ${sessionID}`)
        return structuredClone(session)
      },
      async context({ sessionID }) {
        return structuredClone(messages.get(sessionID) ?? [])
      },
      async compact(input) {
        compactCalls.push(input)
        return {
          id: `cmp_${compactCalls.length}`,
          sessionID: input.sessionID,
          type: "compaction",
          payload: {},
          delivery: input.delivery ?? "steer",
          time: { created: Date.now() },
        }
      },
      async hook(name, callback) {
        const list = hooks.get(name) ?? []
        list.push(callback)
        hooks.set(name, list)
        return {
          async dispose() {
            hookDisposed += 1
            const current = hooks.get(name) ?? []
            hooks.set(
              name,
              current.filter((item) => item !== callback),
            )
          },
        }
      },
    },
    tool: {
      async transform(callback) {
        toolTransforms.add(callback)
        rebuildTools()
        let active = true
        return {
          async dispose() {
            if (!active) return
            active = false
            toolDisposed += 1
            toolTransforms.delete(callback)
            rebuildTools()
          },
        }
      },
      async reload() {
        rpcReloads.push(Date.now())
        rebuildTools()
      },
      async list() {
        return Array.from(tools.values())
      },
    },
    rpc: {
      async register(definition, handlers) {
        rpcHandlers = handlers
        return {
          async dispose() {
            rpcDisposed += 1
            rpcHandlers = undefined
          },
          events: {
            async emit(name, data) {
              rpcEvents.push({ name, data })
            },
          },
        }
      },
    },
  }

  async function callRpc(name, input) {
    if (!rpcHandlers) throw new Error("RPC not registered")
    return rpcHandlers[name](input ?? {}, { signal: new AbortController().signal })
  }

  return {
    ctx,
    sessions,
    messages,
    models,
    store,
    compactCalls,
    rpcEvents,
    rpcReloads,
    hooks,
    emit,
    flushEvents,
    callRpc,
    async triggerHook(name, event) {
      for (const callback of [...(hooks.get(name) ?? [])]) await callback(event)
    },
    getTool(name) {
      return tools.get(name)
    },
    get toolDisposed() {
      return toolDisposed
    },
    get hookDisposed() {
      return hookDisposed
    },
    get rpcDisposed() {
      return rpcDisposed
    },
    updateConfig(config) {
      return callRpc("updateConfig", { config })
    },
  }
}

export function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
