// Dashboard state and data loading. Rendering lives in dashboard.ts.

import { buildTimeline, refreshRaw, type RawBundle, type Timeline } from "./data.ts"
import type { PriceMap } from "./metrics.ts"

export interface DashboardState {
  project: string
  tick: number
  timelineTick: number
  refreshMs: number
  sessionLimit: number
  showSessions: boolean
  view: "turns" | "messages"
  showSpeedChart: boolean
  showLatencyChart: boolean
  showHitChart: boolean
  showTokenChart: boolean
  tokenRange: "recent" | "all"
  trendRange: "recent" | "all"
  byTime: boolean
  showTTFT: boolean
  showReason: boolean
  showTurnMs: boolean
  trendHover: number | null
  tokenHover: number | null
  trendZoom: number
  trendStart: number
  tokenZoom: number
  tokenStart: number
  selectedID?: string
  lastRoutedID?: string
  expandedParents: Set<string>
  childrenMap: Map<string, any[]>
  loadingChild: string | null
  expandedRows: Set<string>
  refreshState: "idle" | "busy" | "done"
  refreshSeq: number
  refreshTargetSid?: string
  timelineRequested: Map<string, number>
  timelineLoading: Set<string>
  timelineError: Map<string, string>
  rawBySession: Map<string, RawBundle>
  timelineCache: Map<string, { key: string; timeline: Timeline }>
  modelCache: { generation: number; priceMap: PriceMap } | null
  panelActive: boolean
  panelSessionId?: string
  windowVisible: boolean
  /** Directory whose MCP servers the popover reads. Set by the dashboard render. */
  mcpDirectory?: string
}

export interface DashboardEnv {
  changed: ScriptSignal<[]>
  Sessions: SessionsService
  Server: ServerService
  Toast: ToastService
  Popover: PopoverService
  System: SystemService
  searchEditor: Editor
  state: DashboardState
}

export function createDashboardState(): DashboardState {
  return {
    project: "__all__",
    tick: 0,
    timelineTick: 0,
    refreshMs: 0,
    sessionLimit: 50,
    showSessions: false,
    view: "turns",
    showSpeedChart: true,
    showLatencyChart: true,
    showHitChart: true,
    showTokenChart: true,
    tokenRange: "recent",
    trendRange: "recent",
    byTime: false,
    showTTFT: true,
    showReason: true,
    showTurnMs: false,
    trendHover: null,
    tokenHover: null,
    trendZoom: 1,
    trendStart: 0,
    tokenZoom: 1,
    tokenStart: 0,
    expandedParents: new Set(),
    childrenMap: new Map(),
    loadingChild: null,
    expandedRows: new Set(),
    refreshState: "idle",
    refreshSeq: 0,
    timelineRequested: new Map(),
    timelineLoading: new Set(),
    timelineError: new Map(),
    rawBySession: new Map(),
    timelineCache: new Map(),
    modelCache: null,
    panelActive: false,
    windowVisible: true,
    mcpDirectory: undefined,
  }
}

/** Clears hover and zoom for both chart groups, e.g. after switching session or project. */
export function resetChartView(state: DashboardState) {
  state.trendHover = null
  state.tokenHover = null
  state.trendZoom = 1
  state.trendStart = 0
  state.tokenZoom = 1
  state.tokenStart = 0
}

function completeRefresh(env: DashboardEnv, seq: number) {
  const state = env.state
  if (state.refreshSeq !== seq || state.refreshState !== "busy") return
  state.refreshState = "done"
  env.changed.Fire()
  task.spawn(async () => {
    await task.wait(1.5)
    if (state.refreshSeq === seq && state.refreshState === "done") {
      state.refreshState = "idle"
      env.changed.Fire()
    }
  })
}

export function refreshNow(env: DashboardEnv) {
  const state = env.state
  if (state.refreshState === "busy") return
  state.refreshSeq += 1
  state.refreshState = "busy"
  state.refreshTargetSid = state.selectedID
  state.tick += 1
  state.timelineTick += 1
  env.changed.Fire()
  if (!state.selectedID) completeRefresh(env, state.refreshSeq)
}

export function ensureTimeline(env: DashboardEnv, sid: string, tick: number) {
  const state = env.state
  if (state.timelineRequested.get(sid) === tick) return
  if (state.timelineLoading.has(sid)) return
  state.timelineRequested.set(sid, tick)
  state.timelineLoading.add(sid)
  state.timelineError.delete(sid)
  const seq = state.refreshSeq
  task.spawn(async () => {
    try {
      const existing = state.rawBySession.get(sid)
      const result = await refreshRaw(env.Server, sid, existing)
      if (result.changed) {
        state.rawBySession.set(sid, result.raw)
        // Keep the raw cache bounded; the oldest non-selected session is evicted first.
        if (state.rawBySession.size > 8) {
          for (const key of state.rawBySession.keys()) {
            if (key !== sid) {
              state.rawBySession.delete(key)
              state.timelineCache.delete(key)
              break
            }
          }
        }
      }
    } catch (e: any) {
      state.timelineError.set(sid, e?.message || String(e))
    } finally {
      state.timelineLoading.delete(sid)
      env.changed.Fire()
      if (
        state.refreshState === "busy" &&
        state.refreshTargetSid === sid &&
        tick === state.timelineTick &&
        state.refreshSeq === seq
      ) {
        completeRefresh(env, seq)
      }
    }
  })
}

export function timelineFor(env: DashboardEnv, sid: string, raw: RawBundle, priceGen: number, priceMap: PriceMap) {
  const state = env.state
  const key = `${raw.rev}:${priceGen}`
  const cached = state.timelineCache.get(sid)
  if (cached && cached.key === key) return cached.timeline
  const timeline = buildTimeline(sid, raw, priceMap)
  state.timelineCache.set(sid, { key, timeline })
  return timeline
}

/** Maps a host `Session` (Sessions service) to the subset of the REST session shape the UI reads. */
export function sessionFromHost(session: any): any {
  const usage = session?.usage
  const providerId = session?.usageProviderId || session?.providerId
  const modelId = session?.usageModelId || session?.modelId
  return {
    id: session?.id || "",
    title: session?.title || "(无标题)",
    projectID: session?.projectId || "",
    cost: session?.cost || 0,
    tokens: usage
      ? {
          input: usage.input || 0,
          output: usage.output || 0,
          reasoning: usage.reasoning || 0,
          cache: { read: usage.cacheRead || 0, write: usage.cacheWrite || 0 },
        }
      : { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    model: providerId && modelId ? { providerID: providerId, id: modelId, variant: session?.variant } : undefined,
    outcome: session?.busy ? undefined : "succeeded",
    time: { created: session?.created || 0, updated: session?.updated || 0 },
    location: { directory: session?.directory || "" },
  }
}

export function sessionCacheRate(session: any): number | null {
  const input = session?.tokens?.input || 0
  const cacheRead = session?.tokens?.cache?.read || 0
  const denom = input + cacheRead
  return denom > 0 ? (cacheRead / denom) * 100 : null
}
