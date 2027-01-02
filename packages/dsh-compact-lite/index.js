/**
 * dsh-compact-lite — Host-only compaction scheduling for DeepSeek Harness.
 *
 * F1 compacts before a model request once context pressure reaches
 * thresholdRatio, before every step or only before a new turn's first step;
 * F2 compacts after idleDelayMinutes of idleness once the independent
 * idleThresholdRatio is reached; F3 runs a pending compact_context request
 * once the calling turn ends and the session becomes idle. Every compaction
 * goes through the agent's native compaction engine.
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import {
  DEFAULT_CONFIG,
  completeRoute,
  minutesToMilliseconds,
  normalizeConfig,
  selectCompactableRange,
  thresholdTokensFor,
} from './src/helpers.js'

const PREFIX = 'dsh-compact-lite:'
const TOOL_NAME = 'compact_context'
const SCHEDULED_TEXT = 'Compaction scheduled; it will run once this session becomes idle after the current turn.'

export const inject = ['agentPresets', 'llm', 'tokenMeter', 'tools']

export const Config = z.object({
  preStepEnabled: z.boolean().default(DEFAULT_CONFIG.preStepEnabled).volatile()
    .description('F1 switch: check context pressure before each model request and compact early when thresholdRatio is reached. Default true.'),
  triggerMode: z.union([z.const('step'), z.const('turn')]).default(DEFAULT_CONFIG.triggerMode).volatile()
    .description('F1 trigger timing: step checks before every model request (default); turn checks only before the first model request of each new turn.'),
  thresholdRatio: z.number().min(0).max(0.99).default(DEFAULT_CONFIG.thresholdRatio).volatile()
    .description('F1 pre-step trigger: compact before the next model request once measured context reaches this fraction of the model context window (0 < x <= 0.99). Default 0.7.'),
  retainRatio: z.number().min(0).max(0.99).default(DEFAULT_CONFIG.retainRatio).volatile()
    .description('F1 retained tail: share of the model context window kept verbatim (0 < x < thresholdRatio). Default 0.16.'),
  idleEnabled: z.boolean().default(DEFAULT_CONFIG.idleEnabled).volatile()
    .description('F2 switch: compact an idle session when idleThresholdRatio is reached after idleDelayMinutes. Default true.'),
  idleThresholdRatio: z.number().min(0).max(0.99).default(DEFAULT_CONFIG.idleThresholdRatio).volatile()
    .description('F2 idle trigger: compact after the idle delay once measured context reaches this independent fraction of the model context window (0 < x <= 0.99). Default 0.7.'),
  idleDelayMinutes: z.number().min(0).default(DEFAULT_CONFIG.idleDelayMinutes).volatile()
    .description('F2: minutes a session must stay idle before the idle-threshold compaction is considered. Fractional minutes are allowed. Default 90.'),
  idleMaxAgeMinutes: z.number().min(0).default(DEFAULT_CONFIG.idleMaxAgeMinutes).volatile()
    .description('F2 age limit: skip idle compaction when the latest session activity is older than this many minutes. 0 disables the limit. Fractional minutes are allowed. Default 1440 (24 hours).'),
  compactTool: z.boolean().default(DEFAULT_CONFIG.compactTool).volatile()
    .description('F3 switch: register the compact_context tool so the model can request compaction. Default true.'),
  pendingDelayMs: z.number().step(1).min(0).default(DEFAULT_CONFIG.pendingDelayMs).volatile()
    .description('F3: milliseconds after the calling turn ends and the session becomes idle before a pending compact_context request runs. 0 starts immediately. Default 0.'),
})

export function apply(ctx, rawConfig) {
  // Validate the initial values once. `Config` fields are volatile, so later
  // edits reach this instance through their live `.get()` references.
  let lastValidConfig = normalizeConfig(rawConfig)
  let lastConfigError
  const states = new Map()

  function log(level, message) {
    const logger = ctx.logger
    if (logger !== undefined && typeof logger[level] === 'function') logger[level](`${PREFIX} ${message}`)
  }
  const debug = message => log('debug', message)
  const info = message => log('info', message)
  const warn = message => log('warn', message)

  function errorMessage(error) {
    return error instanceof Error ? error.message : String(error)
  }

  function currentConfig() {
    try {
      lastValidConfig = normalizeConfig(rawConfig)
      lastConfigError = undefined
    } catch (error) {
      const message = errorMessage(error)
      if (message !== lastConfigError) {
        lastConfigError = message
        warn(`configuration is invalid; keeping the last valid values: ${message}`)
      }
    }
    return lastValidConfig
  }

  /** Time of the newest committed session event, or the session creation time. */
  async function lastActivityAt(session) {
    try {
      const lastSeq = session?.seq
      if (Number.isSafeInteger(lastSeq) && lastSeq > 0) {
        if (typeof session.readEvents === 'function') {
          const events = await session.readEvents(lastSeq - 1, lastSeq)
          const last = Array.isArray(events) ? events[events.length - 1] : undefined
          if (typeof last?.time === 'number') return last.time
        } else if (typeof session.eventAt === 'function') {
          const last = session.eventAt(lastSeq - 1)
          if (typeof last?.time === 'number') return last.time
        }
      }
    } catch (error) {
      debug(`could not read the last activity time: ${errorMessage(error)}`)
    }
    const created = session?.header?.createdAt
    return typeof created === 'number' ? created : undefined
  }

  const compactToolDefinition = defineTool({
    name: TOOL_NAME,
    host: 'independent',
    description: 'Request context compaction after this turn. Use after a substantial phase or before a heavy task; calls merge and run when idle.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(_args, exec) {
      if (!currentConfig().compactTool) return 'Compaction tool is disabled in the plugin configuration.'
      if (exec.agent === undefined) return 'No owning session is available; compaction was not scheduled.'
      if (exec.signal?.aborted === true) return 'Compaction was not scheduled because the call was cancelled.'
      const state = stateFor(exec.agent)
      state.pending = true
      state.pendingSeq += 1
      if (exec.agent.status === 'idle') schedulePending(state)
      return SCHEDULED_TEXT
    },
  })

  function clearIdleTimer(state) {
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer)
      state.idleTimer = undefined
    }
  }

  function clearPendingTimer(state) {
    if (state.pendingTimer !== undefined) {
      clearTimeout(state.pendingTimer)
      state.pendingTimer = undefined
    }
  }

  function clearTimers(state) {
    clearIdleTimer(state)
    clearPendingTimer(state)
  }

  function stateFor(agent) {
    let state = states.get(agent.id)
    if (state !== undefined && state.agent !== agent) {
      clearTimers(state)
      state.cancel.abort()
      states.delete(agent.id)
      state = undefined
    }
    if (state === undefined) {
      state = {
        agent,
        idleTimer: undefined,
        pendingTimer: undefined,
        pending: false,
        pendingSeq: 0,
        busy: false,
        cancel: new AbortController(),
      }
      states.set(agent.id, state)
    }
    return state
  }

  function engineFor(agent) {
    try {
      const engine = ctx.agentPresets?.serviceFor(agent, 'compaction')
      if (engine === undefined) debug(`no compaction engine is available for session ${agent.id}`)
      return engine
    } catch (error) {
      debug(`could not resolve the compaction engine for session ${agent.id}: ${errorMessage(error)}`)
      return undefined
    }
  }

  function requestHeaderOf(agent) {
    try {
      return agent.session?.requestHeader?.()
    } catch {
      return undefined
    }
  }

  function targetOf(agent, modelSelection) {
    return completeRoute(modelSelection)
      ?? completeRoute(requestHeaderOf(agent)?.config)
      ?? completeRoute(agent.options)
  }

  function logResult(reason, result, agent) {
    if (result === null || result === undefined) {
      debug(`${reason} compaction found no safe range for session ${agent.id}`)
      return
    }
    info(`${reason} compaction replaced ${result.shadowedSeqs.length} surface node(s) (~${result.shadowedTokenCount} tokens) in session ${agent.id}`)
  }

  async function maybeCompactBeforeStep(state, signal, modelSelection, step) {
    const { agent } = state
    const current = currentConfig()
    if (!current.preStepEnabled) return
    if (current.triggerMode === 'turn' && step !== 1) return
    if (signal.aborted || state.cancel.signal.aborted || state.busy) return
    const engine = engineFor(agent)
    if (engine === undefined) return
    const target = targetOf(agent, modelSelection)
    if (target === undefined) return

    const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    const contextWindow = info?.context?.contextWindow
    if (!Number.isInteger(contextWindow) || contextWindow <= 0) return
    if (signal.aborted || state.cancel.signal.aborted || state.busy) return

    const header = requestHeaderOf(agent)
    const headerConfig = header?.config
    const headerMatches = headerConfig?.provider === target.provider && headerConfig?.model === target.model
    const measurement = headerMatches
      ? ctx.tokenMeter.measure(agent.session, header)
      : ctx.tokenMeter.measure(agent.session)
    const thresholdTokens = thresholdTokensFor(contextWindow, current.thresholdRatio)
    if (thresholdTokens <= 0 || measurement.totalTokens < thresholdTokens) return

    const retainTokens = Math.floor(contextWindow * current.retainRatio)
    const range = selectCompactableRange(agent.session, measurement, retainTokens, {
      toolPairingBalancedBefore,
      toolPairingBalancedAfter,
    })
    if (range === null) {
      debug(`pre-step trigger reached ${measurement.totalTokens}/${thresholdTokens} tokens for session ${agent.id} but no safe range was found`)
      return
    }

    state.busy = true
    try {
      const result = await engine.compactRegion(range.start, range.end, agent, signal)
      logResult('pre-step', result, agent)
    } catch (error) {
      if (!signal.aborted) warn(`pre-step compaction failed for session ${agent.id}: ${errorMessage(error)}`)
    } finally {
      state.busy = false
    }
  }

  async function onPreStep(payload, next) {
    const { agent, signal, modelSelection, step } = payload
    if (!signal.aborted) {
      try {
        const state = stateFor(agent)
        if (!state.busy) await maybeCompactBeforeStep(state, signal, modelSelection, step)
      } catch (error) {
        if (!signal.aborted) warn(`pre-step compaction check failed for session ${agent.id}: ${errorMessage(error)}`)
      }
    }
    return next()
  }

  async function runIdleThreshold(state) {
    const { agent } = state
    try {
      const current = currentConfig()
      if (!current.idleEnabled) return
      if (state.cancel.signal.aborted || state.busy || agent.status !== 'idle') return
      const idleMaxAgeMs = minutesToMilliseconds(current.idleMaxAgeMinutes)
      if (idleMaxAgeMs > 0) {
        const last = await lastActivityAt(agent.session)
        if (last !== undefined) {
          const idleForMs = Date.now() - last
          if (idleForMs > idleMaxAgeMs) {
            debug(`idle threshold skipped for session ${agent.id}: inactive for ${idleForMs}ms (limit ${current.idleMaxAgeMinutes}min)`)
            return
          }
        }
      }
      if (state.cancel.signal.aborted || state.busy || agent.status !== 'idle') return
      const engine = engineFor(agent)
      if (engine === undefined) return
      const target = targetOf(agent)
      if (target === undefined) return

      const info = await ctx.llm.resolveModelInfo(target.provider, target.model, state.cancel.signal)
      const contextWindow = info?.context?.contextWindow
      if (!Number.isInteger(contextWindow) || contextWindow <= 0) return
      if (state.cancel.signal.aborted || state.busy || agent.status !== 'idle') return

      const measurement = ctx.tokenMeter.measure(agent.session)
      const thresholdTokens = thresholdTokensFor(contextWindow, current.idleThresholdRatio)
      if (thresholdTokens <= 0 || measurement.totalTokens < thresholdTokens) return
      if (state.cancel.signal.aborted || state.busy || agent.status !== 'idle') return

      startIdleCompaction(state, engine, `idle threshold (${measurement.totalTokens}/${thresholdTokens} tokens)`)
    } catch (error) {
      if (!state.cancel.signal.aborted) {
        warn(`idle threshold compaction check failed for session ${agent.id}: ${errorMessage(error)}`)
      }
    }
  }

  function scheduleIdleThreshold(state) {
    const current = currentConfig()
    if (!current.idleEnabled) return
    clearIdleTimer(state)
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined
      void runIdleThreshold(state)
    }, Math.min(minutesToMilliseconds(current.idleDelayMinutes), 2_147_483_647))
  }

  function runPendingNow(state) {
    const { agent } = state
    if (!state.pending || state.busy || state.cancel.signal.aborted || agent.status !== 'idle') return
    if (!currentConfig().compactTool) {
      state.pending = false
      clearPendingTimer(state)
      return
    }
    const engine = engineFor(agent)
    if (engine === undefined) return
    startIdleCompaction(state, engine, 'pending compact_context request')
  }

  function schedulePending(state) {
    const current = currentConfig()
    if (!current.compactTool) {
      state.pending = false
      clearPendingTimer(state)
      return
    }
    clearPendingTimer(state)
    if (current.pendingDelayMs === 0) {
      runPendingNow(state)
      return
    }
    state.pendingTimer = setTimeout(() => {
      state.pendingTimer = undefined
      runPendingNow(state)
    }, current.pendingDelayMs)
  }

  function startIdleCompaction(state, engine, reason) {
    const { agent } = state
    if (state.busy || state.cancel.signal.aborted || agent.status !== 'idle') return
    state.busy = true
    const hadPending = state.pending
    const pendingSeq = state.pendingSeq
    let operation
    try {
      operation = engine.compactNow(agent, state.cancel.signal)
    } catch (error) {
      if (hadPending && state.pending && state.pendingSeq === pendingSeq) state.pending = false
      state.busy = false
      if (!state.cancel.signal.aborted) warn(`${reason} compaction could not start for session ${agent.id}: ${errorMessage(error)}`)
      return
    }
    void Promise.resolve(operation).then(
      (result) => {
        logResult(reason, result, agent)
      },
      (error) => {
        if (!state.cancel.signal.aborted) warn(`${reason} compaction failed for session ${agent.id}: ${errorMessage(error)}`)
      },
    ).finally(() => {
      if (hadPending && state.pending && state.pendingSeq === pendingSeq) state.pending = false
      state.busy = false
      if (state.pending && !state.cancel.signal.aborted && agent.status === 'idle') schedulePending(state)
    })
  }

  function onStatus({ agent, status }) {
    const existing = states.get(agent.id)
    if (status === 'running') {
      if (existing !== undefined) {
        clearIdleTimer(existing)
        clearPendingTimer(existing)
      }
      return
    }
    if (status !== 'idle') return
    const state = stateFor(agent)
    clearIdleTimer(state)
    clearPendingTimer(state)
    scheduleIdleThreshold(state)
    if (state.pending) schedulePending(state)
  }

  function onDisposed({ agent }) {
    const state = states.get(agent.id)
    if (state === undefined || state.agent !== agent) return
    clearTimers(state)
    state.cancel.abort()
    states.delete(agent.id)
  }

  function onSessionEvent(session, event) {
    if (event?.type !== 'compaction/end' || event.data?.error !== undefined) return
    const state = states.get(session.id)
    if (state === undefined || state.agent.session !== session) return
    if (!state.pending) return
    state.pending = false
    clearPendingTimer(state)
  }

  let previousConfig = lastValidConfig
  let compactToolRegistered = false
  let disposeCompactTool

  function syncCompactTool(enabled) {
    if (enabled) {
      if (!compactToolRegistered) {
        const dispose = ctx.tools.register(compactToolDefinition)
        disposeCompactTool = typeof dispose === 'function' ? dispose : undefined
        compactToolRegistered = true
      }
      return
    }
    if (!compactToolRegistered) return
    compactToolRegistered = false
    const dispose = disposeCompactTool
    disposeCompactTool = undefined
    if (typeof dispose === 'function') dispose()
  }

  function onVolatileUpdate() {
    const current = currentConfig()
    const previous = previousConfig
    previousConfig = current

    if (previous.idleEnabled && !current.idleEnabled) {
      for (const state of states.values()) clearIdleTimer(state)
    } else if (!previous.idleEnabled && current.idleEnabled) {
      for (const state of states.values()) {
        if (state.agent.status === 'idle' && !state.busy && state.idleTimer === undefined) {
          scheduleIdleThreshold(state)
        }
      }
    } else if (current.idleEnabled && current.idleDelayMinutes !== previous.idleDelayMinutes) {
      for (const state of states.values()) {
        if (state.agent.status === 'idle' && !state.busy && state.idleTimer !== undefined) {
          clearIdleTimer(state)
          scheduleIdleThreshold(state)
        }
      }
    }

    if (!current.compactTool) {
      for (const state of states.values()) {
        clearPendingTimer(state)
        state.pending = false
      }
    } else if (current.pendingDelayMs !== previous.pendingDelayMs) {
      for (const state of states.values()) {
        if (state.pending && state.pendingTimer !== undefined) {
          clearPendingTimer(state)
          schedulePending(state)
        }
      }
    }

    syncCompactTool(current.compactTool)
  }

  ctx.effect(() => {
    const disposers = [
      ctx.on('agent/pre-step', onPreStep),
      ctx.on('agent/status', onStatus, { prepend: true }),
      ctx.on('agent/disposed', onDisposed),
      ctx.on('session/event', onSessionEvent),
      ctx.on('loader/volatile-update', onVolatileUpdate),
    ]
    syncCompactTool(previousConfig.compactTool)
    return () => {
      for (const dispose of disposers.reverse()) {
        if (typeof dispose === 'function') dispose()
      }
      syncCompactTool(false)
      for (const state of states.values()) {
        clearTimers(state)
        state.cancel.abort()
      }
      states.clear()
    }
  }, 'compact-lite: listeners, timers, and tool')
}
