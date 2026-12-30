# opencode-compact-lite 需求与设计约束

## 目标

为 OpenCode 2.6.x Desktop 会话提供三个触发 OpenCode 原生上下文压缩的入口，并在 Desktop 原生设置页中管理配置：

1. **F1 提前压缩**：可配置阈值（默认 `0.35`），上下文达到模型窗口该比例时提前触发原生压缩；可选“会话中（步骤之间）”或“会话前（发送消息前，包含真实用户消息与 synthetic/agent 注入消息）”。
2. **F2 空闲延迟压缩**：会话结束进入空闲后等待可配置分钟数（默认 `80`），若仍空闲、最近活跃时间在可配置窗口内（默认 `1440` 分钟，`0` 不限制）且上下文占比达到阈值（默认 `0.1`），执行一次原生压缩。
3. **F3 模型主动压缩**：通过极简工具 `compact_context` 让模型主动请求压缩；可选会话中（步骤之间）或会话后，会话后模式支持秒级延迟参数。

所有压缩必须调用 OpenCode 原生 `ctx.session.compact()`，不自定义摘要器、不修改原生压缩配置。三个功能各有独立开关，默认全部关闭。配置作用域全局。

## 不在范围

- F1 保留尾部比例：OpenCode 原生压缩只接受全局 `compaction.keep.tokens` 配置，插件 API 不支持按次指定保留范围，因此不做。
- 修改原生压缩阈值、替换原生压缩、自定义摘要提示词或摘要模型。
- 在上下文注入系统提示词或额外说明；F3 只注册工具，工具描述保持极简。
- 跨服务重启持久化定时器或 F3 待办。
- 非 Desktop 设置入口；TUI 面板不在本包范围内。

## 已确认的关键决策

- 三个开关默认 `false`。
- F1 模式：`betweenSteps`（默认，会话中步骤之间）/ `beforeTurn`（会话前，真实用户消息或 synthetic/agent 注入消息开始新执行时，在处理前检查）。
- F2 计时规则：只对启用后新结束执行的会话计时；不扫描旧会话；会话重新执行取消计时，下次结束重新计时。
- F2 `recentActiveMinutes`：在计时器到点时校验会话最近活动时间是否在窗口内；不是在启用时扫描旧会话。
- F3 延迟单位：秒（非负整数），仅 `afterTurn` 模式生效。
- F3 会话后模式延迟等待期间用户发新消息：直接取消待办。
- F3 工具描述极简：`Request native context compaction.`；不添加任何上下文注入。
- 面板交互：开关、下拉、输入框；不使用滑块；全部修改先进入本地草稿，由底部“保存”按钮统一校验和提交；“还原更改”丢弃草稿。文本输入框直接读取宿主 `Editor` 并以其 `Version()` 作为渲染 memo 版本，不在输入回调里主动触发重绘，保证可正常输入与编辑。
- 面板标注说明：F1 尾部保留由原生配置决定，不提供无效控件。
- 桌面入口：保留 Settings → Compact Lite 原生设置页；同时提供会话侧边栏面板（同一配置界面）和窗口右上角标题栏入口（图标 + 短标签“压缩”，与用量看板入口使用同一原生标题栏按钮样式）。标题栏入口在会话中切换侧边栏面板，无会话时打开设置页；命令面板/slash 提供 `/compact-lite` 与 `/compact-lite-panel`。

## 配置模型

```jsonc
{
  "version": 1,
  "early": {
    "enabled": false,
    "thresholdRatio": 0.35,
    "mode": "betweenSteps" // "betweenSteps" | "beforeTurn"
  },
  "idle": {
    "enabled": false,
    "delayMinutes": 80,
    "thresholdRatio": 0.1,
    "recentActiveMinutes": 1440
  },
  "selfTool": {
    "enabled": false,
    "mode": "afterTurn", // "betweenSteps" | "afterTurn"
    "delaySeconds": 0
  }
}
```

校验规则：

- 阈值：`0.01 <= x <= 0.99`。
- `delayMinutes`、`recentActiveMinutes`：不小于 0 的有限数（可为小数）。
- `delaySeconds`：不小于 0 的整数。
- 非法模式、类型、版本号拒绝保存；启动时读取到无效存储则回退默认配置。

## 实现要点

- server 入口：`src/index.js`，`Plugin.define({ id: "compact-lite", setup })`。
- 原生压缩：`ctx.session.compact({ sessionID, delivery: "steer" })`。
- 占用率：`ctx.session.context` 取活动上下文消息，`ctx.session.get` 取会话模型，`ctx.model.list` 取模型窗口；最近 assistant token 用量为锚点，后续消息字符估算（约 4 字符 / token）；模型有效窗口为 `min(input, context)`（若提供 input）。
- F1 会话中：`ctx.session.hook("experimental.step", ...)` 每个模型步骤前检查；会话前：真实用户消息通过 `ctx.session.hook("prompt", ...)` 检查，同时每个新执行的首个 `experimental.step`（`first === true`）兜底覆盖 synthetic/agent 注入消息。排队后通过事件清除状态，防止并发重复触发；压缩完成后记录基线，回差为模型窗口的 5%。F1 配置（开关/阈值/模式）变化时清除旧基线。
- 全局配置同步：`ctx.storage` 为唯一事实来源；每次 hook、事件、定时器、工具执行及 RPC `getConfig` 前同步配置；`updateConfig` 同时向同一进程内的其他插件实例广播，以立即更新定时器、工具注册和 F1 状态；跨进程/重启场景由 storage 同步兜底。
- F2/F3 调度：`ctx.event.subscribe` 订阅 `session.execution.started/succeeded/failed/interrupted`、`session.step.ended`、`session.compaction.started/ended/failed`、`session.inbox.cancelled`、`session.deleted`。
- F2 不循环：`session.compaction.started/ended/failed` 及终止事件后只对 `session.step.ended` 置位的“自上次压缩后有模型步骤”状态重新安排计时。
- F3 工具：`ctx.tool.transform` 按 `config.selfTool.enabled` 动态注册；配置变化导致 selfTool 启用状态或模式变化时调用 `ctx.tool.reload()`。
- RPC：`src/rpc.js` 定义 `compact-lite` RPC，方法 `getConfig`、`updateConfig`，事件 `changed`。配置保存在 `ctx.storage` 的 `config` 键（全局插件命名空间）。
- Desktop GUI：`gui/plugin.toml` + `gui/init.js`，`AddSettingsPage` 注册 `compact-lite` 设置页，`AddPanel` 注册会话侧边栏面板 `settings`，`AddTitlebarItem` 注册标题栏右上角入口（`label: "压缩"`、`title: "打开 Compact Lite"`、`alwaysInTitlebar: true`，与用量看板的 `AddTitlebarItem` 统一样式），`ctx.CreateEditor` 提供五个数值输入框，`Server.RpcAsync` 读写配置，`Toast` 提示保存结果，`AddCommand` 提供 `/compact-lite` 与 `/compact-lite-panel` 入口。
- 所有定时器在插件卸载时清理，hook/tool/RPC 注册显式 dispose。

## 验收标准

1. 默认配置三个开关均关闭；不注册工具、不触发任何压缩。
2. 面板可修改全部配置；点击保存才提交；非法输入不提交并标红；还原更改恢复已保存值；保存后立即生效并持久化。
3. F1 达到阈值在配置时机触发一次（`beforeTurn` 覆盖真实用户与 synthetic/agent 注入的新轮次）；压缩后不因保留尾部高于阈值而循环；再次达到“阈值 + 基线增长 5%”后可再次触发；修改全局配置后其他插件实例立即按新配置生效。
4. F2 仅在启用后新结束的会话计时；延迟、阈值、最近活跃窗口、重新执行取消、关闭清空、重启不补压均符合上文。
5. F2 压缩结束后不会因为压缩产生的执行事件再次计时。
6. F3 仅在开启时提供 `compact_context`；工具描述与输入符合极简要求；两种模式、秒级延迟、多次合并、被其他压缩满足、新执行取消均符合上文。
7. 自动化测试通过。
