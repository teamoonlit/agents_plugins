/**
 * Pure helper functions for dsh-compact-lite.
 *
 * This module intentionally has no DSH runtime imports so the range selection
 * and configuration rules can be unit-tested with injected pairing checks.
 */

export const DEFAULT_CONFIG = Object.freeze({
  preStepEnabled: true,
  triggerMode: 'step',
  thresholdRatio: 0.7,
  retainRatio: 0.16,
  idleEnabled: true,
  idleThresholdRatio: 0.7,
  idleDelayMinutes: 90,
  idleMaxAgeMinutes: 1440,
  compactTool: true,
  pendingDelayMs: 0,
})

const RATIO_MAX = 0.99

/**
 * Merge defaults, then validate every setting that crosses fields.
 * Schemastery validates the Config row before apply, but tests and direct
 * callers bypass it, so apply normalizes once more.
 */
export function normalizeConfig(input) {
  const provided = input ?? {}
  const config = { ...DEFAULT_CONFIG }
  for (const key of Object.keys(DEFAULT_CONFIG)) {
    const raw = provided[key]
    // A `.volatile()` Config field is a live reference with `.get()`; tests and
    // direct callers may still pass plain values.
    const value = raw !== null && typeof raw === 'object' && typeof raw.get === 'function'
      ? raw.get()
      : raw
    if (value !== undefined) config[key] = value
  }
  if (typeof config.preStepEnabled !== 'boolean') {
    throw new Error('dsh-compact-lite: preStepEnabled must be a boolean')
  }
  if (config.triggerMode !== 'step' && config.triggerMode !== 'turn') {
    throw new Error("dsh-compact-lite: triggerMode must be 'step' or 'turn'")
  }
  if (!Number.isFinite(config.thresholdRatio) || config.thresholdRatio <= 0 || config.thresholdRatio > RATIO_MAX) {
    throw new Error('dsh-compact-lite: thresholdRatio must satisfy 0 < x <= 0.99')
  }
  if (!Number.isFinite(config.retainRatio) || config.retainRatio <= 0 || config.retainRatio >= config.thresholdRatio) {
    throw new Error('dsh-compact-lite: retainRatio must satisfy 0 < x < thresholdRatio')
  }
  if (!Number.isFinite(config.idleThresholdRatio) || config.idleThresholdRatio <= 0 || config.idleThresholdRatio > RATIO_MAX) {
    throw new Error('dsh-compact-lite: idleThresholdRatio must satisfy 0 < x <= 0.99')
  }
  if (typeof config.idleEnabled !== 'boolean') {
    throw new Error('dsh-compact-lite: idleEnabled must be a boolean')
  }
  if (!Number.isFinite(config.idleDelayMinutes) || config.idleDelayMinutes < 0) {
    throw new Error('dsh-compact-lite: idleDelayMinutes must be a non-negative number')
  }
  if (!Number.isFinite(config.idleMaxAgeMinutes) || config.idleMaxAgeMinutes < 0) {
    throw new Error('dsh-compact-lite: idleMaxAgeMinutes must be a non-negative number')
  }
  if (!Number.isInteger(config.pendingDelayMs) || config.pendingDelayMs < 0) {
    throw new Error('dsh-compact-lite: pendingDelayMs must be a non-negative integer')
  }
  if (typeof config.compactTool !== 'boolean') {
    throw new Error('dsh-compact-lite: compactTool must be a boolean')
  }
  return config
}

/** Return a complete provider/model route, or undefined. */
export function completeRoute(route) {
  if (route === null || typeof route !== 'object') return undefined
  const { provider, model } = route
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof model !== 'string' || model.length === 0) return undefined
  return { provider, model }
}

/** Convert a context-window ratio into a token threshold. */
export function thresholdTokensFor(contextWindow, ratio) {
  return Math.floor(contextWindow * ratio)
}

/** Convert a minute duration to milliseconds. */
export function minutesToMilliseconds(minutes) {
  return Math.round(minutes * 60_000)
}

/**
 * Select the inclusive surface span to compact, mirroring the native
 * compaction-basic retention policy: keep the recent priced tail, never split
 * an assistant tool-call/result pair, and never include an initial
 * system/message node.
 *
 * @param session - live session with surface.nodes and eventAt().
 * @param measurement - token-meter measurement matching the current surface.
 * @param retainTokens - minimum recent tail budget kept verbatim.
 * @param pairing - toolPairingBalancedBefore / toolPairingBalancedAfter.
 * @returns inclusive surface seq pair, or null when no safe range exists.
 */
export function selectCompactableRange(session, measurement, retainTokens, pairing) {
  const pricedNodes = measurement?.nodes
  const surfaceNodes = session?.surface?.nodes
  if (!Array.isArray(pricedNodes) || !Array.isArray(surfaceNodes)) return null
  if (pricedNodes.length === 0 || surfaceNodes.length !== pricedNodes.length) return null
  for (let index = 0; index < surfaceNodes.length; index += 1) {
    if (surfaceNodes[index] !== pricedNodes[index]?.seq) return null
  }

  const head = typeof session.eventAt === 'function' ? session.eventAt(surfaceNodes[0]) : undefined
  const firstIdx = head?.type === 'system/message' ? 1 : 0

  let accumulated = 0
  let keepFromIdx = pricedNodes.length
  for (let index = pricedNodes.length - 1; index >= 0; index -= 1) {
    accumulated += pricedNodes[index].tokens
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx <= firstIdx) return null

  while (keepFromIdx > firstIdx) {
    if (pairing.toolPairingBalancedBefore(session, surfaceNodes[keepFromIdx])) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  const end = surfaceNodes[keepFromIdx - 1]
  if (!pairing.toolPairingBalancedAfter(session, end)) return null
  return { start: surfaceNodes[firstIdx], end }
}
