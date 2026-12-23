import { apply } from '../index.js'
import { DEFAULT_CONFIG } from '../src/helpers.js'

export const RESULT = Object.freeze({
  compactionId: 'test-compaction',
  startSeq: 1,
  summarySeq: 2,
  endSeq: 3,
  summary: [],
  shadowedRange: { start: 1, end: 2 },
  shadowedSeqs: [1, 2],
  shadowedTokenCount: 100,
})

export function createFakeContext(options = {}) {
  const listeners = new Map()
  const disposers = []
  const registeredTools = new Map()
  const logs = []
  const ctx = {
    logger: {
      debug: message => logs.push({ level: 'debug', message }),
      info: message => logs.push({ level: 'info', message }),
      warn: message => logs.push({ level: 'warn', message }),
    },
    agentPresets: {
      serviceFor(agent, name) {
        if (name !== 'compaction') return undefined
        return options.engineFor !== undefined ? options.engineFor(agent) : agent.compactionEngine
      },
    },
    llm: {
      resolveModelInfo: async (provider, model, signal) => {
        if (options.resolveModelInfo !== undefined) return options.resolveModelInfo(provider, model, signal)
        return { provider, id: model, name: model, context: { contextWindow: options.contextWindow ?? 1000 } }
      },
    },
    tokenMeter: {
      measure: () => options.measurement ?? { totalTokens: 0, nodes: [] },
    },
    tools: {
      register(tool) {
        registeredTools.set(tool.name, tool)
        return () => { registeredTools.delete(tool.name) }
      },
    },
    on(name, listener, listenerOptions) {
      const bucket = listeners.get(name) ?? []
      if (listenerOptions?.prepend === true) bucket.unshift(listener)
      else bucket.push(listener)
      listeners.set(name, bucket)
      return () => {
        const index = bucket.indexOf(listener)
        if (index >= 0) bucket.splice(index, 1)
      }
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    logs,
    listeners,
    registeredTools,
    fire(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    async runPreStep(payload) {
      const bucket = [...(listeners.get('agent/pre-step') ?? [])]
      let next = async () => 'next'
      for (let index = bucket.length - 1; index >= 0; index -= 1) {
        const listener = bucket[index]
        const inner = next
        next = async () => listener(payload, inner)
      }
      return next()
    },
    async dispose() {
      for (const dispose of disposers.splice(0).reverse()) await dispose()
    },
  }
  return ctx
}

export function createAgent(options = {}) {
  const id = options.id ?? 'session-1'
  const provider = options.provider ?? 'test-provider'
  const model = options.model ?? 'test-model'
  const events = new Map()
  const agent = {
    id,
    options: { provider, model },
    status: 'running',
    compactionEngine: options.engine,
    session: {
      id,
      seq: 0,
      surface: { nodes: [], replaceGeneration: 0 },
      eventAt(seq) { return events.get(seq) },
      async readEvents(from, to) {
        return [...events.values()]
          .filter(event => event.seq >= from && event.seq < to)
          .sort((left, right) => left.seq - right.seq)
      },
      requestHeader() {
        return options.header === false ? undefined : { config: { provider, model } }
      },
      _events: events,
      _nextSeq: 0,
    },
  }
  return agent
}

export function addSurfaceEvent(agent, type, options = {}) {
  const seq = options.seq ?? agent.session._nextSeq
  agent.session._nextSeq = Math.max(agent.session._nextSeq, seq + 1)
  agent.session.seq = Math.max(agent.session.seq, seq + 1)
  const data = {}
  if (type === 'assistant/message') {
    const toolCalls = options.toolCalls ?? 0
    data.message = { content: Array.from({ length: toolCalls }, () => ({ type: 'tool-call' })) }
  }
  if (type === 'system/message' || type === 'user/message') {
    data.message = { content: [] }
  }
  const event = { seq, type, time: options.time ?? Date.now(), data }
  agent.session._events.set(seq, event)
  agent.session.surface.nodes.push(seq)
  return event
}

export function measurementFor(agent, nodeTokens, totalTokens) {
  const nodes = agent.session.surface.nodes.map((seq, index) => {
    const tokens = nodeTokens[index] ?? 0
    return { seq, tokens, heuristicTokens: tokens }
  })
  const surfaceTokens = nodes.reduce((sum, node) => sum + node.tokens, 0)
  return {
    logRevision: 0,
    baseline: { kind: 'none', tokens: 0 },
    surfaceDeltaTokens: 0,
    totalTokens: totalTokens ?? surfaceTokens,
    surfaceTokens,
    nodes,
  }
}

export function createFakeEngine() {
  const engine = {
    regionCalls: [],
    nowCalls: [],
    onCompactRegion: undefined,
    onCompactNow: undefined,
    async compactRegion(start, end, agent, signal) {
      engine.regionCalls.push({ start, end, agent, signal })
      if (engine.onCompactRegion !== undefined) return engine.onCompactRegion(start, end, agent, signal)
      return RESULT
    },
    compactNow(agent, signal) {
      engine.nowCalls.push({ agent, signal })
      if (engine.onCompactNow !== undefined) return engine.onCompactNow(agent, signal)
      return Promise.resolve(RESULT)
    },
  }
  return engine
}

export function setupPlugin(config, options = {}) {
  const engine = options.engine ?? createFakeEngine()
  const agent = options.agent ?? createAgent({ engine })
  agent.compactionEngine = engine
  let measurement = options.measurement ?? measurementFor(agent, [], 0)
  let contextWindow = options.contextWindow ?? 1000
  const ctx = createFakeContext({
    engineFor: () => engine,
    resolveModelInfo: options.resolveModelInfo ?? (async (provider, model) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow },
    })),
    measurement,
  })
  ctx.tokenMeter.measure = () => measurement
  let liveConfig
  if (options.volatile === true) {
    const values = { ...DEFAULT_CONFIG, ...config }
    const fields = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { get: () => values[key] }]))
    liveConfig = {
      config: fields,
      set(patch) {
        Object.assign(values, patch)
      },
    }
    apply(ctx, liveConfig.config)
  } else {
    apply(ctx, config)
  }
  return {
    ctx,
    agent,
    engine,
    setMeasurement(next) { measurement = next },
    setWindow(next) { contextWindow = next },
    setConfig(patch) {
      if (liveConfig === undefined) throw new Error('setupPlugin: pass { volatile: true } to use setConfig')
      liveConfig.set(patch)
      ctx.fire('loader/volatile-update', Object.keys(patch).map(key => [key]))
    },
  }
}

export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export function seedSimpleConversation(agent) {
  addSurfaceEvent(agent, 'system/message')
  addSurfaceEvent(agent, 'user/message')
  addSurfaceEvent(agent, 'assistant/message')
  addSurfaceEvent(agent, 'user/message')
  addSurfaceEvent(agent, 'assistant/message')
  addSurfaceEvent(agent, 'user/message')
  return measurementFor(agent, [0, 50, 50, 50, 50, 100], 800)
}
