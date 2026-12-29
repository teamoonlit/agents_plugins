# opencode-usage-dashboard

为 OpenCode Desktop `2.6.7+` 提供的原生 **用量看板** GUI 插件（插件 id `usage-dashboard`，GUI 插件契约 `1.23`）。

它在会话侧栏增加一个「用量看板」面板，直接通过 OpenCode 的 GUI 插件服务读取会话、消息与 MCP 数据，无需额外的本地服务或构建步骤。

## 功能

- **会话列表**：跨项目会话、搜索、项目过滤、子会话展开、运行中状态、Token 合计、缓存命中、估算成本、相对时间；默认手动刷新，可选 5 秒 / 10 秒自动刷新（仅在面板和窗口均可见时运行）。
- **汇总卡片**：总 Tokens、缓存命中率、成本、生成速率（含 P95）、TTFT P95、思考速率；按 3 列 × 2 行紧凑排列，窄面板自动改为 2 列。
- **性能趋势图**：速度、延迟、缓存命中率三张紧凑图表同时展示，可分别勾选显示 / 隐藏。
  - 按轮次 / 按消息切换；最近 100 条 / 全部切换（默认最近 100 条，按当前视图的轮次或消息计数）；速度图可选思考速率，延迟图可选 TTFT 与本轮耗时。
  - 思考速率中缺失 / 为 0 的点按前后非零值线性插值连接，不会回落到 0 形成尖刺。
  - 多张趋势图共享横轴缩放与悬停：放大 / 缩小、左右平移、重置；悬停任一图都会在下方读出该点实际数值（生成 / 思考速率、TTFT、耗时、命中率、成本、Tokens）。
  - 低命中轮次（某步命中率 `< 30%` 且输入侧 tokens `≥ 1000`，并排除会话首步）会标红提示。
- **Token 构成图**：最近 100 条 / 全部，可勾选显示 / 隐藏；独立缩放与悬停，读出输出、思考、输入、命中读取、合计、命中率、成本、模型与时间。
- **明细列表**：可展开的轮次 / 逐条明细，展示 TTFT、思考窗口、生成窗口、端到端延迟、Token 分量、成本等。
- **时间显示**：所有时间戳按宿主本地时区（通过 `System.UtcOffset(ms)` 获取偏移）换算，不依赖插件运行时默认的 UTC 时区。
- **MCP 状态**：看板工具栏显示整体连接状态，点击打开弹层查看当前目录、每个服务器的状态与错误，支持滚动与手动刷新。

## 安装

需要 **OpenCode Desktop `2.6.7` 或更新版本**（GUI 插件契约 `1.23`；`2.6.6` 的 `1.22` 宿主可加载，但建议升级到 `2.6.7`）。

本地克隆本仓库后，在 OpenCode 配置 `opencode.json(c)` 的 `plugins` 中加入该包目录（相对配置文件的路径或绝对路径均可）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./packages/opencode-usage-dashboard"]
}
```

或者从仓库安装：

```sh
opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-usage-dashboard"
```

打开 **Settings › Extensions › Plugins** 确认 `usage-dashboard` 已加载；如果之前打开过旧版本，在该页点一次 **Reload**（或重新打开 Desktop）。

## 打开面板

打开一个会话后，任选其一：

- 标题栏的 **用量** 按钮
- `Ctrl+Shift+U`
- 命令面板：**打开用量看板**
- 侧栏 `+` 菜单：**用量看板**

## 指标口径

所有指标公式与阈值定义见 [`docs/METRICS.md`](docs/METRICS.md)。权威实现是 [`gui/metrics.ts`](gui/metrics.ts)；修改公式或阈值时，请同步更新文档与测试。

## 数据来源

插件通过 `ctx.GetService("Server")` 读取运行中的 OpenCode 服务：

- `Server.Resource`：同步缓存 GET，用于项目、会话、活跃会话、模型价格、MCP 状态与配置。
- `Server.RequestAsync`：分页拉取会话消息（assistant / user / synthetic）并在本地做增量合并。

不探测端口、不读取 `service.json`，也不依赖任何外部看板服务。会话列表与分析数据来自 OpenCode 2.6.7 的以下接口，返回结构已在 2.6.7 上核对：

- `GET /api/project`（数组）
- `GET /api/session`、`GET /api/session/active`
- `GET /api/session/:id/message`（`{ data, cursor }` 分页）
- `GET /api/model`（`{ location, data }`）
- `GET /api/mcp`（`{ location, data }`）、`GET /api/config`（配置文档数组）

## 目录

```text
packages/opencode-usage-dashboard/
  package.json          # name: opencode-usage-dashboard；exports["./gui-experimental"] -> gui/plugin.toml
  gui/
    plugin.toml         # 插件清单（id: usage-dashboard，contract: 1.23）
    init.ts             # defineWindow：命令、菜单、标题栏、MCP 弹层、面板、热状态、自动刷新
    dashboard.ts        # 声明式 UI 渲染（工具栏、会话列表、卡片、图表、明细、MCP 弹层）
    state.ts            # 面板状态、刷新 / 时间线加载、时间线缓存、宿主会话映射
    charts.ts           # 横轴缩放 / 平移窗口计算与趋势行派生
    components.ts       # 通用 UI 组件（卡片、键值行、chip、读出项）
    data.ts             # REST 路径 / 解析、指标时间线构建、消息分页与增量刷新
    metrics.ts          # 指标计算（与 docs/METRICS.md 对应）
    format.ts           # 数字 / 时间格式化、低命中判定、P95
    tsconfig.json       # 继承 @opencode/plugin/gui-experimental/tsconfig.json
  docs/METRICS.md       # 指标口径说明
  test/                 # Node 内置测试运行器测试
  README.md
  LICENSE
```

## 开发

需要 Node.js `24+`（直接运行 `gui/*.ts` 依赖 Node 原生 TypeScript 类型擦除）与 pnpm。

在仓库根目录：

```sh
pnpm install
pnpm --filter opencode-usage-dashboard typecheck
pnpm --filter opencode-usage-dashboard test
```

或在包目录中：

```sh
npm run typecheck
npm test
```

测试覆盖：

- `test/metrics.test.mjs`：Token 分量、TTFT（`time.firstToken` 优先与回退）、思考速率阈值、分档定价 / 成本回退、加权聚合、轮次与分位数。
- `test/data.test.mjs`：REST 路径与解析、MCP 状态合并、分页拉取与增量合并、时间线 / 轮次构建。
- `test/charts.test.mjs`：图表窗口、缩放 / 平移、趋势行、低命中判定、格式化。
- `test/state.test.mjs`：状态默认值、宿主会话映射、手动刷新与错误处理、时间线缓存。
- `test/gui.test.mjs`：使用 `@opencode/ui` 测试替身渲染面板与 MCP 弹层，覆盖卡片网格、四张图表、悬停读出、显隐开关、缩放 / 平移、会话展开与刷新。
- `test/init.test.mjs`：插件注册项、命令 / 菜单、路由会话与可见性信号、热状态持久化。
- `test/plugin.test.mjs`：清单、包导出、文档与相对导入的一致性校验。

## 兼容性与限制

- 目标为 OpenCode Desktop `2.6.7` 的 GUI 插件契约 `1.23`。2.6.7 相对 2.6.6 的插件增量只在音频 / 视频服务（`Audio.Position` / `Audio.Seek` / `Audio.SetRate`、`Video.SetRate` 等），本插件使用的接口没有破坏性变化；实测 `2.6.7` 的 REST 返回结构、消息字段与模型定价结构保持不变。
- GUI 插件 API 在 OpenCode 2.6.x 中仍标注为 experimental；后续版本如调整 API 或界面 token，需要相应适配。
- 会话列表 / 会话汇总的 Token 合计来自会话级累计，包含压缩、标题生成等用量；性能趋势与明细时间线只统计非零 Token 的 assistant 步骤（压缩等消息不是 assistant 步骤）。两者可能存在已知的小额差异。
- 成本在 OpenCode 2.2+ 不再持久化到消息 / 会话（原始 `cost` 常为 `0`），因此使用 `/api/model` 定价估算；旧会话若存在正值 `cost` 仍优先使用上游值。
- MCP 状态以 `/api/mcp` 的实时返回为准；仅在配置中出现但运行态未返回的服务器会按配置显示为「已禁用」或「未知」。

## 许可

[MIT](LICENSE)
