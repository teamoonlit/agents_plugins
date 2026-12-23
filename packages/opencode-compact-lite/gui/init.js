// Desktop settings page + side panel for opencode-compact-lite.
//
// Text fields are host-owned editors: this file never writes to them during a
// render, and it never requests a redraw from an editor's Changed signal. The
// host redraws when an editor changes, and Editor.Version() is part of the
// memo version below, so the page re-reads the text it already holds. That
// keeps caret, selection, IME composition and focus intact while typing.
//
// Switches and selects update a local draft. Nothing is sent to the server
// until 保存 is pressed; the server validates, persists and hot-applies the
// whole configuration. 还原更改 resets everything to the last saved config.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "compact-lite";
const SETTINGS_PAGE_ID = "compact-lite";
const PANEL_ID = "settings";

const ERROR_TEXT = Object.freeze({
  size: 11,
  lineHeight: 16,
  color: "status-danger",
  wrap: true,
  maxW: 240,
});

const HINT_TEXT = Object.freeze({
  size: 12,
  lineHeight: 18,
  color: "text-weak",
  wrap: true,
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function rpcResult(response) {
  if (!response || !response.ok) {
    const body = response && response.json && typeof response.json === "object" ? response.json : null;
    const message =
      (response && response.error) ||
      (body && (body.message || body.error)) ||
      `HTTP ${response ? response.status : 0}`;
    throw new Error(message);
  }
  const json = response.json;
  // The v2 HTTP endpoint wraps the method result in { output }. Keep
  // accepting a direct result too in case the host unwraps it.
  if (json && typeof json === "object" && Object.prototype.hasOwnProperty.call(json, "output")) {
    return json.output;
  }
  return json;
}

function parseRatio(text) {
  const trimmed = String(text).trim();
  if (trimmed === "") return { error: "请输入数字" };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0.01 || value > 0.99) {
    return { error: "请输入 0.01–0.99 之间的数字" };
  }
  return { value };
}

function parseNonNegativeNumber(text, unit) {
  const trimmed = String(text).trim();
  if (trimmed === "") return { error: "请输入数字" };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    return { error: `请输入不小于 0 的${unit}` };
  }
  return { value };
}

function parseNonNegativeInteger(text, unit) {
  const trimmed = String(text).trim();
  if (trimmed === "") return { error: "请输入数字" };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    return { error: `请输入不小于 0 的整数${unit}` };
  }
  return { value };
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Toast = ctx.GetService("Toast");
  const Layout = ctx.GetService("Layout");
  const Theme = ctx.GetService("Theme");
  const Sessions = ctx.GetService("Sessions");

  const changed = ctx.CreateSignal();

  // Editors are allocated in fixed order so their host handles stay stable across hot reloads.
  const earlyThresholdEditor = ctx.CreateEditor("");
  const idleDelayEditor = ctx.CreateEditor("");
  const idleThresholdEditor = ctx.CreateEditor("");
  const idleRecentEditor = ctx.CreateEditor("");
  const selfDelayEditor = ctx.CreateEditor("");
  const editors = [earlyThresholdEditor, idleDelayEditor, idleThresholdEditor, idleRecentEditor, selfDelayEditor];

  let saved = null;
  let draft = null;
  let loading = true;
  let saving = false;
  let loadError = null;
  let saveError = null;

  const fields = {
    earlyThreshold: {
      editor: earlyThresholdEditor,
      placeholder: "0.35",
      format: (config) => String(config.early.thresholdRatio),
      parse: parseRatio,
    },
    idleDelay: {
      editor: idleDelayEditor,
      placeholder: "80",
      format: (config) => String(config.idle.delayMinutes),
      parse: (text) => parseNonNegativeNumber(text, "分钟数"),
    },
    idleThreshold: {
      editor: idleThresholdEditor,
      placeholder: "0.1",
      format: (config) => String(config.idle.thresholdRatio),
      parse: parseRatio,
    },
    idleRecent: {
      editor: idleRecentEditor,
      placeholder: "1440",
      format: (config) => String(config.idle.recentActiveMinutes),
      parse: (text) => parseNonNegativeNumber(text, "分钟数"),
    },
    selfDelay: {
      editor: selfDelayEditor,
      placeholder: "0",
      format: (config) => String(config.selfTool.delaySeconds),
      parse: (text) => parseNonNegativeInteger(text, "秒数"),
    },
  };

  function spawn(fn) {
    const runner = () => {
      try {
        const result = fn();
        if (result && typeof result.catch === "function") {
          result.catch((error) => {
            console.error("[compact-lite] unexpected error", error);
            changed.Fire();
          });
        }
      } catch (error) {
        console.error("[compact-lite] unexpected error", error);
        changed.Fire();
      }
    };
    if (typeof task !== "undefined" && task && typeof task.spawn === "function") {
      task.spawn(runner);
    } else {
      runner();
    }
  }

  function syncEditorsFrom(config) {
    for (const field of Object.values(fields)) {
      field.editor.SetText(field.format(config));
    }
  }

  function applyLoaded(config) {
    saved = clone(config);
    draft = clone(config);
    saveError = null;
    syncEditorsFrom(saved);
  }

  function readFields() {
    const values = {};
    const errors = {};
    for (const [name, field] of Object.entries(fields)) {
      const parsed = field.parse(field.editor.Text());
      if (parsed.error) {
        errors[name] = parsed.error;
      } else {
        values[name] = parsed.value;
      }
    }
    return { values, errors };
  }

  function nonTextDirty() {
    if (saved === null || draft === null) return false;
    return (
      draft.early.enabled !== saved.early.enabled ||
      draft.early.mode !== saved.early.mode ||
      draft.idle.enabled !== saved.idle.enabled ||
      draft.selfTool.enabled !== saved.selfTool.enabled ||
      draft.selfTool.mode !== saved.selfTool.mode
    );
  }

  function composeConfig(values) {
    const config = clone(draft);
    config.version = 1;
    config.early.thresholdRatio = values.earlyThreshold;
    config.idle.delayMinutes = values.idleDelay;
    config.idle.thresholdRatio = values.idleThreshold;
    config.idle.recentActiveMinutes = values.idleRecent;
    config.selfTool.delaySeconds = values.selfDelay;
    return config;
  }

  async function loadConfig() {
    loading = true;
    loadError = null;
    saveError = null;
    changed.Fire();
    try {
      const response = await Server.RpcAsync(RPC_ID, "getConfig", {});
      const config = rpcResult(response);
      if (!config || typeof config !== "object" || !config.early || !config.idle || !config.selfTool) {
        throw new Error("服务端返回的配置格式无效");
      }
      applyLoaded(config);
    } catch (error) {
      loadError = error instanceof Error ? error.message : String(error);
    } finally {
      loading = false;
      changed.Fire();
    }
  }

  async function saveConfig() {
    if (saved === null || draft === null || saving) return;
    const parsed = readFields();
    if (Object.keys(parsed.errors).length > 0) return;
    const config = composeConfig(parsed.values);
    if (JSON.stringify(config) === JSON.stringify(saved)) return;
    saving = true;
    saveError = null;
    changed.Fire();
    try {
      const response = await Server.RpcAsync(RPC_ID, "updateConfig", { config: clone(config) });
      const next = rpcResult(response);
      if (!next || typeof next !== "object" || !next.early || !next.idle || !next.selfTool) {
        throw new Error("服务端返回的配置格式无效");
      }
      applyLoaded(next);
      Toast.Success("Compact Lite", "设置已保存并生效");
    } catch (error) {
      saveError = error instanceof Error ? error.message : String(error);
      Toast.Error("Compact Lite 保存失败", saveError);
    } finally {
      saving = false;
      changed.Fire();
    }
  }

  function discardChanges() {
    if (saved === null || draft === null) return;
    draft = clone(saved);
    saveError = null;
    syncEditorsFrom(saved);
    changed.Fire();
  }

  function openSettingsFromSidebar() {
    if (Sessions.Routed()) {
      Layout.TogglePanel(PANEL_ID);
    } else {
      Layout.OpenSettings(SETTINGS_PAGE_ID);
    }
  }

  function textFieldRow(id, title, description, field, disabled, error) {
    const children = [
      ui.field({
        key: `${id}-input`,
        editor: field.editor,
        w: 180,
        invalid: error !== null,
        disabled,
        placeholder: field.placeholder,
      }),
    ];
    if (error !== null) {
      children.push(ui.text(error, ERROR_TEXT));
    }
    return ui.settingsRow(
      { key: id, id, title, description },
      ui.col({ key: `${id}-control`, gap: 4, align: "end" }, children),
    );
  }

  function renderPage(view, options = {}) {
    const panel = options.panel === true;
    const memoKey = options.memoKey || "page";
    const editorVersion = editors.map((editor) => editor.Version()).join(".");
    const version = `${changed.Version()}:${editorVersion}:${Theme.Current().id}:${panel ? "panel" : "page"}`;

    function wrapPanel(node) {
      if (!panel) return node;
      return ui.col(
        { key: "compact-lite-panel-root", w: "full", h: "full", fill: "bg-base", scrollY: true, pad: 16, gap: 16 },
        [
          ui.col({ key: "compact-lite-panel-header", w: "full", gap: 4 }, [
            ui.text("Compact Lite", { size: 16, weight: "semibold", color: "text-strong" }),
            ui.text("配置提前触发、空闲延迟和模型主动请求的 OpenCode 原生上下文压缩", HINT_TEXT),
          ]),
          node,
        ],
      );
    }

    return view.Memo(memoKey, version, () => {
      if (loading && saved === null) {
        return wrapPanel(
          ui.col({ key: "compact-lite-loading", w: "full", gap: 12, py: 24 }, [
            ui.text("正在加载配置…", { size: 13, color: "text-weak" }),
          ]),
        );
      }
      if (saved === null || draft === null) {
        return wrapPanel(
          ui.col({ key: "compact-lite-load-error", w: "full", gap: 12, py: 24 }, [
            ui.text(loadError || "无法加载 Compact Lite 配置", ERROR_TEXT),
            ui.button({
              key: "compact-lite-retry",
              text: "重试",
              variant: "neutral",
              size: "small",
              onPress: view.Handler(() => loadConfig()),
            }),
          ]),
        );
      }

      // Read the host-owned editors here instead of mirroring them in JS state.
      // This render runs because an editor changed (its Version is in the memo
      // version), so validation and button states follow the text immediately.
      const parsed = readFields();
      const fieldErrors = Object.keys(parsed.errors).length > 0;
      const composed = fieldErrors ? null : composeConfig(parsed.values);
      const textDirty = Object.values(fields).some((field) => field.editor.Text() !== field.format(saved));
      const hasLocalChanges = textDirty || nonTextDirty();
      const dirty = composed === null ? true : JSON.stringify(composed) !== JSON.stringify(saved);
      const canSave = dirty && !fieldErrors && !saving;
      const busy = saving;

      const earlyRows = [
        ui.settingsRow(
          {
            key: "compact-lite-early-enabled",
            id: "compact-lite-early-enabled",
            title: "启用提前压缩（F1）",
            description: "会话上下文占用达到阈值时，提前请求 OpenCode 原生压缩。",
          },
          ui.switch({
            key: "compact-lite-early-enabled-switch",
            label: "启用提前压缩",
            checked: draft.early.enabled,
            disabled: busy,
            onChange: view.Handler((event) => {
              if (draft === null) return;
              draft.early.enabled = event.checked === true;
              changed.Fire();
            }),
          }),
        ),
        ui.settingsRow(
          {
            key: "compact-lite-early-mode",
            id: "compact-lite-early-mode",
            title: "触发时机",
            description: "会话中：运行期间在步骤之间检查；会话前：发送新消息时、处理消息前检查。",
          },
          ui.select({
            key: "compact-lite-early-mode-select",
            label: "F1 触发时机",
            value: draft.early.mode,
            disabled: busy,
            options: [
              { value: "betweenSteps", label: "会话中（step 之间）" },
              { value: "beforeTurn", label: "会话前（发送消息时）" },
            ],
            onChange: view.Handler((event) => {
              if (draft === null) return;
              if (event.value === "betweenSteps" || event.value === "beforeTurn") {
                draft.early.mode = event.value;
                changed.Fire();
              }
            }),
          }),
        ),
        textFieldRow(
          "compact-lite-early-threshold",
          "触发阈值",
          "上下文占模型窗口的比例，范围 0.01–0.99，例如 0.35。",
          fields.earlyThreshold,
          busy,
          parsed.errors.earlyThreshold || null,
        ),
      ];

      const idleRows = [
        ui.settingsRow(
          {
            key: "compact-lite-idle-enabled",
            id: "compact-lite-idle-enabled",
            title: "启用空闲延迟压缩（F2）",
            description: "会话结束进入空闲后等待指定时长，仍空闲且超过阈值时执行一次原生压缩。",
          },
          ui.switch({
            key: "compact-lite-idle-enabled-switch",
            label: "启用空闲延迟压缩",
            checked: draft.idle.enabled,
            disabled: busy,
            onChange: view.Handler((event) => {
              if (draft === null) return;
              draft.idle.enabled = event.checked === true;
              changed.Fire();
            }),
          }),
        ),
        textFieldRow(
          "compact-lite-idle-delay",
          "空闲延迟（分钟）",
          "会话进入空闲后等待的分钟数，默认 80。",
          fields.idleDelay,
          busy,
          parsed.errors.idleDelay || null,
        ),
        textFieldRow(
          "compact-lite-idle-threshold",
          "触发阈值",
          "上下文占模型窗口的比例，范围 0.01–0.99，默认 0.1。",
          fields.idleThreshold,
          busy,
          parsed.errors.idleThreshold || null,
        ),
        textFieldRow(
          "compact-lite-idle-recent",
          "最近活跃窗口（分钟）",
          "计时到点时，会话最近活动时间需在该分钟数内；填 0 表示不限制。默认 1440。",
          fields.idleRecent,
          busy,
          parsed.errors.idleRecent || null,
        ),
      ];

      const selfToolRows = [
        ui.settingsRow(
          {
            key: "compact-lite-self-enabled",
            id: "compact-lite-self-enabled",
            title: "启用模型主动压缩（F3）",
            description: "向模型提供 compact_context 工具，由模型在合适时机主动请求原生压缩。",
          },
          ui.switch({
            key: "compact-lite-self-enabled-switch",
            label: "启用模型主动压缩",
            checked: draft.selfTool.enabled,
            disabled: busy,
            onChange: view.Handler((event) => {
              if (draft === null) return;
              draft.selfTool.enabled = event.checked === true;
              changed.Fire();
            }),
          }),
        ),
        ui.settingsRow(
          {
            key: "compact-lite-self-mode",
            id: "compact-lite-self-mode",
            title: "压缩时机",
            description: "会话中：工具调用后立即排队压缩，在下一步前执行；会话后：当前轮次结束后执行。",
          },
          ui.select({
            key: "compact-lite-self-mode-select",
            label: "F3 压缩时机",
            value: draft.selfTool.mode,
            disabled: busy,
            options: [
              { value: "betweenSteps", label: "会话中（step 之间）" },
              { value: "afterTurn", label: "会话后" },
            ],
            onChange: view.Handler((event) => {
              if (draft === null) return;
              if (event.value === "betweenSteps" || event.value === "afterTurn") {
                draft.selfTool.mode = event.value;
                changed.Fire();
              }
            }),
          }),
        ),
        textFieldRow(
          "compact-lite-self-delay",
          "延迟（秒）",
          "仅“会话后”模式生效：会话结束后等待的秒数再执行压缩，默认 0。",
          fields.selfDelay,
          busy || draft.selfTool.mode !== "afterTurn",
          parsed.errors.selfDelay || null,
        ),
      ];

      const statusText = saving
        ? "保存中…"
        : fieldErrors
          ? "存在无效输入，请修正后再保存"
          : dirty
            ? "有未保存的更改"
            : "已保存";

      const notices = [];
      if (saveError) {
        notices.push(ui.text(`保存失败：${saveError}`, ERROR_TEXT));
      }
      notices.push(ui.text(statusText, HINT_TEXT));

      const page = ui.col({ key: "compact-lite-page", w: "full", gap: 20 }, [
        ui.text(
          "所有开关默认关闭。修改后点击底部“保存”统一校验并生效；点击“还原更改”可放弃未保存的修改。",
          HINT_TEXT,
        ),
        ui.col({ key: "compact-lite-early", w: "full", gap: 8 }, [
          ui.settingsList({ key: "compact-lite-early-list", title: "F1 · 提前压缩" }, earlyRows),
          ui.text(
            "说明：压缩由 OpenCode 原生功能执行。上下文保留尾部由原生 compaction.keep 配置决定，本插件不单独设置。",
            HINT_TEXT,
          ),
        ]),
        ui.col({ key: "compact-lite-idle", w: "full", gap: 8 }, [
          ui.settingsList({ key: "compact-lite-idle-list", title: "F2 · 空闲延迟压缩" }, idleRows),
          ui.text(
            "说明：只对启用后新结束的会话计时，不扫描历史旧会话；服务重启后计时器丢失，不会补压。",
            HINT_TEXT,
          ),
        ]),
        ui.col({ key: "compact-lite-self", w: "full", gap: 8 }, [
          ui.settingsList({ key: "compact-lite-self-list", title: "F3 · 模型主动压缩" }, selfToolRows),
          ui.text(
            "说明：只注册一个无参数工具 compact_context，不添加上下文注入或系统提示词；“会话后”模式等待期间用户发来新消息会取消本次待办。",
            HINT_TEXT,
          ),
        ]),
        ui.col({ key: "compact-lite-footer", w: "full", gap: 8 }, [
          notices,
          ui.row({ key: "compact-lite-actions", w: "full", gap: 8, align: "center", justify: "end" }, [
            ui.button({
              key: "compact-lite-discard",
              text: "还原更改",
              variant: "neutral",
              disabled: busy || !hasLocalChanges,
              onPress: view.Handler(() => discardChanges()),
            }),
            ui.button({
              key: "compact-lite-save",
              text: saving ? "保存中…" : "保存",
              variant: "primary",
              loading: saving,
              disabled: busy || !canSave,
              onPress: view.Handler(() => saveConfig()),
            }),
          ]),
        ]),
      ]);

      return wrapPanel(page);
    });
  }

  ctx.AddSettingsPage({
    id: SETTINGS_PAGE_ID,
    title: "Compact Lite",
    description: "配置提前触发、空闲延迟和模型主动请求的 OpenCode 原生上下文压缩",
    entries: [
      {
        id: "compact-lite-early-enabled",
        title: "提前压缩（F1）",
        description: "上下文达到阈值时提前触发原生压缩",
        keywords: "compact compression context threshold 压缩 上下文 提前",
      },
      {
        id: "compact-lite-idle-enabled",
        title: "空闲延迟压缩（F2）",
        description: "会话空闲一段时间后按阈值触发原生压缩",
        keywords: "idle delay compact 压缩 空闲 延迟",
      },
      {
        id: "compact-lite-self-enabled",
        title: "模型主动压缩（F3）",
        description: "向模型提供 compact_context 工具主动请求压缩",
        keywords: "tool agent compact_context 压缩 工具 模型",
      },
    ],
    render: (view) => renderPage(view),
  });

  // Same configuration UI in a session's side panel (the side bar), so it can
  // stay next to the conversation instead of living only in Settings.
  ctx.AddPanel({
    id: PANEL_ID,
    title: "Compact Lite",
    description: "配置原生上下文压缩",
    icon: "outline-sliders",
    order: 60,
    width: 440,
    mobile: { title: "Compact Lite", order: 60, kind: "drawer", icon: "outline-sliders" },
    render: (view) => renderPage(view, { memoKey: "panel", panel: true }),
  });

  // Left sidebar entry: toggles the side panel in a session, otherwise opens
  // the native Settings page.
  ctx.AddSlot({
    id: "sidebar-entry",
    at: "sidebar.footer",
    render: (view) =>
      ui.row(
        {
          key: "compact-lite-sidebar-entry",
          role: "button",
          label: "Compact Lite",
          w: "full",
          h: 32,
          px: 8,
          gap: 8,
          align: "center",
          radius: 4,
          hover: "surface-hover",
          press: "surface-press",
          hoverTransition: "instant",
          onPress: view.Handler(() => openSettingsFromSidebar()),
        },
        [
          ui.icon("outline-sliders", { size: 16, color: "icon-weak" }),
          ui.text("Compact Lite", { size: 13, color: "text-strong" }),
        ],
      ),
  });

  ctx.AddCommand({
    id: "open-settings",
    title: "Compact Lite: 打开设置",
    description: "配置提前、空闲延迟和模型主动请求的上下文压缩",
    keywords: "compact compaction context 压缩 上下文 设置",
    group: "Compact Lite",
    slash: { name: "compact-lite" },
    run: () => {
      Layout.OpenSettings(SETTINGS_PAGE_ID);
    },
  });

  ctx.AddCommand({
    id: "open-panel",
    title: "Compact Lite: 在侧边栏打开设置",
    description: "在会话侧边栏面板中打开 Compact Lite 设置",
    keywords: "compact compaction context 压缩 上下文 设置 侧边栏 面板",
    group: "Compact Lite",
    slash: { name: "compact-lite-panel" },
    requiresSession: true,
    run: () => {
      Layout.TogglePanel(PANEL_ID);
    },
  });

  // Initial load. The page can open before this finishes and shows a loading state.
  spawn(loadConfig);
});
