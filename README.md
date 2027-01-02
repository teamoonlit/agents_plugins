# compact-lite plugins

仓库：[teamoonlit/agents_plugins](https://github.com/teamoonlit/agents_plugins)

插件工作区（pnpm workspace）。当前包含的包：

| 包 | 说明 |
| --- | --- |
| [`dsh-compact-lite`](packages/dsh-compact-lite) | 在模型请求前、空闲时或模型调用 `compact_context` 时提前压缩长会话（DSH）。 |
| [`opencode-compact-lite`](packages/opencode-compact-lite) | 为 OpenCode 2.6.x 提供提前、空闲延迟和模型主动请求的原生压缩，附带 Desktop 原生设置页。 |
| [`opencode-deepseek-search`](packages/opencode-deepseek-search) | 为 OpenCode 2.6.x 接入 DeepSeek 网页搜索与抓取：原生 `websearch` provider，`webfetch` 失败时用 DeepSeek Fetch 兜底，自动使用 `service.json` 代理。 |
| [`opencode-usage-dashboard`](packages/opencode-usage-dashboard) | 为 OpenCode 2.6.7 Desktop 提供原生用量看板：会话 Token / 生成速度 / 延迟 / 缓存命中 / 成本、可缩放趋势图与 MCP 状态弹层。 |
| [`agents-chat-group`](packages/agents-chat-group) | 为 DSH / OpenCode 会话提供临时 @ 群聊：共享群引擎、事件流和人类页面，群只保存在创建者宿主内存中。 |

## 安装

### dsh-compact-lite

支持 DSH `^0.3.0-rc.4` 与 `^0.4.0-rc.2`。F1 可选择在每个 step 前（默认 step 间压缩）或仅新轮次首个 step 前（轮次间压缩）触发。克隆仓库后，在 DSH 的 **Plugins** 页面选择 **Add plugin**，安装 `packages/dsh-compact-lite` 目录。安装并启用后，在插件页直接修改设置，保存后立即生效。

每次压缩会额外发起一次摘要请求；原生自动压缩与 `/compact` 保持可用。完整设置、行为与限制见 [`REQUIREMENTS.md`](packages/dsh-compact-lite/REQUIREMENTS.md)。

### opencode-compact-lite

需要 OpenCode `2.6.x` Desktop。将 `packages/opencode-compact-lite` 加入 OpenCode 配置的 `plugins`，或使用 `opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-compact-lite"` 安装。启用后在 Desktop **Settings → Compact Lite**、标题栏右上角 **压缩** 入口（与用量看板的 **用量** 入口同为原生标题栏按钮）或会话侧边栏面板中配置，所有开关默认关闭。

完整设置、行为与限制见 [`packages/opencode-compact-lite/README.md`](packages/opencode-compact-lite/README.md)。

### opencode-deepseek-search

需要 OpenCode `2.6.x`。将 `packages/opencode-deepseek-search` 加入 OpenCode 配置的 `plugins`，或使用 `opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-deepseek-search"` 安装。使用 DeepSeek API Key（`DEEPSEEK_API_KEY` 或已连接的 `deepseek` 凭据），默认选中 DeepSeek 搜索；`webfetch` 优先原生抓取，失败时调用一次 DeepSeek Fetch；自动使用 OpenCode `service.json` 中的代理配置。

完整配置、行为与限制见 [`packages/opencode-deepseek-search/README.md`](packages/opencode-deepseek-search/README.md)。

### opencode-usage-dashboard

需要 OpenCode Desktop `2.6.7` 或更新版本（GUI 插件契约 `1.23`）。将 `packages/opencode-usage-dashboard` 加入 OpenCode 配置的 `plugins`，或使用 `opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-usage-dashboard"` 安装。打开会话后通过标题栏 **用量**、`Ctrl+Shift+U`、命令面板 **打开用量看板** 或侧栏 `+` 菜单打开；首次使用或更新后在 **Settings › Extensions › Plugins** 点一次 **Reload**。

完整功能、指标口径与开发说明见 [`packages/opencode-usage-dashboard/README.md`](packages/opencode-usage-dashboard/README.md)，指标公式见 [`packages/opencode-usage-dashboard/docs/METRICS.md`](packages/opencode-usage-dashboard/docs/METRICS.md)。

### agents-chat-group

需要 DSH `^0.3.0-rc.5` 或 OpenCode `2.6.x`。DSH 通过插件管理器安装 `packages/agents-chat-group`；OpenCode 将 `packages/agents-chat-group` 加入 `~/.config/opencode/opencode.json` 的 `plugins`。两个宿主都注册六个 `chat_group_*` 工具，群由创建会话的宿主进程承载；成员有系统分配的 ID 和加入时自选的显示名，创建群直接生成一把可复用的群级加入密钥，只有被显式 `@` 成员 ID 的成员才会被唤醒。默认只监听回环地址，局域网使用需要在 `~/.config/agents-chat-group/config.json` 中配置 `listenHost` 和 `advertiseHosts`。

完整工具、页面、配置与限制见 [`packages/agents-chat-group/README.md`](packages/agents-chat-group/README.md)。

## 开发

DSH 测试针对本机已安装的 DSH 运行，Node.js 需满足 DSH 的要求：

```sh
DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh" pnpm test
```

OpenCode 插件测试使用 Node.js 内置测试运行器：

```sh
pnpm --filter opencode-compact-lite test
pnpm --filter opencode-deepseek-search test
pnpm --filter opencode-usage-dashboard typecheck
pnpm --filter opencode-usage-dashboard test
pnpm --filter agents-chat-group test
```

`pnpm test` 会递归运行 workspace 内各包的测试。GitHub Actions 使用 Node 24.22.3 运行 DSH 0.3.0-rc.4、opencode-compact-lite、opencode-deepseek-search 和 opencode-usage-dashboard 的测试与类型检查。

## 许可

[MIT](LICENSE)
