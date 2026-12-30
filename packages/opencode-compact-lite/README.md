# opencode-compact-lite

为 OpenCode 2.6.x（Desktop）提供三种“触发 OpenCode 原生上下文压缩”的方式，并附带 Desktop 原生设置页：

- **F1 提前压缩**：上下文占模型窗口达到配置阈值时，提前触发压缩；可选在步骤之间（会话中）或用户发新消息时（会话前）检查。
- **F2 空闲延迟压缩**：会话结束进入空闲后等待配置分钟数；仍空闲、最近活跃窗口内且上下文超过阈值时执行一次压缩。
- **F3 模型主动压缩**：注册无参数工具 `compact_context`，由模型主动请求压缩；可选步骤之间立即排队，或当前轮次结束进入空闲后延迟指定秒数执行。

所有压缩都只调用 OpenCode 原生入口 `ctx.session.compact()`；插件不生成摘要、不替换原生压缩、不修改 OpenCode 压缩配置。

## 安装

需要 OpenCode `2.6.x` Desktop（GUI 插件契约 `1.22`，capability `server-rpc`）。

本地克隆后，在 OpenCode 配置 `opencode.json(c)` 的 `plugins` 中加入本目录（相对配置文件的路径或绝对路径均可）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./packages/opencode-compact-lite"]
}
```

或者从仓库安装：

```sh
opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-compact-lite"
```

首次加载 Desktop GUI 部分时，OpenCode 会请求确认插件的 `server-rpc` 权限。配置变更与插件重载由 OpenCode 热处理，无需重启服务。

## 配置面板

打开 **Settings → Compact Lite**，也可以从窗口右上角标题栏入口打开：

- 标题栏右上角 **压缩** 按钮（图标 + 短标签，与用量看板 **用量** 入口使用同一原生标题栏样式，悬停提示 **打开 Compact Lite**）：在会话中点击会切换会话侧边栏面板（右侧面板标签 **Compact Lite**）；在没有打开会话时点击则打开 Settings 设置页。
- 命令面板中的 **Compact Lite: 在侧边栏打开设置** 或斜杠命令 `/compact-lite-panel`：在会话侧边栏面板中打开。
- 原设置页命令：**Compact Lite: 打开设置**，斜杠命令 `/compact-lite`。

设置页与会话侧边栏面板使用同一套 OpenCode Desktop 原生控件：

- 布尔项为开关；模式为下拉选择；数值为文本输入框；不使用滑块。
- 文本输入框直接读取宿主 `Editor` 的当前文本，并将 `Editor.Version()` 放入渲染 memo 的版本中；输入时不由插件回调触发重绘，保留光标、选区、输入法组合和焦点。
- 所有修改先保存在本地草稿中，不会立即生效。
- 点击底部 **保存** 后统一校验并一次性提交；校验失败时对应输入框标红且不提交。
- **还原更改** 放弃草稿，恢复为当前已保存的配置。
- 所有开关默认关闭。配置全局一份，保存在服务端插件 storage 中；修改后热生效。

### 配置项

| 功能 | 配置键 | 默认值 | 说明 |
| --- | --- | --- | --- |
| F1 | `early.enabled` | `false` | 是否启用提前压缩 |
| F1 | `early.mode` | `betweenSteps` | `betweenSteps`：会话中（步骤之间）；`beforeTurn`：会话前（发送消息时） |
| F1 | `early.thresholdRatio` | `0.35` | 触发阈值，占模型输入窗口比例，`0.01–0.99` |
| F2 | `idle.enabled` | `false` | 是否启用空闲延迟压缩 |
| F2 | `idle.delayMinutes` | `80` | 会话结束进入空闲后等待的分钟数，非负 |
| F2 | `idle.thresholdRatio` | `0.1` | 空闲时的触发阈值，`0.01–0.99` |
| F2 | `idle.recentActiveMinutes` | `1440` | 最近活跃窗口（分钟）；`0` 表示不限制 |
| F3 | `selfTool.enabled` | `false` | 是否注册 `compact_context` 工具 |
| F3 | `selfTool.mode` | `afterTurn` | `betweenSteps`：会话中；`afterTurn`：会话后 |
| F3 | `selfTool.delaySeconds` | `0` | 仅会话后模式使用；非负整数秒 |

## 行为说明

### F1 提前压缩

- 占用率估算：读取当前活动上下文消息，以最近一条 assistant 消息的原生 token 用量为锚点，加上其后消息的字符估算（约 4 字符 / token），再除以模型输入窗口。和 OpenCode 原生判断一样是估算值。
- 会话中（`betweenSteps`）：通过 OpenCode 的 `experimental.step` hook 在每个模型步骤前检查；达到阈值后排队原生压缩，压缩在下一步模型调用前执行。
- 会话前（`beforeTurn`）：真实用户消息在 `prompt` hook 中、消息被接收前检查；synthetic/agent 注入消息在新执行的首个 `experimental.step`（`first === true`）中、消息交付模型前检查。达到阈值先排队压缩，再处理本轮输入。
- 如果检查时模型正在流式输出，不会打断当前调用；压缩在下一个步骤边界或空闲边界生效。
- 防循环：压缩完成后记录压缩后的 token 基线。下次触发需同时达到阈值和“基线 + 模型窗口的 5%”，避免原生保留尾部本身高于阈值时反复压缩。
- **保留尾部**：由 OpenCode 原生压缩配置 `compaction.keep.tokens` 决定，插件不提供尾部比例设置，也不修改该配置。

### F2 空闲延迟压缩

- 只监听插件/F2 开启之后新结束的会话事件并计时，不扫描、不补压已有会话；服务重启后定时器丢失且不补压。
- 计时期间会话重新开始执行则取消本次计时，下次结束后重新计。
- 到点时依次确认：会话仍存在且空闲、未归档、没有暂存回退（revert）、没有压缩进行中、没有 F3 待办、最近活动时间在 `recentActiveMinutes` 内（`0` 不限制）、上下文占用达到 `thresholdRatio`。全部满足才执行一次原生压缩。
- 压缩本身作为控制类执行也会产生执行结束事件，但压缩结束后没有新的模型步骤；只有自上次压缩后出现过 `session.step.ended` 才重新安排空闲计时，避免循环压缩。
- 修改延迟分钟数时，对当前正在计时的会话按新延迟重新计时；关闭 F2 清空所有计时器；重新开启不补历史会话。

### F3 模型主动压缩

- 开关开启时通过 `ctx.tool.transform` 注册工具 `compact_context`，无参数，描述仅有 `Request native context compaction.`，不添加任何上下文注入或系统提示词。
- 会话中（`betweenSteps`）：工具执行时立即调用原生压缩（`delivery: steer`），压缩在工具返回后的下一步前执行。
- 会话后（`afterTurn`）：工具只记录该会话的待办；当前执行结束进入空闲后，等待 `delaySeconds` 秒执行一次原生压缩。
- 多次调用合并为一次；若等待期间有其他原生压缩成功完成，则视为已满足并清除待办。
- 若延迟等待期间用户发来新消息（新的执行开始），直接取消该待办。
- 待办只存在内存中，重启丢失。
- 关闭 F3 或从“会话后”切到“会话中”会清除待办；关闭 F3 会从工具注册表移除工具；修改无关配置不会重新加载工具。

### 全局配置同步

- `ctx.storage` 是配置的唯一事实来源；hook、事件、定时器、工具执行和 RPC `getConfig` 前都会从 storage 同步配置，保存后的配置无需重启即可生效。
- `updateConfig` 会把新配置广播给同一进程内的其他 plugin 实例（例如其他工作区/location），立即更新其 F1 状态、F2/F3 计时器以及 F3 工具注册；跨进程或重启场景由 storage 读取兜底。
- 修改 F1 开关、阈值或模式会清除旧的压缩后基线，避免旧回差阻碍新阈值；延迟修改会重新安排正在计时的 F2/F3 计时器。

## 已知限制

- OpenCode 原生压缩不提供按次设置保留尾部或压缩区间的能力，因此不实现“保留尾部比例”。原生尾部由 `compaction.keep.tokens` 全局配置控制。
- F1“会话中”依赖 OpenCode 2.6.x 的 `experimental.step` hook（OpenCode 内置 goal 插件也使用该 hook）。若后续版本移除或改名，需要适配。
- 占用率是估算值，可能和提供商实际计费 token 有偏差；提供商未返回 token 用量时退化为纯字符估算。
- F2/F3 的定时器与待办只在内存中，服务重启后丢失；原生自动压缩仍作为兜底。
- Desktop GUI 插件 API 在 OpenCode 2.6.x 中标注为 experimental，目标契约为 `1.22`。

## 开发与测试

```sh
pnpm install
pnpm --filter opencode-compact-lite test
```

或在本目录：

```sh
node --test test/*.test.mjs
```

测试覆盖：

- `test/helpers.test.mjs`：配置默认值、校验、时间换算、阈值与 5% 回差、占用率估算、会话忙碌与活跃窗口。
- `test/plugin.test.mjs`：使用内存 fake plugin context 验证 RPC 配置读写与持久化、工具注册/移除、F1 两种时机与防重复、F1 `beforeTurn` 对 synthetic/agent 首步的覆盖、F1 配置变更清除旧基线、跨实例配置广播与 storage 回读、F2 延迟/阈值/旧会话不扫描/活跃窗口/取消计时/不循环、F3 两种模式/合并/满足清除/新消息取消/清理释放。
- `test/gui.test.mjs`：使用 fake GUI 宿主验证设置页、侧边栏面板与标题栏 **压缩** 入口注册；输入框直接读取宿主 `Editor` 并在修改后实时更新校验与按钮状态；非法输入标红且不提交；修改保持本地草稿直到保存；保存统一提交全部字段；服务端错误保留草稿；标题栏入口按是否有会话切换面板或设置页。

实现文件：

```text
packages/opencode-compact-lite/
├── package.json
├── gui/
│   ├── plugin.toml      # Desktop GUI 插件清单（contract 1.22, capability server-rpc）
│   └── init.js          # Settings → Compact Lite 页面、会话侧边栏面板、标题栏入口与命令
├── src/
│   ├── index.js         # server 插件：配置、hook、事件监听、定时器、工具、RPC
│   ├── rpc.js           # RPC 契约：compact-lite.getConfig / updateConfig / changed
│   └── helpers.js       # 无运行时依赖的纯函数
├── test/
└── README.md
```

## 验证记录

- 自动化测试：35 个测试全部通过（`node --test test/*.test.mjs`；含 5 个 GUI 行为测试）。
- OpenCode 2.6.6 独立临时服务（`opencode serve --print-logs`，隔离 HOME/数据目录）实机验证：
  - 插件被识别并激活：`/api/plugin` 返回 `id: "compact-lite"`，`features: { server: true, rpc: true, gui: true }`，状态 `active`。
  - `POST /api/rpc/compact-lite/getConfig` 返回默认配置（三个开关均为 `false`）。
  - `POST /api/rpc/compact-lite/updateConfig` 可保存配置并立即生效；非法配置由 RPC 输入校验拒绝（`rpc.invalid_input`）。
  - 重启独立服务后再次读取配置，已保存的值仍然保留。
  - 成功创建测试会话（未调用真实模型，未执行真实压缩）。
- F3 真实模型自主调用验证（OpenCode 2.6.6 独立临时服务 + 测试模型，隔离 HOME/数据目录）：
  - F3 开启后模型在真实对话中自主调用 `compact_context`；`afterTurn` 与 `betweenSteps` 两种模式均触发了 OpenCode 原生压缩。
  - `afterTurn`：会话执行成功结束后排队原生压缩，观察到 `session.compaction.started → delta → ended`，生成原生压缩摘要；压缩执行结束后未再循环触发。
  - `betweenSteps`：工具调用成功后立即将原生压缩加入队列，压缩在当前轮次下一步前执行（`session.compaction.started → ended`），随后模型继续完成回复。
- F1 真实模型触发验证（OpenCode 2.6.7 独立临时服务 + 真实模型，隔离 HOME/数据目录；测试时临时将 F1 阈值设为允许的最小值 `0.01`，其余开关关闭，未改动默认配置）：
  - `betweenSteps`：第一轮回复后的上下文达到阈值；第二轮开始前插件排队并触发原生压缩，生成压缩摘要，随后模型基于摘要正常完成第二轮回复；第三轮继续对话未再次触发压缩。
  - `beforeTurn`：第一轮不触发压缩；第二轮发送消息时在模型处理前触发原生压缩，摘要只包含第一轮内容；第三轮未再次触发压缩。
  - `beforeTurn` synthetic 轮次：第一轮后发送 synthetic 消息（无真实用户 prompt），在 synthetic 消息交付模型前触发原生压缩，摘要不包含 synthetic 内容，模型随后正常回复 synthetic 请求。
  - 跨 location 配置更新：在一个 location 通过 RPC 保存 F1 配置（另一 location 的插件实例此前已按关闭配置加载），在另一 location 的会话中发送 synthetic 消息后按新配置触发原生压缩。
- 尚未完成的手工验证：在 Desktop 实际打开 **Settings → Compact Lite**、标题栏右上角 **压缩** 入口与侧边栏面板，检查入口显示、输入框可正常输入、布局与按钮交互；以及使用真实长会话触发 F2 压缩（涉及真实模型调用）。

## 许可

[MIT](../../LICENSE)
