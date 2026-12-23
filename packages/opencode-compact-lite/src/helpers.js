/**
 * Pure helpers for opencode-compact-lite.
 *
 * No OpenCode runtime imports live here so configuration validation, usage
 * estimation and scheduling decisions can be unit tested with plain Node.js.
 */

export const CONFIG_VERSION = 1

export const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  early: Object.freeze({
    enabled: false,
    thresholdRatio: 0.35,
    mode: "betweenSteps", // "betweenSteps" | "beforeTurn"
  }),
  idle: Object.freeze({
    enabled: false,
    delayMinutes: 80,
    thresholdRatio: 0.1,
    recentActiveMinutes: 1440,
  }),
  selfTool: Object.freeze({
    enabled: false,
    mode: "afterTurn", // "betweenSteps" | "afterTurn"
    delaySeconds: 0,
  }),
})

/** Extra growth (share of the context window) required above the post-compaction level before F1 fires again. */
export const F1_REARM_GROWTH_RATIO = 0.05

const RATIO_MAX = 0.99
const RATIO_MIN = 0.01
const EARLY_MODES = new Set(["betweenSteps", "beforeTurn"])
const SELF_TOOL_MODES = new Set(["betweenSteps", "afterTurn"])

export function cloneConfig(config) {
  return {
    version: config.version,
    early: { ...config.early },
    idle: { ...config.idle },
    selfTool: { ...config.selfTool },
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function expectRecord(value, name) {
  if (!isRecord(value)) throw new Error(`${name} must be an object`)
  return value
}

function expectBoolean(value, name) {
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`)
  return value
}

function expectRatio(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < RATIO_MIN || value > RATIO_MAX) {
    throw new Error(`${name} must satisfy ${RATIO_MIN} <= x <= ${RATIO_MAX}`)
  }
  return value
}

function expectNonNegative(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number`)
  }
  return value
}

function expectNonNegativeInteger(value, name) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`)
  }
  return value
}

function expectEnum(value, allowed, name) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new Error(`${name} must be one of ${Array.from(allowed).join(", ")}`)
  }
  return value
}

/**
 * Merge defaults with stored/UI input, then validate every field.
 * Returns a fresh plain object; never mutates the input.
 */
export function normalizeConfig(input) {
  if (input === undefined || input === null) return cloneConfig(DEFAULT_CONFIG)
  const source = expectRecord(input, "config")
  if (source.version !== undefined && source.version !== CONFIG_VERSION) {
    throw new Error(`unsupported config version: ${String(source.version)}`)
  }
  const earlyInput = source.early === undefined ? {} : expectRecord(source.early, "early")
  const idleInput = source.idle === undefined ? {} : expectRecord(source.idle, "idle")
  const selfInput = source.selfTool === undefined ? {} : expectRecord(source.selfTool, "selfTool")

  const early = {
    enabled: expectBoolean(earlyInput.enabled ?? DEFAULT_CONFIG.early.enabled, "early.enabled"),
    thresholdRatio: expectRatio(earlyInput.thresholdRatio ?? DEFAULT_CONFIG.early.thresholdRatio, "early.thresholdRatio"),
    mode: expectEnum(earlyInput.mode ?? DEFAULT_CONFIG.early.mode, EARLY_MODES, "early.mode"),
  }
  const idle = {
    enabled: expectBoolean(idleInput.enabled ?? DEFAULT_CONFIG.idle.enabled, "idle.enabled"),
    delayMinutes: expectNonNegative(idleInput.delayMinutes ?? DEFAULT_CONFIG.idle.delayMinutes, "idle.delayMinutes"),
    thresholdRatio: expectRatio(idleInput.thresholdRatio ?? DEFAULT_CONFIG.idle.thresholdRatio, "idle.thresholdRatio"),
    recentActiveMinutes: expectNonNegative(
      idleInput.recentActiveMinutes ?? DEFAULT_CONFIG.idle.recentActiveMinutes,
      "idle.recentActiveMinutes",
    ),
  }
  const selfTool = {
    enabled: expectBoolean(selfInput.enabled ?? DEFAULT_CONFIG.selfTool.enabled, "selfTool.enabled"),
    mode: expectEnum(selfInput.mode ?? DEFAULT_CONFIG.selfTool.mode, SELF_TOOL_MODES, "selfTool.mode"),
    delaySeconds: expectNonNegativeInteger(
      selfInput.delaySeconds ?? DEFAULT_CONFIG.selfTool.delaySeconds,
      "selfTool.delaySeconds",
    ),
  }

  return { version: CONFIG_VERSION, early, idle, selfTool }
}

/** Convert minutes to milliseconds, clamped for setTimeout's signed 32-bit limit. */
export function minutesToMilliseconds(minutes) {
  const ms = Math.round(Math.max(0, Number(minutes) || 0) * 60_000)
  return Math.min(ms, 2_147_483_647)
}

/** Convert seconds to milliseconds, clamped for setTimeout's signed 32-bit limit. */
export function secondsToMilliseconds(seconds) {
  const ms = Math.round(Math.max(0, Number(seconds) || 0) * 1_000)
  return Math.min(ms, 2_147_483_647)
}

/** The token level at which F1 may fire, including the post-compaction hysteresis floor. */
export function earlyTriggerFloor(limit, thresholdRatio, baselineTokens) {
  const threshold = Math.floor(limit * thresholdRatio)
  if (baselineTokens === undefined || baselineTokens === null) return threshold
  return Math.max(threshold, Math.floor(baselineTokens + limit * F1_REARM_GROWTH_RATIO))
}

/** Whether F1 should queue a compaction for the measured usage. */
export function shouldTriggerEarly(usage, thresholdRatio, baselineTokens) {
  if (!usage || !Number.isFinite(usage.tokens) || !Number.isFinite(usage.limit) || usage.limit <= 0) return false
  return usage.tokens >= earlyTriggerFloor(usage.limit, thresholdRatio, baselineTokens)
}

/** Whether F2/F3 idle checks should compact for the measured usage. */
export function shouldTriggerByIdleRatio(usage, thresholdRatio) {
  if (!usage || !Number.isFinite(usage.tokens) || !Number.isFinite(usage.limit) || usage.limit <= 0) return false
  return usage.tokens >= Math.floor(usage.limit * thresholdRatio)
}

function toEpochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** Session.Info.time says whether an execution is still running. */
export function isSessionBusy(session) {
  const time = session?.time
  if (!time) return false
  const busy = toEpochMs(time.busy)
  if (busy === undefined) return false
  const idle = toEpochMs(time.idle)
  return idle === undefined || busy > idle
}

/** Latest recorded activity time of a session (creation, update, busy or idle), in epoch milliseconds. */
export function latestActivityMs(session) {
  const time = session?.time
  if (!time) return undefined
  let latest
  for (const key of ["created", "updated", "busy", "idle"]) {
    const value = toEpochMs(time[key])
    if (value !== undefined && (latest === undefined || value > latest)) latest = value
  }
  return latest
}

/** Whether a session was active within the configured recent window. 0 or an unreadable time means no limit. */
export function isRecentlyActive(session, recentActiveMinutes, now = Date.now()) {
  if (!Number.isFinite(recentActiveMinutes) || recentActiveMinutes <= 0) return true
  const latest = latestActivityMs(session)
  if (latest === undefined) return true
  return now - latest <= recentActiveMinutes * 60_000
}

function safeJson(value) {
  if (value === undefined) return ""
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((item) => {
      if (typeof item === "string") return item
      if (!isRecord(item)) return ""
      if (typeof item.text === "string") return item.text
      if (typeof item.uri === "string") return item.uri
      return ""
    })
    .join("\n")
}

function toolStateText(state) {
  if (!isRecord(state)) return ""
  const input = state.input === undefined ? "" : typeof state.input === "string" ? state.input : safeJson(state.input)
  if (state.status === "completed") return [input, contentText(state.content)].filter(Boolean).join("\n")
  if (state.status === "error") {
    const error = isRecord(state.error) ? state.error.message : undefined
    return [input, contentText(state.content), error].filter(Boolean).join("\n")
  }
  return input
}

/** Approximate the text of one stored session message for token estimation. */
export function messageEstimateText(message) {
  if (!isRecord(message)) return ""
  if (typeof message.text === "string") return message.text
  if (!Array.isArray(message.content)) return ""
  return message.content
    .map((part) => {
      if (!isRecord(part)) return ""
      if (typeof part.text === "string") return part.text
      if (part.type === "tool") {
        return [part.name, toolStateText(part.state)].filter(Boolean).join("\n")
      }
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

/** Cheap character-based token estimate (~4 characters per token). */
export function estimateTextTokens(text) {
  const value = typeof text === "string" ? text : ""
  return Math.ceil(value.length / 4)
}

export function estimateMessageTokens(message) {
  return estimateTextTokens(messageEstimateText(message))
}

/**
 * Estimate context occupancy from the active context messages.
 * Uses the latest assistant response's reported usage as the measured anchor
 * and estimates messages recorded after it.
 */
export function computeUsage(session, messages, models) {
  const list = Array.isArray(messages) ? messages : []
  const catalog = Array.isArray(models) ? models : []
  let anchorIndex = -1
  let anchor
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.type === "assistant" && message.tokens && !message.error) {
      anchor = message
      anchorIndex = index
      break
    }
  }

  let modelRef = session?.model
  if (!modelRef && anchor?.model) modelRef = anchor.model
  if (!modelRef) {
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const message = list[index]
      if (message?.type === "model-switched" && message.model) {
        modelRef = message.model
        break
      }
    }
  }
  if (!modelRef) return undefined

  const info = catalog.find(
    (model) => model?.providerID === modelRef.providerID && (model.id === modelRef.id || model.modelID === modelRef.id),
  )
  const context = info?.limit?.context
  const input = info?.limit?.input
  const limit = input && context ? Math.min(input, context) : input || context
  if (!Number.isFinite(limit) || limit <= 0) return undefined

  let tokens = 0
  if (anchor) {
    const usage = anchor.tokens
    tokens =
      (usage.input || 0) +
      (usage.cache?.read || 0) +
      (usage.cache?.write || 0) +
      (usage.output || 0) +
      (usage.reasoning || 0)
    for (let index = anchorIndex + 1; index < list.length; index += 1) {
      tokens += estimateMessageTokens(list[index])
    }
  } else {
    for (const message of list) tokens += estimateMessageTokens(message)
  }
  return { tokens, limit, ratio: tokens / limit, model: modelRef }
}

/** Build a config JSON Schema object for the RPC contract. */
export const CONFIG_JSON_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: ["version", "early", "idle", "selfTool"],
  properties: {
    version: { type: "integer", const: CONFIG_VERSION },
    early: {
      type: "object",
      additionalProperties: false,
      required: ["enabled", "thresholdRatio", "mode"],
      properties: {
        enabled: { type: "boolean" },
        thresholdRatio: { type: "number", minimum: RATIO_MIN, maximum: RATIO_MAX },
        mode: { type: "string", enum: ["betweenSteps", "beforeTurn"] },
      },
    },
    idle: {
      type: "object",
      additionalProperties: false,
      required: ["enabled", "delayMinutes", "thresholdRatio", "recentActiveMinutes"],
      properties: {
        enabled: { type: "boolean" },
        delayMinutes: { type: "number", minimum: 0 },
        thresholdRatio: { type: "number", minimum: RATIO_MIN, maximum: RATIO_MAX },
        recentActiveMinutes: { type: "number", minimum: 0 },
      },
    },
    selfTool: {
      type: "object",
      additionalProperties: false,
      required: ["enabled", "mode", "delaySeconds"],
      properties: {
        enabled: { type: "boolean" },
        mode: { type: "string", enum: ["betweenSteps", "afterTurn"] },
        delaySeconds: { type: "integer", minimum: 0 },
      },
    },
  },
})
