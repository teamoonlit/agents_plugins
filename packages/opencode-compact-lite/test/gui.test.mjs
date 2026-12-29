import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DEFAULT_CONFIG, cloneConfig } from "../src/helpers.js";

const GUI_SOURCE = readFileSync(new URL("../gui/init.js", import.meta.url), "utf8");

function node(type, props, children = []) {
  return { type, props: props || {}, children };
}

function makeUi() {
  return {
    col: (props, children) => node("col", props, children),
    row: (props, children) => node("row", props, children),
    text: (text, props) => node("text", { ...(props || {}), text }),
    field: (props) => node("field", props),
    button: (props) => node("button", props),
    switch: (props) => node("switch", props),
    select: (props) => node("select", props),
    settingsRow: (props, control) => node("settingsRow", props, [control]),
    settingsList: (props, rows) => node("settingsList", props, rows),
    icon: (name, props) => node("icon", { ...(props || {}), name }),
  };
}

function makeView() {
  const cache = new Map();
  return {
    dark: true,
    reducedMotion: false,
    Memo(key, version, build) {
      const hit = cache.get(key);
      if (hit && hit.version === version) return hit.node;
      const built = build();
      cache.set(key, { version, node: built });
      return built;
    },
    Handler(fn) {
      return fn;
    },
  };
}

function find(root, predicate) {
  const found = [];
  const visit = (item) => {
    if (item === null || item === undefined || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const child of item) visit(child);
      return;
    }
    if (predicate(item)) found.push(item);
    for (const child of item.children) visit(child);
  };
  visit(root);
  return found;
}

function byKey(root, key) {
  const matches = find(root, (item) => item.props && item.props.key === key);
  assert.equal(matches.length, 1, `expected one node with key ${key}, found ${matches.length}`);
  return matches[0];
}

function fieldValue(root, key) {
  const field = byKey(root, key);
  assert.equal(field.type, "field");
  return field.props.editor.Text();
}

function clickButton(root, key) {
  const button = byKey(root, key);
  assert.equal(typeof button.props.onPress, "function", `node ${key} should be pressable`);
  assert.equal(button.props.disabled === true, false, `button ${key} should be enabled`);
  return button.props.onPress();
}

function makeEditor(initial) {
  let text = String(initial);
  let version = 0;
  let focused = false;
  return {
    Text: () => text,
    SetText(next) {
      text = String(next);
      version += 1;
    },
    Version: () => version,
    Focus() {
      focused = true;
      version += 1;
    },
    Blur() {
      focused = false;
      version += 1;
    },
    Focused: () => focused,
  };
}

function makeHarness(options = {}) {
  let stored = cloneConfig(options.initial || DEFAULT_CONFIG);
  const rpcCalls = [];
  const toasts = [];
  const layoutCalls = [];
  let routed = options.routed ?? null;
  let failNextUpdate = null;
  const editors = [];
  const contributions = { pages: [], panels: [], slots: [], titlebarItems: [], commands: [] };

  const services = {
    Server: {
      async RpcAsync(rpcId, method, input) {
        rpcCalls.push({ rpcId, method, input });
        if (method === "getConfig") {
          return { ok: true, status: 200, json: { output: cloneConfig(stored) }, text: "" };
        }
        if (method === "updateConfig") {
          if (failNextUpdate) {
            const message = failNextUpdate;
            failNextUpdate = null;
            return { ok: false, status: 400, json: { message }, text: "" };
          }
          stored = cloneConfig(input.config);
          return { ok: true, status: 200, json: { output: cloneConfig(stored) }, text: "" };
        }
        return { ok: false, status: 404, json: { message: "unknown method" }, text: "" };
      },
    },
    Toast: {
      Success: (...args) => toasts.push({ kind: "success", args }),
      Error: (...args) => toasts.push({ kind: "error", args }),
      Info: (...args) => toasts.push({ kind: "info", args }),
    },
    Layout: {
      OpenSettings: (...args) => layoutCalls.push({ type: "open-settings", args }),
      TogglePanel: (...args) => layoutCalls.push({ type: "toggle-panel", args }),
    },
    Theme: { Current: () => ({ id: "dark" }) },
    Sessions: { Routed: () => routed },
  };

  const ctx = {
    GetService(name) {
      const service = services[name];
      if (!service) throw new Error(`unknown service ${name}`);
      return service;
    },
    CreateSignal() {
      let version = 0;
      return {
        Version: () => version,
        Fire() {
          version += 1;
        },
        Connect() {
          return { Disconnect() {} };
        },
      };
    },
    CreateEditor(initial) {
      const editor = makeEditor(initial);
      editors.push(editor);
      return editor;
    },
    AddSettingsPage(spec) {
      contributions.pages.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddPanel(spec) {
      contributions.panels.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddSlot(spec) {
      contributions.slots.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddTitlebarItem(spec) {
      contributions.titlebarItems.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
    AddCommand(spec) {
      contributions.commands.push(spec);
      return { Withdraw() {}, Refresh() {} };
    },
  };

  const module = { exports: {} };
  const plugin = {
    defineWindow(setup) {
      return {
        setup() {
          setup(ctx);
        },
      };
    },
  };
  const ui = makeUi();
  const fakeRequire = (id) => {
    if (id === "@opencode/plugin") return plugin;
    if (id === "@opencode/ui") return ui;
    throw new Error(`unexpected require ${id}`);
  };
  const run = new Function("require", "module", "exports", GUI_SOURCE);
  run(fakeRequire, module, module.exports);
  const definition = module.exports;
  definition.setup();

  return {
    contributions,
    editors,
    rpcCalls,
    toasts,
    layoutCalls,
    get stored() {
      return stored;
    },
    setRouted(session) {
      routed = session;
    },
    failNextUpdate(message) {
      failNextUpdate = message;
    },
  };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function pageRenderer(harness) {
  const page = harness.contributions.pages.find((item) => item.id === "compact-lite");
  assert.ok(page, "settings page registered");
  const view = makeView();
  return {
    view,
    render: () => page.render(view, {}),
  };
}

function panelRenderer(harness) {
  const panel = harness.contributions.panels.find((item) => item.id === "settings");
  assert.ok(panel, "panel registered");
  const view = makeView();
  return {
    view,
    panel,
    render: () => panel.render(view, { sessionId: "ses_test", directory: "D:/tmp", active: true, placement: "side", width: 440, height: 800 }),
  };
}

test("GUI registers the native settings page, a side panel and a titlebar pill", async () => {
  const harness = makeHarness();
  await settle();

  const page = harness.contributions.pages.find((item) => item.id === "compact-lite");
  assert.ok(page);
  assert.equal(page.title, "Compact Lite");
  assert.ok(Array.isArray(page.entries) && page.entries.length === 3);

  const panel = harness.contributions.panels.find((item) => item.id === "settings");
  assert.ok(panel);
  assert.equal(panel.title, "Compact Lite");
  assert.equal(typeof panel.render, "function");

  assert.equal(harness.contributions.slots.length, 0);
  const entry = harness.contributions.titlebarItems.find((item) => item.id === "titlebar-entry");
  assert.ok(entry);
  assert.equal(entry.alwaysInTitlebar, true);
  assert.deepEqual(entry.show(), { label: "压缩", title: "打开 Compact Lite", icon: "outline-sliders" });
  assert.equal(typeof entry.run, "function");

  const commandIds = harness.contributions.commands.map((item) => item.id).sort();
  assert.deepEqual(commandIds, ["open-panel", "open-settings"]);
  const panelCommand = harness.contributions.commands.find((item) => item.id === "open-panel");
  assert.equal(panelCommand.requiresSession, true);
  panelCommand.run();
  assert.deepEqual(harness.layoutCalls.at(-1), { type: "toggle-panel", args: ["settings"] });

  const { render } = panelRenderer(harness);
  const tree = render();
  assert.deepEqual(
    find(tree, (item) => item.type === "field").map((item) => item.props.key).sort(),
    [
      "compact-lite-early-threshold-input",
      "compact-lite-idle-delay-input",
      "compact-lite-idle-recent-input",
      "compact-lite-idle-threshold-input",
      "compact-lite-self-delay-input",
    ],
  );
});

test("text fields read the host editors and keep validation and button states live", async () => {
  const harness = makeHarness();
  await settle();
  const { render } = pageRenderer(harness);

  let tree = render();
  assert.equal(fieldValue(tree, "compact-lite-early-threshold-input"), "0.35");
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, true);
  assert.equal(byKey(tree, "compact-lite-discard").props.disabled, true);

  // Simulate the host updating an editor (no Changed handler in the plugin):
  // the next render sees the new text through Editor.Text()/Version().
  const earlyEditor = byKey(tree, "compact-lite-early-threshold-input").props.editor;
  earlyEditor.SetText("0.5");
  earlyEditor.Focus();
  tree = render();
  assert.equal(fieldValue(tree, "compact-lite-early-threshold-input"), "0.5");
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, false);
  assert.equal(byKey(tree, "compact-lite-discard").props.disabled, false);
  assert.equal(byKey(tree, "compact-lite-early-threshold-input").props.invalid, false);

  // Invalid input marks the field red and disables Save.
  earlyEditor.SetText("1.5");
  tree = render();
  assert.equal(byKey(tree, "compact-lite-early-threshold-input").props.invalid, true);
  assert.ok(
    find(tree, (item) => item.type === "text" && item.props.text === "请输入 0.01–0.99 之间的数字").length === 1,
  );
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, true);
  assert.equal(byKey(tree, "compact-lite-discard").props.disabled, false);

  // Discard restores the saved value in both the editor and the tree.
  clickButton(tree, "compact-lite-discard");
  tree = render();
  assert.equal(earlyEditor.Text(), "0.35");
  assert.equal(fieldValue(tree, "compact-lite-early-threshold-input"), "0.35");
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, true);
  assert.equal(byKey(tree, "compact-lite-discard").props.disabled, true);
});

test("saving sends all edited fields together, keeps drafts local until then and reloads the saved result", async () => {
  const harness = makeHarness();
  await settle();
  const { render } = pageRenderer(harness);
  let tree = render();

  // Switching a draft control does not call the server yet.
  const earlySwitch = byKey(tree, "compact-lite-early-enabled-switch");
  earlySwitch.props.onChange({ checked: true });
  tree = render();
  const selfMode = byKey(tree, "compact-lite-self-mode-select");
  selfMode.props.onChange({ value: "betweenSteps" });
  const earlyEditor = byKey(tree, "compact-lite-early-threshold-input").props.editor;
  earlyEditor.SetText("0.42");
  const idleDelayEditor = byKey(tree, "compact-lite-idle-delay-input").props.editor;
  idleDelayEditor.SetText("30");
  tree = render();
  assert.equal(harness.rpcCalls.filter((call) => call.method === "updateConfig").length, 0);
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, false);

  await clickButton(tree, "compact-lite-save");
  await settle();
  const updates = harness.rpcCalls.filter((call) => call.method === "updateConfig");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].rpcId, "compact-lite");
  assert.deepEqual(updates[0].input.config, {
    version: 1,
    early: { enabled: true, thresholdRatio: 0.42, mode: "betweenSteps" },
    idle: { enabled: false, delayMinutes: 30, thresholdRatio: 0.1, recentActiveMinutes: 1440 },
    selfTool: { enabled: false, mode: "betweenSteps", delaySeconds: 0 },
  });
  assert.deepEqual(harness.stored, updates[0].input.config);
  assert.equal(harness.toasts.at(-1).kind, "success");

  tree = render();
  assert.equal(fieldValue(tree, "compact-lite-early-threshold-input"), "0.42");
  assert.equal(fieldValue(tree, "compact-lite-idle-delay-input"), "30");
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, true);
  assert.equal(byKey(tree, "compact-lite-discard").props.disabled, true);
  assert.equal(byKey(tree, "compact-lite-early-enabled-switch").props.checked, true);
  assert.equal(byKey(tree, "compact-lite-self-mode-select").props.value, "betweenSteps");
});

test("server errors are shown and do not replace the local draft", async () => {
  const harness = makeHarness();
  await settle();
  const { render } = pageRenderer(harness);
  harness.failNextUpdate("服务端拒绝了配置");
  let tree = render();
  const editor = byKey(tree, "compact-lite-idle-threshold-input").props.editor;
  editor.SetText("0.25");
  tree = render();

  await clickButton(tree, "compact-lite-save");
  await settle();
  tree = render();
  assert.equal(harness.rpcCalls.filter((call) => call.method === "updateConfig").length, 1);
  assert.equal(harness.stored.idle.thresholdRatio, 0.1);
  assert.equal(editor.Text(), "0.25");
  assert.equal(fieldValue(tree, "compact-lite-idle-threshold-input"), "0.25");
  assert.ok(
    find(tree, (item) => item.type === "text" && item.props.text === "保存失败：服务端拒绝了配置").length === 1,
  );
  assert.equal(harness.toasts.at(-1).kind, "error");
  assert.equal(byKey(tree, "compact-lite-save").props.disabled, false);
});

test("titlebar entry opens the side panel in a session and the settings page otherwise", async () => {
  const harness = makeHarness();
  await settle();
  const entry = harness.contributions.titlebarItems.find((item) => item.id === "titlebar-entry");

  harness.setRouted({ id: "ses_test" });
  entry.run();
  assert.deepEqual(harness.layoutCalls.at(-1), { type: "toggle-panel", args: ["settings"] });

  harness.setRouted(null);
  entry.run();
  assert.deepEqual(harness.layoutCalls.at(-1), { type: "open-settings", args: ["compact-lite"] });
});
