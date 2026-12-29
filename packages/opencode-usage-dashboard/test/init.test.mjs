import assert from "node:assert/strict"
import test from "node:test"
import { registerHooks } from "node:module"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@opencode/ui") {
      return { url: new URL("./ui-stub.mjs", import.meta.url).href, shortCircuit: true }
    }
    if (specifier === "@opencode/plugin") {
      return { url: new URL("./plugin-stub.mjs", import.meta.url).href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

// The auto-refresh loop waits forever in this test; no render reads are needed here.
globalThis.task = {
  spawn(fn) {
    Promise.resolve().then(fn).catch(() => {})
  },
  wait() {
    return new Promise(() => {})
  },
}

const initModule = await import("../gui/init.ts")
const windowDef = initModule.default
assert.equal(windowDef.kind, "window")

function makeHarness() {
  const services = new Map()
  const requested = []
  const commands = []
  const menuItems = []
  const titlebarItems = []
  const popovers = []
  const panels = []
  const toasts = []
  const openedPanels = []
  const connected = {}
  let routedSession = { id: "s1", directory: "D:/x", title: "First" }
  let version = 0

  const signal = () => ({
    Version: () => version,
    Fire: () => {
      version++
    },
    Connect: (fn) => {
      connected.signal = fn
    },
  })

  const ctx = {
    GetService(name) {
      requested.push(name)
      return services.get(name)
    },
    CreateSignal: signal,
    CreateEditor: () => ({ Text: () => "", Version: () => 0 }),
    BindHotState: (getter, setter) => {
      connected.hotState = { getter, setter }
    },
    AddCommand: (spec) => commands.push(spec),
    AddMenuItem: (spec) => menuItems.push(spec),
    AddTitlebarItem: (spec) => titlebarItems.push(spec),
    AddPopover: (spec) => popovers.push(spec),
    AddPanel: (spec) => panels.push(spec),
    Disposing: {
      Connect: (fn) => {
        connected.dispose = fn
      },
    },
  }

  services.set("Sessions", {
    Routed: () => routedSession,
    Get: () => null,
    RoutedChanged: {
      Connect: (fn) => {
        connected.routed = fn
      },
    },
  })
  services.set("Server", { Resource: () => ({}), RequestAsync: async () => ({}) })
  services.set("Toast", { Show: (toast) => toasts.push(toast) })
  services.set("Popover", { Toggle: () => {} })
  services.set("Layout", {
    OpenPanel: (id) => openedPanels.push(id),
    PanelState: () => "visible",
  })
  services.set("App", {
    VisibilityChanged: {
      Connect: (fn) => {
        connected.visibility = fn
      },
    },
  })
  services.set("System", { Now: () => Date.now(), UtcOffset: () => 8 * 3600 })

  const result = windowDef.fn(ctx)
  return {
    result,
    services,
    requested,
    commands,
    menuItems,
    titlebarItems,
    popovers,
    panels,
    toasts,
    openedPanels,
    connected,
    setRouted: (session) => {
      routedSession = session
    },
    getVersion: () => version,
  }
}

test("defineWindow registers commands, titlebar, popover, and one panel launcher for 2.6.7", () => {
  const h = makeHarness()
  // Only services the window actually uses are requested; System supplies the local UTC offset.
  assert.deepEqual(h.requested, ["Sessions", "Server", "Toast", "Popover", "Layout", "App", "System"])

  assert.equal(h.commands.length, 1)
  assert.equal(h.commands[0].id, "open")
  assert.equal(h.commands[0].title, "打开用量看板")
  assert.equal(h.commands[0].bind, "mod+shift+u")
  assert.equal(typeof h.commands[0].run, "function")

  // AddPanel with launcher: true already adds the sidebar / "+" menu row. A separate
  // session.panel menu item would render a second "用量看板" entry.
  assert.equal(h.menuItems.length, 0)

  assert.equal(h.titlebarItems.length, 1)
  assert.equal(h.titlebarItems[0].id, "open")
  assert.equal(h.titlebarItems[0].alwaysInTitlebar, true)
  assert.deepEqual(h.titlebarItems[0].show(), {
    label: "用量",
    title: "打开用量看板",
    icon: "window-analytics",
  })

  assert.equal(h.popovers.length, 1)
  assert.deepEqual([h.popovers[0].id, h.popovers[0].title, h.popovers[0].width], ["mcp", "MCP 服务器", 300])
  assert.equal(typeof h.popovers[0].render, "function")

  assert.equal(h.panels.length, 1)
  const panel = h.panels[0]
  assert.deepEqual([panel.id, panel.title, panel.order, panel.width], ["main", "用量看板", 40, 520])
  assert.equal(panel.launcher, true)
  assert.deepEqual(panel.mobile, { title: "用量看板", order: 40, kind: "tab", icon: "window-analytics" })
  assert.equal(panel.description, "Token 用量、生成速度、缓存命中率与成本")
  assert.equal(typeof panel.render, "function")
})

test("open command requires a routed session and opens the main panel otherwise", () => {
  const h = makeHarness()
  const open = h.commands[0].run

  h.setRouted(null)
  open()
  assert.equal(h.openedPanels.length, 0)
  assert.equal(h.toasts.length, 1)
  assert.equal(h.toasts[0].title, "请先打开一个会话")

  h.setRouted({ id: "s1", directory: "D:/x" })
  open()
  assert.deepEqual(h.openedPanels, ["main"])
  h.titlebarItems[0].run()
  assert.deepEqual(h.openedPanels, ["main", "main"])
})

test("routed-session and visibility signals update state", () => {
  const h = makeHarness()
  const hot = h.connected.hotState
  // The hot-state closure owns the state instance, so assert observable effects via getters.
  const initial = hot.getter()
  assert.equal(initial.view, "turns")
  assert.equal(initial.showSpeedChart, true)
  assert.equal(initial.showTokenChart, true)
  assert.equal(initial.refreshMs, 0)
  assert.equal(initial.tokenRange, "recent")
  assert.equal(initial.trendRange, "recent")

  const before = h.getVersion()
  h.connected.routed({ id: "s2", directory: "D:/y" })
  assert.ok(h.getVersion() > before)

  // Simulate a previous chart window in state via the persisted getter/setter bridge: the
  // routed callback resets zoom, verified by the UI tests for the same helper.
  const beforeVisibility = h.getVersion()
  h.connected.visibility(false)
  assert.equal(h.getVersion(), beforeVisibility)
})

test("hot state persists whitelisted fields and ignores invalid values", () => {
  const h = makeHarness()
  const { getter, setter } = h.connected.hotState

  setter({
    project: "p1",
    view: "messages",
    showSpeedChart: false,
    showLatencyChart: false,
    showHitChart: false,
    showTokenChart: false,
    tokenRange: "all",
    trendRange: "all",
    byTime: true,
    showTTFT: false,
    showReason: false,
    showTurnMs: true,
    showSessions: true,
    refreshMs: 5000,
  })
  assert.deepEqual(getter(), {
    project: "p1",
    view: "messages",
    showSpeedChart: false,
    showLatencyChart: false,
    showHitChart: false,
    showTokenChart: false,
    tokenRange: "all",
    trendRange: "all",
    byTime: true,
    showTTFT: false,
    showReason: false,
    showTurnMs: true,
    showSessions: true,
    refreshMs: 5000,
  })

  setter({
    project: 123,
    view: "grid",
    tokenRange: "forever",
    trendRange: "forever",
    refreshMs: 1234,
    byTime: "yes",
    showTTFT: 1,
  })
  const afterInvalid = getter()
  assert.equal(afterInvalid.project, "p1")
  assert.equal(afterInvalid.view, "messages")
  assert.equal(afterInvalid.tokenRange, "all")
  assert.equal(afterInvalid.trendRange, "all")
  assert.equal(afterInvalid.refreshMs, 5000)
  assert.equal(afterInvalid.byTime, true)
  assert.equal(afterInvalid.showTTFT, false)

  setter({ refreshMs: 0, view: "turns" })
  assert.equal(getter().refreshMs, 0)
  assert.equal(getter().view, "turns")
  setter(null)
  assert.equal(getter().project, "p1")
})
