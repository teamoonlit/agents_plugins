import plugin from "@opencode/plugin"
import { renderDashboard, renderMcpPopover } from "./dashboard.ts"
import { createDashboardState, resetChartView, type DashboardEnv } from "./state.ts"

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const Popover = ctx.GetService("Popover")
  const Layout = ctx.GetService("Layout")
  const App = ctx.GetService("App")
  const System = ctx.GetService("System")

  const changed = ctx.CreateSignal<[]>()
  const searchEditor = ctx.CreateEditor("")
  const state = createDashboardState()
  state.windowVisible = true

  const env: DashboardEnv = {
    changed,
    Sessions,
    Server,
    Toast,
    Popover,
    System,
    searchEditor,
    state,
  }

  const routed = Sessions.Routed()
  if (routed) {
    state.selectedID = routed.id
    state.lastRoutedID = routed.id
  }

  Sessions.RoutedChanged.Connect((session) => {
    if (!session) return
    state.selectedID = session.id
    state.lastRoutedID = session.id
    state.expandedRows = new Set()
    resetChartView(state)
    changed.Fire()
  })

  App.VisibilityChanged.Connect((visible) => {
    state.windowVisible = visible
  })

  ctx.BindHotState(
    () => ({
      project: state.project,
      view: state.view,
      showSpeedChart: state.showSpeedChart,
      showLatencyChart: state.showLatencyChart,
      showHitChart: state.showHitChart,
      showTokenChart: state.showTokenChart,
      tokenRange: state.tokenRange,
      trendRange: state.trendRange,
      byTime: state.byTime,
      showTTFT: state.showTTFT,
      showReason: state.showReason,
      showTurnMs: state.showTurnMs,
      refreshMs: state.refreshMs,
      showSessions: state.showSessions,
    }),
    (saved: any) => {
      if (!saved || typeof saved !== "object") return
      if (typeof saved.project === "string") state.project = saved.project
      if (saved.view === "turns" || saved.view === "messages") state.view = saved.view
      if (saved.tokenRange === "recent" || saved.tokenRange === "all") state.tokenRange = saved.tokenRange
      if (saved.trendRange === "recent" || saved.trendRange === "all") state.trendRange = saved.trendRange
      for (const key of [
        "byTime",
        "showTTFT",
        "showReason",
        "showTurnMs",
        "showSessions",
        "showSpeedChart",
        "showLatencyChart",
        "showHitChart",
        "showTokenChart",
      ] as const) {
        if (typeof saved[key] === "boolean") state[key] = saved[key]
      }
      if (saved.refreshMs === 0 || saved.refreshMs === 5000 || saved.refreshMs === 10000) state.refreshMs = saved.refreshMs
    },
  )

  const open = () => {
    if (!Sessions.Routed()) {
      Toast.Show({ title: "请先打开一个会话" })
      return
    }
    Layout.OpenPanel("main")
  }

  ctx.AddCommand({
    id: "open",
    title: "打开用量看板",
    description: "查看当前会话的 Token 用量、生成速度、缓存命中与成本",
    keywords: "usage tokens cost dashboard speed cache 用量 看板",
    bind: "mod+shift+u",
    run: open,
  })

  ctx.AddTitlebarItem({
    id: "open",
    alwaysInTitlebar: true,
    show: () => ({ label: "用量", title: "打开用量看板", icon: "window-analytics" }),
    run: open,
  })

  ctx.AddPopover({
    id: "mcp",
    title: "MCP 服务器",
    width: 300,
    render: (view) => renderMcpPopover(env, view),
  })

  // launcher defaults to true: AddPanel itself registers the sidebar / "+" menu row.
  // Do not also add a session.panel menu item, or the launcher shows twice.
  ctx.AddPanel({
    id: "main",
    title: "用量看板",
    description: "Token 用量、生成速度、缓存命中率与成本",
    icon: "window-analytics",
    order: 40,
    launcher: true,
    width: 520,
    mobile: { title: "用量看板", order: 40, kind: "tab", icon: "window-analytics" },
    render: (view, props) => renderDashboard(env, view, props),
  })

  let disposed = false
  ctx.Disposing.Connect(() => {
    disposed = true
  })

  let lastAutoAt = Date.now()
  task.spawn(async () => {
    while (!disposed) {
      await task.wait(0.5)
      if (disposed) break
      const ms = state.refreshMs
      const panelVisible = state.panelSessionId
        ? Layout.PanelState("main", state.panelSessionId) === "visible"
        : state.panelActive
      if (!ms || !panelVisible || !state.windowVisible) {
        lastAutoAt = Date.now()
        continue
      }
      if (Date.now() - lastAutoAt < ms) continue
      lastAutoAt = Date.now()
      if (state.selectedID && state.timelineLoading.has(state.selectedID)) continue
      state.timelineTick += 1
      changed.Fire()
    }
  })
})
