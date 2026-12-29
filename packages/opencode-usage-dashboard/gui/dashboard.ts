import ui from "@opencode/ui"
import {
  adjustChartWindow,
  buildTrendRows,
  chartWindow,
  interpolatePositiveSeries,
  maxZoomFactor,
  selectTrendRows,
  trendRowLabel,
  trendRowTitle,
  type ZoomAction,
} from "./charts.ts"
import {
  Card,
  DetailBox,
  KV,
  KVRow,
  SMALL,
  TINY,
  TOKEN_CHART_HEIGHT,
  TREND_CHART_HEIGHT,
  chip,
  readoutItem,
} from "./components.ts"
import {
  parseActive,
  parseMcp,
  parseProjects,
  parseSessions,
  sessionsPath,
  withLocation,
  type ProjectOption,
} from "./data.ts"
import {
  fmtCompact,
  fmtCost,
  fmtDur,
  fmtMs,
  fmtNum,
  fmtPct,
  fmtTime,
  fmtTps,
  lowStepHit,
  modelLabel,
  modelName,
  p95Tps,
  relTime,
} from "./format.ts"
import { buildPriceMap, resolveCost, tokenTotal, type MessageMetric, type PriceMap, type TurnSummary } from "./metrics.ts"
import {
  ensureTimeline,
  refreshNow,
  resetChartView,
  sessionCacheRate,
  sessionFromHost,
  timelineFor,
  type DashboardEnv,
} from "./state.ts"

export type { DashboardEnv, DashboardState } from "./state.ts"
export { createDashboardState } from "./state.ts"

const REFRESH_OPTIONS = [
  { value: "0", label: "手动" },
  { value: "5000", label: "5 秒" },
  { value: "10000", label: "10 秒" },
]

const MCP_LABEL: Record<string, string> = {
  connected: "已连接",
  pending: "连接中",
  disabled: "已禁用",
  failed: "连接失败",
  needs_auth: "需要授权",
  unknown: "未知",
}

const MCP_COLOR: Record<string, SemanticToken> = {
  connected: "status-success",
  pending: "status-warning",
  disabled: "text-faint",
  failed: "status-danger",
  needs_auth: "status-warning",
  unknown: "text-weak",
}

function hasAny(values: (number | null | undefined)[]): boolean {
  for (const value of values) if (value != null && Number.isFinite(value)) return true
  return false
}

function numOrZero(value: number | null | undefined, digits = 2): number {
  if (value == null || !Number.isFinite(value)) return 0
  return Number(value.toFixed(digits))
}

export function renderMcpPopover(env: DashboardEnv, view: View): UiNode {
  const state = env.state
  const directory = state.mcpDirectory || env.Sessions.Routed()?.directory || undefined
  const mcpRes = env.Server.Resource<any>(withLocation("/api/mcp", directory), state.tick)
  const configRes = env.Server.Resource<any>(withLocation("/api/config", directory), state.tick)
  const mcpState = parseMcp(mcpRes.error ? { error: mcpRes.error } : mcpRes.json, configRes.json)
  const loading = mcpRes.status === "loading" && !mcpRes.json && !mcpRes.error
  const total = mcpState.servers.length
  const connected = mcpState.servers.filter((s) => s.status === "connected").length
  const version = [
    mcpRes.generation,
    configRes.generation,
    state.tick,
    directory || "",
    state.refreshState,
    env.changed.Version(),
    loading ? 1 : 0,
    mcpState.error || "",
    mcpState.servers.map((s) => `${s.name}:${s.status}:${s.error || ""}:${s.enabled}`).join(","),
  ].join("|")

  return view.Memo("mcp-popover", version, () => {
    const summaryColor: SemanticToken =
      total === 0 ? "text-faint" : connected === total ? "status-success" : connected === 0 ? "status-danger" : "status-warning"
    const header = ui.row({ w: "full", gap: 6, align: "center", justify: "between" }, [
      ui.row({ gap: 5, align: "center", grow: 1, minW: 0 }, [
        ui.text("MCP 服务器", { size: 12, weight: "semibold", color: "text-strong", noWrap: true }),
        total > 0
          ? ui.row({ gap: 3, align: "center" }, [
              ui.box({ w: 6, h: 6, radius: 3, fill: summaryColor, shrink: false }),
              ui.text(`已连接 ${connected}/${total}`, { size: 10, color: summaryColor, noWrap: true }),
            ])
          : null,
      ]),
      ui.button({
        key: "mcp-pop-refresh",
        text: state.refreshState === "busy" ? "刷新中" : "刷新",
        variant: "neutral",
        disabled: state.refreshState === "busy",
        loading: state.refreshState === "busy",
        onPress: view.Handler(() => refreshNow(env)),
      }),
    ])

    const body: UiNode[] = []
    if (loading) {
      body.push(
        ui.row({ w: "full", gap: 8, align: "center", py: 6 }, [
          ui.loader({ size: 14 }),
          ui.text("正在读取 MCP 状态…", SMALL),
        ]),
      )
    } else if (mcpState.error) {
      // 错误显示在卡片头部下方，列表区留空
    } else if (total === 0) {
      body.push(ui.text("未配置 MCP 服务器", SMALL))
    } else {
      for (const s of mcpState.servers) {
        const color = MCP_COLOR[s.status] || "text-weak"
        const details: string[] = []
        if (s.type) details.push(s.type)
        if (s.command?.length) details.push(s.command.join(" "))
        if (s.url) details.push(s.url)
        if (s.enabled === false && s.status !== "disabled") details.push("已禁用")
        body.push(
          ui.col({ key: `mcp-${s.name}`, w: "full", gap: 1, py: 2 }, [
            ui.row({ w: "full", gap: 5, align: "center" }, [
              ui.box({ w: 6, h: 6, radius: 3, fill: color, shrink: false }),
              ui.text(s.name, { size: 12, weight: "semibold", grow: 1, truncate: true, minW: 0 }),
              ui.text(MCP_LABEL[s.status] || s.status, { size: 10, color, noWrap: true }),
            ]),
            details.length > 0
              ? ui.text(details.join(" · "), { size: 10, color: "text-weak", wrap: true, w: "full" })
              : null,
            s.error ? ui.text(s.error, { size: 10, color: "status-danger", wrap: true, w: "full" }) : null,
          ]),
        )
      }
    }

    return ui.col(
      {
        key: "mcp-popover-card",
        w: 300,
        pad: 12,
        gap: 8,
        radius: 10,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        shadow: "floating",
      },
      [
        header,
        ui.text(directory || "未选择目录", {
          size: 10,
          color: "text-faint",
          truncate: true,
          help: directory || undefined,
          w: "full",
        }),
        mcpState.error
          ? ui.text(`获取失败：${mcpState.error}`, { size: 10, color: "status-danger", wrap: true, w: "full" })
          : null,
        ui.divider({ w: "full" }),
        ui.col({ key: "mcp-popover-list", w: "full", gap: 6, maxH: 360, scrollY: true, pr: 2 }, body),
      ],
    )
  }) as UiNode
}

export function renderDashboard(env: DashboardEnv, view: View, props: PanelProps): UiNode {
  const state = env.state
  const Server = env.Server
  state.panelActive = props.active
  state.panelSessionId = props.sessionId

  if (props.sessionId && props.sessionId !== state.lastRoutedID) {
    state.lastRoutedID = props.sessionId
    state.selectedID = props.sessionId
    state.expandedRows = new Set()
  }

  const project = state.project
  const projectFilter = project && project !== "__all__" ? project : undefined
  const tick = state.tick

  const projectsRes = Server.Resource<any>("/api/project", tick)
  const rootsPath = sessionsPath({
    limit: state.sessionLimit,
    order: "desc",
    parentID: "null",
    project: projectFilter,
  })
  const allPath = sessionsPath({ limit: 300, order: "desc", project: projectFilter })
  const rootsRes = Server.Resource<any>(rootsPath, tick)
  const allRes = Server.Resource<any>(allPath, tick)
  const activeRes = Server.Resource<any>("/api/session/active", tick)

  const projects = parseProjects(projectsRes.json)
  const rootList = parseSessions(rootsRes.json)
  const allList = parseSessions(allRes.json)
  const activeIDs = parseActive(activeRes.json)

  const projectsById = new Map<string, ProjectOption>(projects.map((p) => [p.id, p]))
  const projectNames = new Map(projects.map((p) => [p.id, p.name]))
  const displayProject = (id: string | undefined) => {
    if (!id) return "—"
    return projectNames.get(id) || id.slice(0, 8)
  }

  const counts: Record<string, number> = {}
  for (const s of allList) {
    if (s?.parentID) counts[s.parentID] = (counts[s.parentID] || 0) + 1
  }

  const sessionMap = new Map<string, any>()
  for (const s of allList) if (s?.id) sessionMap.set(s.id, s)
  for (const s of rootList) if (s?.id) sessionMap.set(s.id, s)
  for (const list of state.childrenMap.values()) for (const s of list) if (s?.id) sessionMap.set(s.id, s)

  const routed = env.Sessions.Routed()
  const routedID = routed?.id || props.sessionId || undefined

  if (rootList.length > 0 && rootsRes.json) {
    const current = state.selectedID
    const valid = current && (sessionMap.has(current) || current === routedID)
    if (!valid) {
      const target = rootList.find((s) => s.id === routedID) || rootList[0]
      if (target) state.selectedID = target.id
    }
  }

  const selectedID = state.selectedID
  let selectedSession: any = selectedID ? sessionMap.get(selectedID) : undefined
  if (!selectedSession && selectedID && routedID === selectedID) {
    const hostSession = env.Sessions.Get(selectedID)
    if (hostSession) selectedSession = sessionFromHost(hostSession)
  }
  if (!selectedSession && selectedID) {
    selectedSession = sessionFromHost(
      env.Sessions.Get(selectedID) || {
        id: selectedID,
        title: "当前会话",
        directory: routed?.directory || props.directory,
        updated: Date.now(),
      },
    )
  }

  const modelRes = Server.Resource<any>("/api/model", `${Math.floor(Date.now() / 300000)}:${tick}`)
  let priceMap: PriceMap
  if (state.modelCache && state.modelCache.generation === modelRes.generation) {
    priceMap = state.modelCache.priceMap
  } else {
    priceMap = buildPriceMap(modelRes.json?.data || modelRes.json || [])
    state.modelCache = { generation: modelRes.generation, priceMap }
  }

  let mcpDirectory: string | undefined
  if (selectedSession?.location?.directory) mcpDirectory = selectedSession.location.directory
  else if (project !== "__all__") mcpDirectory = projectsById.get(project)?.canonical
  if (!mcpDirectory) mcpDirectory = routed?.directory || props.directory

  const mcpPath = withLocation("/api/mcp", mcpDirectory)
  const configPath = withLocation("/api/config", mcpDirectory)
  const mcpRes = Server.Resource<any>(mcpPath, tick)
  const configRes = Server.Resource<any>(configPath, tick)
  const mcpJson = mcpRes.error ? { error: mcpRes.error } : mcpRes.json
  const mcpState = parseMcp(mcpJson, configRes.json)
  state.mcpDirectory = mcpDirectory

  if (selectedID) ensureTimeline(env, selectedID, state.timelineTick)
  const raw = selectedID ? state.rawBySession.get(selectedID) : undefined
  const timeline = raw && selectedID ? timelineFor(env, selectedID, raw, modelRes.generation, priceMap) : undefined
  const timelineLoading = selectedID ? state.timelineLoading.has(selectedID) : false
  const timelineError = selectedID ? state.timelineError.get(selectedID) : undefined
  const search = env.searchEditor.Text().trim().toLowerCase()

  // Plugin JS runs in UTC; convert timestamps with the host's local UTC offset (seconds east of UTC).
  const offsetCache = new Map<number, number>()
  const utcOffsetSeconds = (ms: number | null | undefined): number => {
    if (!ms) return 0
    const cached = offsetCache.get(ms)
    if (cached != null) return cached
    let offset = 0
    try {
      const value = env.System?.UtcOffset(ms)
      if (typeof value === "number" && Number.isFinite(value)) offset = value
    } catch {}
    offsetCache.set(ms, offset)
    return offset
  }
  const localTime = (ms: number | null | undefined) => fmtTime(ms, utcOffsetSeconds(ms))

  const version = [
    "ud3",
    env.changed.Version(),
    env.searchEditor.Version(),
    props.width,
    props.height,
    props.active ? 1 : 0,
    props.placement,
    state.selectedID || "",
    state.tick,
    state.timelineTick,
    state.refreshState,
    state.refreshSeq,
    state.refreshTargetSid || "",
    state.project,
    state.sessionLimit,
    state.showSessions ? 1 : 0,
    state.view,
    state.showSpeedChart ? 1 : 0,
    state.showLatencyChart ? 1 : 0,
    state.showHitChart ? 1 : 0,
    state.showTokenChart ? 1 : 0,
    state.tokenRange,
    state.trendRange,
    state.byTime ? 1 : 0,
    state.showTTFT ? 1 : 0,
    state.showReason ? 1 : 0,
    state.showTurnMs ? 1 : 0,
    state.trendHover ?? "",
    state.tokenHover ?? "",
    state.trendZoom,
    state.trendStart,
    state.tokenZoom,
    state.tokenStart,
    utcOffsetSeconds(Date.now()),
    state.expandedParents.size,
    state.expandedRows.size,
    state.childrenMap.size,
    state.loadingChild || "",
    projectsRes.generation,
    rootsRes.generation,
    allRes.generation,
    activeRes.generation,
    modelRes.generation,
    mcpRes.generation,
    configRes.generation,
    raw?.rev ?? 0,
    state.timelineLoading.size,
    timeline ? `${timeline.summary.steps}:${timeline.turns.length}` : "",
  ].join("|")

  return view.Memo("usage-dashboard-root", version, () => {
    const handlers = {
      selectSession: (id: string) => {
        state.selectedID = id
        state.expandedRows = new Set()
        resetChartView(state)
        env.changed.Fire()
      },
      changeProject: (value: string) => {
        state.project = value || "__all__"
        state.sessionLimit = 50
        state.childrenMap = new Map()
        state.expandedParents = new Set()
        state.selectedID = undefined
        resetChartView(state)
        env.changed.Fire()
      },
      toggleRow: (key: string) => {
        const next = new Set(state.expandedRows)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        state.expandedRows = next
        env.changed.Fire()
      },
      toggleSessions: () => {
        state.showSessions = !state.showSessions
        env.changed.Fire()
      },
      refresh: () => refreshNow(env),
      locateActive: () => {
        void (async () => {
          try {
            const [activeRes, pageRes] = await Promise.all([
              Server.RequestAsync<any>("GET", "/api/session/active"),
              Server.RequestAsync<any>("GET", sessionsPath({ limit: 50, order: "desc", parentID: "null" })),
            ])
            const ids = parseActive(activeRes.json)
            const page = parseSessions(pageRes.json)
            const target = page.find((s) => ids.has(s.id)) || page[0]
            if (!target) {
              env.Toast.Show({ title: "没有找到会话" })
              return
            }
            state.project = "__all__"
            state.childrenMap = new Map()
            state.expandedParents = new Set()
            state.selectedID = target.id
            state.tick += 1
            env.changed.Fire()
          } catch (e: any) {
            env.Toast.Show({ variant: "error", title: "定位失败", description: e?.message || String(e) })
          }
        })()
      },
      toggleParent: (sessionId: string) => {
        void (async () => {
          const next = new Set(state.expandedParents)
          if (next.has(sessionId)) {
            next.delete(sessionId)
            state.expandedParents = next
            env.changed.Fire()
            return
          }
          next.add(sessionId)
          state.expandedParents = next
          env.changed.Fire()
          if (state.childrenMap.has(sessionId)) return
          state.loadingChild = sessionId
          env.changed.Fire()
          try {
            const res = await Server.RequestAsync<any>(
              "GET",
              sessionsPath({
                parentID: sessionId,
                limit: 50,
                order: "desc",
                project: projectFilter,
              }),
            )
            if (!res.ok) throw new Error(res.error || `HTTP ${res.status}`)
            const list = parseSessions(res.json)
            const map = new Map(state.childrenMap)
            map.set(sessionId, list)
            state.childrenMap = map
          } catch (e: any) {
            env.Toast.Show({ variant: "error", title: "加载子会话失败", description: e?.message || String(e) })
          } finally {
            state.loadingChild = null
            env.changed.Fire()
          }
        })()
      },
      mcpToggle: () => {
        env.Popover.Toggle({
          id: "mcp",
          anchorKey: "mcp-btn",
          triggerKey: "mcp-btn",
          side: "bottom",
          align: "end",
        })
      },
    }

    const h = (fn: UiHandler): UiHandler => view.Handler(fn)

    const adjustZoom = (target: "trend" | "token", total: number, action: ZoomAction) => {
      const zoom = target === "trend" ? state.trendZoom : state.tokenZoom
      const start = target === "trend" ? state.trendStart : state.tokenStart
      const next = adjustChartWindow(total, zoom, start, action)
      if (target === "trend") {
        state.trendZoom = next.zoom
        state.trendStart = next.start
        state.trendHover = null
      } else {
        state.tokenZoom = next.zoom
        state.tokenStart = next.start
        state.tokenHover = null
      }
      env.changed.Fire()
    }

    const zoomControls = (
      target: "trend" | "token",
      total: number,
      win: ReturnType<typeof chartWindow>,
    ): UiNode => {
      const canIn = total > 2 && win.factor < maxZoomFactor(total)
      const canOut = win.factor > 1
      const canLeft = win.start > 0
      const canRight = win.end < total
      return ui.row({ w: "full", gap: 4, align: "center", wrap: true, px: 4 }, [
        ui.text("横轴", TINY),
        ui.iconButton({
          key: `ud-${target}-pan-left`,
          icon: "chevron-left",
          label: "向左平移",
          variant: "ghost",
          disabled: !canLeft,
          onPress: h(() => adjustZoom(target, total, "left")),
        }),
        ui.text(total > 0 ? `${win.start + 1}-${win.end} / ${total}` : "0 / 0", {
          size: 10,
          color: "text-weak",
          tabular: true,
          noWrap: true,
        }),
        ui.iconButton({
          key: `ud-${target}-pan-right`,
          icon: "chevron-right",
          label: "向右平移",
          variant: "ghost",
          disabled: !canRight,
          onPress: h(() => adjustZoom(target, total, "right")),
        }),
        ui.button({
          key: `ud-${target}-zoom-in`,
          text: "放大",
          variant: "ghost",
          disabled: !canIn,
          onPress: h(() => adjustZoom(target, total, "in")),
        }),
        ui.button({
          key: `ud-${target}-zoom-out`,
          text: "缩小",
          variant: "ghost",
          disabled: !canOut,
          onPress: h(() => adjustZoom(target, total, "out")),
        }),
        ui.button({
          key: `ud-${target}-zoom-reset`,
          text: "重置",
          variant: "ghost",
          disabled: !canOut && !canLeft && !canRight,
          onPress: h(() => adjustZoom(target, total, "reset")),
        }),
      ])
    }

    const filteredRoots = search
      ? rootList.filter(
          (s) =>
            String(s.title || "").toLowerCase().includes(search) ||
            displayProject(s.projectID).toLowerCase().includes(search) ||
            modelName(s.model).toLowerCase().includes(search),
        )
      : rootList

    const isRunning = (s: any) => {
      if (!s) return false
      return activeIDs.has(s.id) || (s.outcome !== "succeeded" && Date.now() - (s.time?.updated || 0) < 5 * 60 * 1000)
    }

    const sessionCost = (s: any) => fmtCost(resolveCost(s?.cost, s?.tokens, s?.model, priceMap))

    const projectOptions = [
      { value: "__all__", label: "全部项目" },
      ...projects.map((p) => ({ value: p.id, label: p.name })),
    ]
    const projectValue = projectOptions.some((o) => o.value === state.project) ? state.project : "__all__"

    const mcpLoadingNow = mcpRes.status === "loading" && !mcpRes.json && !mcpRes.error
    const mcpConnected = mcpState.servers.filter((s) => s.status === "connected").length
    const mcpTotal = mcpState.servers.length
    const mcpLabel = mcpLoadingNow
      ? "MCP …"
      : mcpState.error
        ? "MCP !"
        : mcpTotal > 0
          ? `MCP ${mcpConnected}/${mcpTotal}`
          : "MCP —"
    const mcpTone: SemanticToken = mcpLoadingNow
      ? "text-faint"
      : mcpState.error
        ? "status-danger"
        : mcpTotal === 0
          ? "text-faint"
          : mcpConnected === mcpTotal
            ? "status-success"
            : mcpConnected === 0
              ? "status-danger"
              : "status-warning"

    // ---------- header + toolbar ----------
    const header: UiNode = ui.col({ w: "full", gap: 5 }, [
      ui.row({ w: "full", gap: 6, align: "center" }, [
        ui.text(selectedSession?.title || "用量看板", {
          size: 14,
          weight: "semibold",
          color: "text-strong",
          grow: 1,
          minW: 0,
          truncate: true,
          help: selectedSession?.title || "用量看板",
        }),
        selectedSession && isRunning(selectedSession)
          ? ui.box({ w: 7, h: 7, radius: 3.5, fill: "status-success", shrink: false, help: "运行中" })
          : null,
        selectedSession
          ? ui.badge({ text: displayProject(selectedSession.projectID), variant: "neutral", shrink: false })
          : null,
      ]),
      ui.row({ w: "full", gap: 5, align: "center", wrap: true }, [
        ui.text("模型", TINY),
        ui.text(modelLabel(selectedSession?.model), { size: 11, color: "text-muted", noWrap: true }),
        ui.text("·", TINY),
        ui.text(`${timeline?.turns.length ?? 0} 轮`, SMALL),
        ui.text("·", TINY),
        ui.text(`${timeline?.summary.steps ?? 0} 步`, SMALL),
        selectedSession?.time?.updated
          ? ui.text(`· ${localTime(selectedSession.time.updated)}`, SMALL)
          : null,
      ]),
      ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
        ui.select({
          key: "ud-project",
          label: "项目",
          value: projectValue,
          options: projectOptions,
          grow: 1,
          minW: 125,
          onChange: h((event) => handlers.changeProject(event.value || "__all__")),
        }),
        ui.select({
          key: "ud-refresh-interval",
          label: "刷新间隔",
          value: String(state.refreshMs),
          options: REFRESH_OPTIONS,
          w: 86,
          shrink: false,
          onChange: h((event) => {
            state.refreshMs = Number(event.value || 0)
            env.changed.Fire()
          }),
        }),
        ui.button({
          key: "ud-refresh",
          text: state.refreshState === "busy" ? "刷新中" : state.refreshState === "done" ? "已刷新" : "刷新",
          variant: state.refreshState === "done" ? "primary" : "neutral",
          disabled: state.refreshState === "busy",
          loading: state.refreshState === "busy",
          minW: 64,
          onPress: h(handlers.refresh),
        }),
        ui.button({
          key: "ud-active",
          text: "活跃",
          variant: "neutral",
          onPress: h(handlers.locateActive),
        }),
        ui.row(
          {
            key: "mcp-btn",
            role: "button",
            label: mcpLabel,
            h: 28,
            px: 11,
            gap: 6,
            radius: 6,
            border: "border-weak",
            borderWidth: 1,
            align: "center",
            hover: "surface-hover",
            press: "surface-press",
            onPress: h(handlers.mcpToggle),
          },
          [
            ui.box({ w: 6, h: 6, radius: 3, fill: mcpTone, shrink: false }),
            ui.icon("mcp", { size: 14, color: "icon-weak" }),
            ui.text(mcpLabel, { size: 12, color: "text-base", weight: "medium", noWrap: true }),
            ui.icon("chevron-down", { size: 12, color: "icon-weak" }),
          ],
        ),
      ]),
    ])

    // ---------- sessions section ----------
    const sessionRows: any[] = []
    for (const root of filteredRoots) {
      sessionRows.push({ kind: "session", key: "s-" + root.id, session: root, child: false, count: counts[root.id] || 0 })
      if (state.expandedParents.has(root.id)) {
        if (state.loadingChild === root.id) {
          sessionRows.push({ kind: "loading", key: "l-" + root.id })
        } else {
          const children = state.childrenMap.get(root.id) || []
          if (children.length === 0) sessionRows.push({ kind: "empty", key: "e-" + root.id })
          else
            for (const child of children) {
              sessionRows.push({
                kind: "session",
                key: "s-" + child.id,
                session: child,
                child: true,
                count: counts[child.id] || 0,
              })
            }
        }
      }
    }

    const renderSessionRow = (row: any): UiNode => {
      if (row.kind === "loading") {
        return ui.row({ key: row.key, w: "full", pl: 26, py: 4, gap: 6, align: "center" }, [
          ui.loader({ size: 11 }),
          ui.text("加载子会话…", TINY),
        ])
      }
      if (row.kind === "empty") {
        return ui.row({ key: row.key, w: "full", pl: 26, py: 4 }, [ui.text("（无子会话）", TINY)])
      }
      const s = row.session
      const selected = state.selectedID === s.id
      const hasChildren = !row.child && row.count > 0
      const expanded = state.expandedParents.has(s.id)
      const main: UiNode = ui.row(
        {
          key: row.key + "-main",
          role: "button",
          label: s.title || s.id,
          grow: 1,
          minW: 0,
          gap: 2,
          px: 5,
          py: 4,
          radius: 5,
          align: "start",
          fill: selected ? "surface-selected" : undefined,
          hover: "surface-hover",
          onPress: h(() => handlers.selectSession(s.id)),
        },
        [
          ui.col({ grow: 1, minW: 0, gap: 1 }, [
            ui.row({ w: "full", gap: 4, align: "center" }, [
              isRunning(s) ? ui.box({ w: 6, h: 6, radius: 3, fill: "status-success", shrink: false }) : null,
              ui.text(s.title || "(无标题)", {
                size: 12,
                color: "text-base",
                weight: selected ? "medium" : "regular",
                truncate: true,
                grow: 1,
                minW: 0,
              }),
            ]),
            ui.row({ w: "full", gap: 4, align: "center", wrap: true }, [
              state.project === "__all__" && displayProject(s.projectID) !== "—"
                ? ui.badge({ text: displayProject(s.projectID), variant: "neutral" })
                : null,
              !row.child && row.count > 0
                ? ui.badge({ text: `${row.count} 子`, variant: "subtle" })
                : null,
              ui.text(modelName(s.model), TINY),
              ui.text(`${fmtCompact(tokenTotal(s.tokens))} tok`, TINY),
              ui.text(`命中 ${fmtPct(sessionCacheRate(s))}`, TINY),
              ui.text(sessionCost(s), TINY),
              ui.text(relTime(s.time?.updated), TINY),
            ]),
          ]),
        ],
      )
      if (row.child) {
        return ui.row({ key: row.key, w: "full", pl: 22, gap: 0, align: "start" }, [main])
      }
      return ui.row({ key: row.key, w: "full", gap: 2, align: "start" }, [
        hasChildren
          ? ui.iconButton({
              key: row.key + "-expand",
              icon: expanded ? "chevron-down" : "chevron-right",
              variant: "ghost",
              label: expanded ? "收起子会话" : "展开子会话",
              shrink: false,
              onPress: h(() => handlers.toggleParent(s.id)),
            })
          : ui.box({ w: 28, h: 28, shrink: false }),
        main,
      ])
    }

    const sessionList =
      sessionRows.length === 0
        ? ui.text(rootsRes.status === "loading" && !rootsRes.json ? "加载会话…" : "没有匹配的会话", {
            size: 11,
            color: "text-faint",
            py: 8,
            textAlign: "center",
            w: "full",
          })
        : ui.virtualList({
            key: "ud-session-list",
            w: "full",
            count: sessionRows.length,
            estimatedRowHeight: 44,
            gap: 1,
            version,
            rowKey: (index) => sessionRows[index]?.key || String(index),
            renderRow: (index) => renderSessionRow(sessionRows[index]),
          })

    const sessionsSection: UiNode = ui.col(
      {
        w: "full",
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 8,
        gap: 0,
      },
      [
        ui.row(
          {
            key: "ud-sessions-head",
            w: "full",
            role: "button",
            label: state.showSessions ? "收起会话列表" : "展开会话列表",
            h: 32,
            px: 9,
            gap: 6,
            align: "center",
            hover: "surface-hover",
            onPress: h(handlers.toggleSessions),
          },
          [
            ui.icon("sessions-stack", { size: 14, color: "icon-weak" }),
            ui.text(`会话 · ${filteredRoots.length}`, { size: 12, weight: "semibold", color: "text-base", grow: 1 }),
            ui.icon(state.showSessions ? "chevron-down" : "chevron-right", { size: 13, color: "icon-weak" }),
          ],
        ),
        state.showSessions
          ? ui.col({ w: "full", gap: 6, pad: 7, pt: 0 }, [
              ui.field({
                key: "ud-search",
                editor: env.searchEditor,
                placeholder: "按标题 / 项目过滤",
                size: "small",
                icon: "magnifying-glass",
                label: "搜索会话",
                clearable: env.searchEditor.Text().length > 0,
                w: "full",
              }),
              rootsRes.error && !rootsRes.json
                ? ui.text(`加载会话失败：${rootsRes.error}`, { size: 11, color: "status-danger", wrap: true })
                : null,
              sessionList,
              !search && rootList.length >= state.sessionLimit && state.sessionLimit < 200
                ? ui.button({
                    key: "ud-load-more",
                    text: `加载更多（已显示 ${rootList.length}）`,
                    variant: "ghost",
                    onPress: h(() => {
                      state.sessionLimit = Math.min(state.sessionLimit + 50, 200)
                      env.changed.Fire()
                    }),
                  })
                : null,
            ])
          : null,
      ],
    )

    // ---------- content ----------
    const content: UiNode[] = [sessionsSection]

    if (!selectedID && !timeline) {
      content.push(
        ui.col({ w: "full", pad: 18, center: true, gap: 4 }, [
          ui.text("请选择一个会话查看用量", { size: 12, color: "text-weak" }),
          ui.text("展开上方会话列表，或直接使用当前打开的会话", TINY),
        ]),
      )
    } else if (!timeline && timelineLoading) {
      content.push(ui.row({ w: "full", pad: 20, center: true, gap: 8, align: "center" }, [ui.loader({ size: 16 }), ui.text("正在加载会话指标…", SMALL)]))
    } else if (!timeline && timelineError) {
      content.push(
        ui.col(
          { w: "full", pad: 12, gap: 6, radius: 8, fill: "status-danger-bg", border: "border-weak", borderWidth: 1 },
          [
            ui.text("加载会话指标失败", { size: 12, weight: "semibold", color: "status-danger-strong" }),
            ui.text(timelineError, { size: 11, color: "status-danger", wrap: true, w: "full" }),
            ui.button({
              key: "ud-retry",
              text: "重试",
              variant: "neutral",
              onPress: h(() => {
                state.timelineRequested.delete(selectedID || "")
                state.tick += 1
                state.timelineTick += 1
                env.changed.Fire()
              }),
            }),
          ],
        ),
      )
    } else if (!timeline) {
      content.push(ui.text("暂无数据", { size: 12, color: "text-faint", py: 18, textAlign: "center", w: "full" }))
    } else {
      if (timelineError) {
        content.push(
          ui.row({ w: "full", px: 9, py: 6, gap: 8, radius: 6, fill: "status-danger-bg", align: "center" }, [
            ui.text(`刷新失败：${timelineError}`, { size: 11, color: "status-danger", grow: 1, shrink: true, wrap: true }),
            ui.button({
              key: "ud-retry-inline",
              text: "重试",
              variant: "neutral",
              onPress: h(() => handlers.refresh()),
            }),
          ]),
        )
      }

      const summary = timeline.summary
      const p95 = p95Tps(timeline.items)
      const cards: UiNode[] = [
        Card({
          k: "总 Tokens",
          v: fmtCompact(summary.tokens.total),
          value: summary.tokens.total,
          metric: true,
          s: `${fmtCompact(summary.tokens.input)} in / ${fmtCompact(summary.tokens.output + summary.tokens.reasoning)} out+think`,
        }),
        Card({
          k: "缓存命中率",
          v: fmtPct(summary.cacheHitRate),
          value: summary.cacheHitRate ?? 0,
          metric: summary.cacheHitRate != null,
          s: `命中读 ${fmtCompact(summary.tokens.cacheRead)} · 未命中 ${fmtCompact(summary.tokens.input)}`,
        }),
        Card({
          k: "成本",
          v: fmtCost(summary.cost),
          value: summary.cost,
          metric: true,
          s: "会话累计",
        }),
        Card({
          k: "生成速率",
          v: `${fmtTps(summary.tps)} tok/s`,
          value: summary.tps ?? 0,
          metric: summary.tps != null,
          s: `P95 ${fmtTps(p95)} tok/s`,
        }),
        Card({
          k: "TTFT P95",
          v: fmtMs(summary.ttftMs.p95),
          value: summary.ttftMs.p95 ?? 0,
          metric: summary.ttftMs.p95 != null,
          s: `中位 ${fmtMs(summary.ttftMs.p50)} · 平均 ${fmtMs(summary.ttftMs.avg)}`,
        }),
        Card({
          k: "思考速率",
          v: `${fmtTps(summary.reasonTps)} tok/s`,
          value: summary.reasonTps ?? 0,
          metric: summary.reasonTps != null,
          s: `${fmtCompact(summary.tokens.reasoning)} think`,
        }),
      ]
      const cardWidth = props.width >= 360 ? 3 : 2
      content.push(ui.box({ w: "full", cols: cardWidth, gap: 6 }, cards))

      // Shared trend rows for all trend charts
      const allChartRows = buildTrendRows(timeline, state.view)
      const chartRows = selectTrendRows(allChartRows, state.trendRange)
      const labels = chartRows.map((row, index) =>
        trendRowLabel(row, index, state.byTime, state.view, utcOffsetSeconds(row.time)),
      )
      const isTurns = state.view === "turns"
      const lowHitCount = chartRows.filter((d) => d.lowHit).length
      const trendWin = chartWindow(chartRows.length, state.trendZoom, state.trendStart)
      const visibleRows = chartRows.slice(trendWin.start, trendWin.end)
      const visibleLabels = labels.slice(trendWin.start, trendWin.end)

      const speedSeries: UiChartSeries[] = []
      if (hasAny(visibleRows.map((d) => d.tps))) {
        speedSeries.push({
          name: isTurns ? "本轮生成速率 tok/s" : "生成速率 tok/s",
          values: visibleRows.map((d) => numOrZero(d.tps)),
          color: "status-info",
        })
      }
      if (state.showReason && hasAny(visibleRows.map((d) => d.reasonTps))) {
        speedSeries.push({
          name: "思考速率 tok/s",
          // Interpolate rows without reasoning so the curve connects across them instead of dropping to 0.
          values: interpolatePositiveSeries(visibleRows.map((d) => d.reasonTps)),
          color: "status-warning",
        })
      }

      const latencySeries: UiChartSeries[] = []
      if (state.showTTFT && hasAny(visibleRows.map((d) => d.ttftMs))) {
        latencySeries.push({
          name: "TTFT 秒",
          values: visibleRows.map((d) => (d.ttftMs == null ? 0 : numOrZero(d.ttftMs / 1000))),
          color: "status-success",
        })
      }
      if (state.showTurnMs && isTurns && hasAny(visibleRows.map((d) => d.durationMs))) {
        latencySeries.push({
          name: "本轮耗时 秒",
          values: visibleRows.map((d) => (d.durationMs == null ? 0 : numOrZero(d.durationMs / 1000))),
          color: "status-warning",
        })
      }

      const hitSeries: UiChartSeries[] = []
      if (hasAny(visibleRows.map((d) => d.cacheHitRate))) {
        hitSeries.push({
          name: "缓存命中率 %",
          values: visibleRows.map((d) => numOrZero(d.cacheHitRate)),
          color: "accent",
        })
      }

      const hoveredTrendIndex =
        state.trendHover != null && state.trendHover >= trendWin.start && state.trendHover < trendWin.end
          ? state.trendHover - trendWin.start
          : null
      const trendHoverHandler = h((event) => {
        const local = typeof event.index === "number" && event.index >= 0 && event.index < visibleRows.length ? event.index : null
        const next = local == null ? null : trendWin.start + local
        if (state.trendHover === next) return
        state.trendHover = next
        env.changed.Fire()
      })

      const compactTrendChart = (
        key: string,
        series: UiChartSeries[],
        emptyText: string,
        range?: number[],
      ): UiNode =>
        series.length === 0
          ? ui.text(emptyText, {
              key: `${key}-empty`,
              size: 11,
              color: "text-faint",
              py: 28,
              textAlign: "center",
              w: "full",
            })
          : ui.chart({
              key,
              kind: "line",
              labels: visibleLabels,
              series,
              range,
              hoveredIndex: hoveredTrendIndex ?? undefined,
              onHover: trendHoverHandler,
              height: TREND_CHART_HEIGHT,
              w: "full",
            })

      const trendBlock = (key: string, caption: string, toggles: (UiNode | null)[], chart: UiNode): UiNode =>
        ui.col({ key, w: "full", gap: 2 }, [
          ui.row({ w: "full", px: 4, gap: 6, align: "center", wrap: true }, [
            ui.text(caption, { size: 10, color: "text-weak", weight: "medium", noWrap: true }),
            ...toggles.filter((x): x is UiNode => x != null),
          ]),
          chart,
        ])

      const speedBlock = trendBlock(
        "ud-speed-block",
        "速度（tok/s）",
        [
          chip("思考", state.showReason, "ud-tg-reason", h, () => {
            state.showReason = !state.showReason
            env.changed.Fire()
          }),
        ],
        compactTrendChart("ud-speed-chart", speedSeries, "暂无可绘制的速度数据"),
      )
      const latencyBlock = trendBlock(
        "ud-latency-block",
        "延迟（秒）",
        [
          chip("TTFT", state.showTTFT, "ud-tg-ttft", h, () => {
            state.showTTFT = !state.showTTFT
            env.changed.Fire()
          }),
          isTurns
            ? chip("耗时", state.showTurnMs, "ud-tg-ms", h, () => {
                state.showTurnMs = !state.showTurnMs
                env.changed.Fire()
              })
            : null,
        ],
        compactTrendChart("ud-latency-chart", latencySeries, "暂无可绘制的延迟数据"),
      )
      const hitBlock = trendBlock(
        "ud-hit-block",
        "缓存命中率（%）",
        [],
        compactTrendChart("ud-hit-chart", hitSeries, "暂无可绘制的命中率数据", [0, 100]),
      )

      const visibleTrendBlocks: UiNode[] = []
      if (state.showSpeedChart) visibleTrendBlocks.push(speedBlock)
      if (state.showLatencyChart) visibleTrendBlocks.push(latencyBlock)
      if (state.showHitChart) visibleTrendBlocks.push(hitBlock)
      const hasVisibleTrendChart = visibleTrendBlocks.length > 0

      const hoveredTrend =
        state.trendHover != null && state.trendHover >= 0 && state.trendHover < chartRows.length
          ? chartRows[state.trendHover]
          : null
      const trendReadout: UiNode = hoveredTrend
        ? ui.row(
            {
              key: "ud-trend-readout",
              w: "full",
              px: 6,
              py: 5,
              gap: 10,
              wrap: true,
              align: "center",
              radius: 5,
              fill: "surface-2",
            },
            [
              ui.text(trendRowTitle(hoveredTrend, state.trendHover ?? 0, state.view), {
                size: 11,
                color: "text-base",
                weight: "semibold",
                noWrap: true,
                tabular: true,
              }),
              readoutItem("时间", localTime(hoveredTrend.time)),
              readoutItem("生成速率", `${fmtTps(hoveredTrend.tps)} tok/s`, "status-info"),
              readoutItem("思考速率", `${fmtTps(hoveredTrend.reasonTps)} tok/s`, "status-warning"),
              readoutItem("TTFT", fmtDur(hoveredTrend.ttftMs), "status-success"),
              readoutItem(isTurns ? "本轮耗时" : "生成窗口", fmtDur(hoveredTrend.durationMs)),
              readoutItem("命中率", fmtPct(hoveredTrend.cacheHitRate)),
              readoutItem("成本", fmtCost(hoveredTrend.cost)),
              readoutItem(
                "Tokens",
                `${fmtCompact(hoveredTrend.tokens.total)}（in ${fmtCompact(hoveredTrend.tokens.input)} / out ${fmtCompact(
                  hoveredTrend.tokens.output,
                )} / think ${fmtCompact(hoveredTrend.tokens.reasoning)}）`,
              ),
              hoveredTrend.lowHit
                ? readoutItem(
                    "低命中",
                    `第${hoveredTrend.lowHit.seq}步 ${fmtPct(hoveredTrend.lowHit.cacheHitRate)}`,
                    "status-danger",
                  )
                : null,
              !isTurns && hoveredTrend.model ? readoutItem("模型", modelName(hoveredTrend.model)) : null,
            ].filter((x): x is UiNode => x != null),
          )
        : ui.text("悬停任一趋势图查看该点实际数值", { size: 10, color: "text-faint", px: 4, py: 3, w: "full" })

      content.push(
        ui.col({ w: "full", fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8, gap: 0 }, [
          ui.row({ w: "full", px: 10, py: 8, gap: 6, align: "center", justify: "between", wrap: true }, [
            ui.text("性能趋势", { size: 12, weight: "semibold", color: "text-base" }),
            ui.row({ gap: 6, align: "center", wrap: true }, [
              ui.segmented({
                key: "ud-view-tabs",
                items: [
                  { id: "turns", label: "按轮次" },
                  { id: "messages", label: "按消息" },
                ],
                value: state.view,
                onChange: h((event) => {
                  if (event.value === "turns" || event.value === "messages") {
                    state.view = event.value
                    state.trendHover = null
                    state.trendZoom = 1
                    state.trendStart = 0
                    state.expandedRows = new Set()
                    env.changed.Fire()
                  }
                }),
              }),
              ui.segmented({
                key: "ud-trend-range",
                items: [
                  { id: "recent", label: "最近100条" },
                  { id: "all", label: "全部" },
                ],
                value: state.trendRange,
                onChange: h((event) => {
                  if (event.value === "recent" || event.value === "all") {
                    state.trendRange = event.value
                    state.trendHover = null
                    state.trendZoom = 1
                    state.trendStart = 0
                    env.changed.Fire()
                  }
                }),
              }),
            ]),
          ]),
          ui.divider({ w: "full" }),
          ui.row({ w: "full", px: 10, py: 7, gap: 8, align: "center", wrap: true }, [
            ui.text("图表", TINY),
            ui.checkbox({
              key: "ud-chart-speed",
              text: "速度",
              checked: state.showSpeedChart,
              onChange: h((event) => {
                state.showSpeedChart = !!event.checked
                env.changed.Fire()
              }),
            }),
            ui.checkbox({
              key: "ud-chart-latency",
              text: "延迟",
              checked: state.showLatencyChart,
              onChange: h((event) => {
                state.showLatencyChart = !!event.checked
                env.changed.Fire()
              }),
            }),
            ui.checkbox({
              key: "ud-chart-hit",
              text: "命中",
              checked: state.showHitChart,
              onChange: h((event) => {
                state.showHitChart = !!event.checked
                env.changed.Fire()
              }),
            }),
            chip("时间轴", state.byTime, "ud-tg-time", h, () => {
              state.byTime = !state.byTime
              state.trendHover = null
              env.changed.Fire()
            }),
            lowHitCount > 0
              ? ui.text(`低命中轮次 ${lowHitCount}`, { size: 10, color: "status-danger", weight: "medium" })
              : null,
          ]),
          ui.col({ w: "full", px: 6, pb: 8, gap: 4 }, [
            hasVisibleTrendChart ? zoomControls("trend", chartRows.length, trendWin) : null,
            hasVisibleTrendChart
              ? ui.col({ key: "ud-trend-charts", w: "full", gap: 8 }, visibleTrendBlocks)
              : ui.text("趋势图已全部隐藏，可勾选上方图表重新显示", {
                  size: 11,
                  color: "text-faint",
                  py: 18,
                  textAlign: "center",
                  w: "full",
                }),
            hasVisibleTrendChart ? trendReadout : null,
          ]),
        ]),
      )

      // Token composition chart
      const allTokenItems = state.tokenRange === "recent" ? timeline.items.slice(-100) : timeline.items
      const tokenWin = chartWindow(allTokenItems.length, state.tokenZoom, state.tokenStart)
      const tokenItems = allTokenItems.slice(tokenWin.start, tokenWin.end)
      const tokenLabels = tokenItems.map((m) => `#${m.seq}`)
      const hoveredTokenIndex =
        state.tokenHover != null && state.tokenHover >= tokenWin.start && state.tokenHover < tokenWin.end
          ? state.tokenHover - tokenWin.start
          : null
      const tokenHoverHandler = h((event) => {
        const local = typeof event.index === "number" && event.index >= 0 && event.index < tokenItems.length ? event.index : null
        const next = local == null ? null : tokenWin.start + local
        if (state.tokenHover === next) return
        state.tokenHover = next
        env.changed.Fire()
      })
      const hoveredToken =
        state.tokenHover != null && state.tokenHover >= 0 && state.tokenHover < allTokenItems.length
          ? allTokenItems[state.tokenHover]
          : null
      const tokenReadout: UiNode = hoveredToken
        ? ui.row(
            {
              key: "ud-token-readout",
              w: "full",
              px: 6,
              py: 5,
              gap: 10,
              wrap: true,
              align: "center",
              radius: 5,
              fill: "surface-2",
            },
            [
              ui.text(`#${hoveredToken.seq}`, { size: 11, color: "text-base", weight: "semibold", noWrap: true, tabular: true }),
              readoutItem("输出", fmtNum(hoveredToken.tokens.output), "status-info"),
              readoutItem("思考", fmtNum(hoveredToken.tokens.reasoning), "status-warning"),
              readoutItem("输入", fmtNum(hoveredToken.tokens.input), "status-danger"),
              readoutItem("命中读取", fmtNum(hoveredToken.tokens.cacheRead), "status-success"),
              readoutItem("合计", fmtNum(hoveredToken.tokens.total)),
              readoutItem("命中率", fmtPct(hoveredToken.cacheHitRate)),
              readoutItem("成本", fmtCost(hoveredToken.cost)),
              readoutItem("模型", modelLabel(hoveredToken.model)),
              readoutItem("时间", localTime(hoveredToken.time)),
            ],
          )
        : ui.text("悬停图表查看该点 Token 实际数值", { size: 10, color: "text-faint", px: 4, py: 3, w: "full" })
      const tokenChart =
        tokenItems.length === 0
          ? ui.text("暂无 Token 数据", { size: 11, color: "text-faint", py: 18, textAlign: "center", w: "full" })
          : ui.chart({
              key: "ud-token-chart",
              kind: "line",
              labels: tokenLabels,
              series: [
                { name: "输出", values: tokenItems.map((m) => m.tokens.output), color: "status-info" },
                { name: "思考", values: tokenItems.map((m) => m.tokens.reasoning), color: "status-warning" },
                { name: "输入", values: tokenItems.map((m) => m.tokens.input), color: "status-danger" },
                { name: "命中读取", values: tokenItems.map((m) => m.tokens.cacheRead), color: "status-success" },
              ],
              hoveredIndex: hoveredTokenIndex ?? undefined,
              onHover: tokenHoverHandler,
              height: TOKEN_CHART_HEIGHT,
              w: "full",
            })

      content.push(
        ui.col({ w: "full", fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8, gap: 0 }, [
          ui.row({ w: "full", px: 10, py: 7, gap: 6, align: "center", justify: "between", wrap: true }, [
            ui.row({ gap: 8, align: "center", wrap: true }, [
              ui.text("Token 构成", { size: 12, weight: "semibold", color: "text-base" }),
              ui.checkbox({
                key: "ud-chart-token",
                text: "显示",
                checked: state.showTokenChart,
                onChange: h((event) => {
                  state.showTokenChart = !!event.checked
                  env.changed.Fire()
                }),
              }),
            ]),
            state.showTokenChart
              ? ui.segmented({
                  key: "ud-token-range",
                  items: [
                    { id: "recent", label: "最近100条" },
                    { id: "all", label: "全部" },
                  ],
                  value: state.tokenRange,
                  onChange: h((event) => {
                    if (event.value === "recent" || event.value === "all") {
                      state.tokenRange = event.value
                      state.tokenHover = null
                      state.tokenZoom = 1
                      state.tokenStart = 0
                      env.changed.Fire()
                    }
                  }),
                })
              : null,
          ]),
          state.showTokenChart ? ui.divider({ w: "full" }) : null,
          state.showTokenChart
            ? ui.col({ w: "full", px: 6, py: 8, gap: 4 }, [
                zoomControls("token", allTokenItems.length, tokenWin),
                tokenChart,
                tokenReadout,
              ])
            : null,
        ]),
      )

      // Detail rows
      type DetailRow = { kind: "main" | "detail"; key: string; data: any }
      const detailRows: DetailRow[] = []
      if (state.view === "turns") {
        for (const t of timeline.turns) {
          detailRows.push({ kind: "main", key: "t" + t.index, data: t })
          if (state.expandedRows.has("t" + t.index)) {
            detailRows.push({ kind: "detail", key: "t" + t.index + "-d", data: t })
          }
        }
      } else {
        for (const m of timeline.items) {
          detailRows.push({ kind: "main", key: "m" + m.seq, data: m })
          if (state.expandedRows.has("m" + m.seq)) {
            detailRows.push({ kind: "detail", key: "m" + m.seq + "-d", data: m })
          }
        }
      }

      const renderMainRow = (data: any): UiNode => {
        if (state.view === "turns") {
          const t = data as TurnSummary
          const question = t.question || (t.questionKind === "synthetic" ? "（系统提醒）" : "（工具回合）")
          const low = lowStepHit(t, timeline.turnSteps)
          return ui.row(
            {
              key: "row-t" + t.index,
              role: "button",
              label: `第${t.index}轮 ${question}`,
              w: "full",
              minH: 26,
              gap: 5,
              px: 5,
              py: 3,
              align: "center",
              radius: 4,
              hover: "surface-hover",
              onPress: h(() => handlers.toggleRow("t" + t.index)),
            },
            [
              ui.text(`第${t.index}轮`, { size: 11, weight: "semibold", color: "text-base", w: 46, noWrap: true }),
              ui.text(question, { size: 11, color: "text-base", grow: 1, minW: 0, truncate: true, help: question }),
              ui.text(fmtTps(t.avgTps), { size: 11, color: "text-base", weight: "medium", w: 52, textAlign: "end", noWrap: true }),
              ui.text(fmtPct(t.cacheHitRate), {
                size: 11,
                color: low ? "status-danger" : "text-weak",
                weight: low ? "semibold" : "regular",
                w: 50,
                textAlign: "end",
                noWrap: true,
                help: low
                  ? `第 ${low.seq} 步命中骤降 ${fmtPct(low.cacheHitRate)}（未命中 ${fmtNum(low.tokens.input)} tok）`
                  : undefined,
              }),
              ui.text(fmtCost(t.cost), { size: 11, color: "text-weak", w: 56, textAlign: "end", noWrap: true }),
            ],
          )
        }
        const m = data as MessageMetric
        return ui.row(
          {
            key: "row-m" + m.seq,
            role: "button",
            label: `#${m.seq} ${localTime(m.time)} ${modelName(m.model)}`,
            w: "full",
            minH: 26,
            gap: 5,
            px: 5,
            py: 3,
            align: "center",
            radius: 4,
            hover: "surface-hover",
            onPress: h(() => handlers.toggleRow("m" + m.seq)),
          },
          [
            ui.text(`#${m.seq}`, { size: 11, weight: "semibold", color: "text-base", w: 42, noWrap: true }),
            ui.text(`${localTime(m.time)} · ${modelName(m.model)}`, {
              size: 11,
              color: "text-base",
              grow: 1,
              minW: 0,
              truncate: true,
            }),
            ui.text(fmtTps(m.tps), { size: 11, color: "text-base", weight: "medium", w: 52, textAlign: "end", noWrap: true }),
            ui.text(fmtPct(m.cacheHitRate), { size: 11, color: "text-weak", w: 50, textAlign: "end", noWrap: true }),
            ui.text(fmtCost(m.cost), { size: 11, color: "text-weak", w: 56, textAlign: "end", noWrap: true }),
          ],
        )
      }

      const renderDetailRow = (data: any): UiNode => {
        if (state.view === "turns") {
          const t = data as TurnSummary
          const low = lowStepHit(t, timeline.turnSteps)
          return ui.box(
            { key: "detail-t" + t.index, w: "full", px: 5, py: 2 },
            [
              DetailBox([
                KVRow(KV("步数", String(t.steps)), KV("本轮耗时", fmtDur(t.turnMs))),
                KVRow(KV("首字 TTFT", fmtDur(t.firstTtftMs)), KV("TTFT 中位", fmtDur(t.ttftMs.p50))),
                KVRow(KV("TTFT P95", fmtDur(t.ttftMs.p95)), KV("思考速率", `${fmtTps(t.reasonTps)} tok/s`)),
                KVRow(KV("输入", fmtNum(t.tokens.input)), KV("输出", fmtNum(t.tokens.output))),
                KVRow(KV("思考", fmtNum(t.tokens.reasoning)), KV("命中读", fmtNum(t.tokens.cacheRead))),
                KVRow(KV("Token 合计", fmtNum(t.tokens.total)), KV("成本", fmtCost(t.cost))),
                t.question
                  ? ui.row({ w: "full", gap: 6, align: "start" }, [
                      ui.text("提问", { size: 10, color: "text-faint", w: 30, noWrap: true }),
                      ui.text(t.question, { size: 10, color: "text-base", grow: 1, minW: 0, wrap: true, maxLines: 3 }),
                    ])
                  : null,
                t.avgTps == null && t.avgTpsZeroReason
                  ? ui.row({ w: "full", gap: 6, align: "start" }, [
                      ui.text("生成速率=0", { size: 10, color: "text-faint", noWrap: true }),
                      ui.text(t.avgTpsZeroReason, { size: 10, color: "status-warning", grow: 1, minW: 0, wrap: true }),
                    ])
                  : null,
                low
                  ? ui.row({ w: "full", gap: 6, align: "start" }, [
                      ui.text("低命中 step", { size: 10, color: "text-faint", noWrap: true }),
                      ui.text(
                        `第 ${low.seq} 步 ${fmtPct(low.cacheHitRate)}（未命中 ${fmtNum(low.tokens.input)} tok）`,
                        { size: 10, color: "status-danger", weight: "medium", grow: 1, minW: 0, wrap: true },
                      ),
                    ])
                  : null,
              ].filter((x): x is UiNode => x != null)),
            ],
          )
        }
        const m = data as MessageMetric
        return ui.box(
          { key: "detail-m" + m.seq, w: "full", px: 5, py: 2 },
          [
            DetailBox([
              KVRow(KV("agent", m.agent || "—"), KV("finish", m.finish || "—")),
              KVRow(KV("生成窗口", fmtDur(m.fullMs)), KV("生成速率", `${fmtTps(m.tps)} tok/s`)),
              KVRow(KV("TTFT", fmtDur(m.ttftMs)), KV("思考窗口", fmtDur(m.reasonMs))),
              KVRow(KV("思考速率", `${fmtTps(m.reasonTps)} tok/s`), KV("延迟", fmtDur(m.latencyMs))),
              KVRow(KV("输入", fmtNum(m.tokens.input)), KV("输出", fmtNum(m.tokens.output))),
              KVRow(KV("思考", fmtNum(m.tokens.reasoning)), KV("命中读", fmtNum(m.tokens.cacheRead))),
              KVRow(KV("Token 合计", fmtNum(m.tokens.total)), KV("成本", fmtCost(m.cost))),
              KVRow(KV("模型", modelLabel(m.model)), KV("命中率", fmtPct(m.cacheHitRate))),
            ]),
          ],
        )
      }

      const listVersion = `${version}:${state.view}:${state.expandedRows.size}`
      const detailList =
        detailRows.length === 0
          ? ui.text("暂无明细", { size: 11, color: "text-faint", py: 12, textAlign: "center", w: "full" })
          : ui.virtualList({
              key: "ud-detail-list",
              w: "full",
              count: detailRows.length,
              estimatedRowHeight: 27,
              gap: 0,
              version: listVersion,
              rowKey: (index) => detailRows[index].key,
              renderRow: (index) => {
                const row = detailRows[index]
                return row.kind === "main" ? renderMainRow(row.data) : renderDetailRow(row.data)
              },
            })

      const headerRow =
        state.view === "turns"
          ? ui.row({ w: "full", px: 5, py: 4, gap: 5, align: "center", fill: "surface-2" }, [
              ui.text("轮次", { size: 10, color: "text-faint", w: 46 }),
              ui.text("提问", { size: 10, color: "text-faint", grow: 1 }),
              ui.text("tok/s", { size: 10, color: "text-faint", w: 52, textAlign: "end" }),
              ui.text("命中", { size: 10, color: "text-faint", w: 50, textAlign: "end" }),
              ui.text("成本", { size: 10, color: "text-faint", w: 56, textAlign: "end" }),
            ])
          : ui.row({ w: "full", px: 5, py: 4, gap: 5, align: "center", fill: "surface-2" }, [
              ui.text("#", { size: 10, color: "text-faint", w: 42 }),
              ui.text("时间 / 模型", { size: 10, color: "text-faint", grow: 1 }),
              ui.text("tok/s", { size: 10, color: "text-faint", w: 52, textAlign: "end" }),
              ui.text("命中", { size: 10, color: "text-faint", w: 50, textAlign: "end" }),
              ui.text("成本", { size: 10, color: "text-faint", w: 56, textAlign: "end" }),
            ])

      content.push(
        ui.col({ w: "full", fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8, gap: 0 }, [
          ui.row({ w: "full", px: 10, py: 8, gap: 6, align: "center", justify: "between" }, [
            ui.text(state.view === "turns" ? "轮次明细" : "逐条明细", {
              size: 12,
              weight: "semibold",
              color: "text-base",
            }),
            ui.text(
              state.view === "turns" ? `${timeline.turns.length} 轮` : `${timeline.items.length} 条`,
              TINY,
            ),
          ]),
          ui.divider({ w: "full" }),
          ui.col({ w: "full", gap: 0 }, [headerRow, ui.divider({ w: "full" }), detailList]),
        ]),
      )

      content.push(
        ui.text(
          `${timeline.turnSummary.turns} 轮 · ${timeline.summary.steps} 步 · 生成速率按${state.view === "turns" ? "轮次" : "消息"}加权`,
          { size: 10, color: "text-faint", px: 2, pb: 2, w: "full" },
        ),
      )
    }

    return ui.col(
      {
        key: "ud-root",
        w: "full",
        h: "full",
        minH: 0,
        fill: "bg-base",
        gap: 0,
      },
      [
        ui.col({ key: "ud-toolbar", w: "full", shrink: false, px: 12, pt: 10, pb: 8, gap: 7, fill: "bg-base" }, [
          header,
        ]),
        ui.divider({ w: "full", shrink: false }),
        ui.col(
          {
            key: "ud-scroll",
            w: "full",
            grow: 1,
            minH: 0,
            scrollY: true,
            pad: 12,
            pb: 24,
            gap: 10,
          },
          content,
        ),
      ],
    )
  }) as UiNode
}
