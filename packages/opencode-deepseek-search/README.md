# opencode-deepseek-search

为 OpenCode 2.6.x 接入 DeepSeek 的网页搜索与网页抓取 API：

- **网页搜索**：把 [DeepSeek Search API](https://api-docs.deepseek.com/zh-cn/api/search/) 注册为 OpenCode 原生 `websearch` 的一个搜索提供方（provider id `deepseek`）。
- **网页抓取**：包装内置 `webfetch` 工具，**先用 OpenCode 原生抓取**；失败时用 [DeepSeek Fetch API](https://api-docs.deepseek.com/zh-cn/api/fetch/) 再试一次。
- **自动代理**：自动读取 OpenCode `service.json` 里的 `env` 代理配置；有就用，没有就不使用。

## 安装

需要 OpenCode `2.6.x`（本机验证版本 `2.6.7`）。

本地克隆后，在 OpenCode 配置 `opencode.json(c)` 的 `plugins` 中加入本目录（相对配置文件的路径或绝对路径均可）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./packages/opencode-deepseek-search"]
}
```

或者从仓库安装：

```sh
opencode plugin add "github:teamoonlit/agents_plugins#main::path:packages/opencode-deepseek-search"
```

插件加载后默认将 DeepSeek 设为 `websearch` 的当前 provider，无需手动选择；用户显式配置 `websearch.provider` 时仍以用户配置为准：

```jsonc
{
  "websearch": { "provider": "deepseek" }
}
```

如果不想改变默认 provider，可以在插件选项中设置 `"useAsDefault": false`，再在首次搜索时选择 DeepSeek，或通过上面的 `websearch.provider` 指定。

## 配置

### API Key

按以下优先级解析 DeepSeek API Key：

1. 插件选项 `apiKey`（可选，不推荐把明文密钥写入配置）
2. OpenCode 中已连接的 `deepseek` 集成当前激活的 Key 凭据
3. 环境变量 `DEEPSEEK_API_KEY`

都没有时不会发起请求，工具返回明确错误。插件日志不会输出 API Key。

### 插件选项

在 `opencode.json(c)` 的 `plugins` 中使用对象形式传入：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./packages/opencode-deepseek-search",
      "options": {
        "baseURL": "https://api.deepseek.com",
        "useAsDefault": true,
        "search": {
          "count": 10,
          "needContent": false,
          "localization": ""
        },
        "fetch": {
          "fallback": true,
          "timeoutMs": 60000
        }
      }
    }
  ]
}
```

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `apiKey` | 无 | 可选；覆盖集成凭据和环境变量 |
| `baseURL` | `https://api.deepseek.com` | DeepSeek API 地址；可带或不带 `/v1` 结尾，不能带查询串或片段 |
| `useAsDefault` | `true` | 是否把 `deepseek` 设为默认搜索 provider；显式 `websearch.provider` 优先 |
| `search.count` | `10` | 每次搜索返回条数，整数 1–50 |
| `search.needContent` | `false` | 是否请求网页正文（`need_content`）；开启后结果内容更大，注意上下文占用 |
| `search.localization` | `""` | 用于优先返回本地化搜索结果的 IP 地址；空字符串表示不传 |
| `fetch.fallback` | `true` | 原生 `webfetch` 失败时是否使用 DeepSeek Fetch 兜底 |
| `fetch.timeoutMs` | `60000` | DeepSeek Fetch 兜底请求超时（毫秒，≤300000）；模型给 `webfetch` 传了 `timeout` 时以 `timeout` 为准 |

非法配置会在日志中记录警告并整体回退默认值，不会阻塞插件加载。

### 自动使用 service.json 代理

如果 OpenCode 的 service 配置里有代理，插件发起的 DeepSeek 请求会自动使用它：

```sh
opencode service set env HTTPS_PROXY http://127.0.0.1:7890
opencode service set env NO_PROXY localhost,127.0.0.1
```

读取位置为 `$XDG_CONFIG_HOME/opencode/service.json`（默认 `~/.config/opencode/service.json`）的 `env` 字段：

- 支持 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`（大小写均可）以及 `NO_PROXY`；
- 按目标 URL 协议选择：`https` 用 `HTTPS_PROXY`，`http` 用 `HTTP_PROXY`，都没有时回退 `ALL_PROXY`；
- 遵守 `NO_PROXY`（精确主机、子域、`.domain` / `*.domain`、端口、通配符 `*`、IPv6）；
- `service.json` 没有代理配置时回退到服务进程环境变量中的同名变量；都没有则直连；
- 代理由 Bun `fetch` 的 `proxy` 请求选项传递，只作用于本插件对 DeepSeek Search/Fetch 的请求；OpenCode 原生 `webfetch` 保持自身行为。

## 行为说明

### `websearch`

通过 `ctx.websearch` 注册 provider `deepseek`（名称 `DeepSeek`），由 OpenCode 内置 `websearch` 工具调用。请求 `POST {baseURL}/v1/tools/search`，请求字段为 `query`、`count`、`need_content`，`localization` 非空时一并发送。`query` 必须是 1–10000 个 Unicode 字符且不能全空白。

结果字段映射到 OpenCode `WebSearch.Result`：

| OpenCode 字段 | 来源 |
| --- | --- |
| `url` | `url` |
| `title` | `title`；缺失时用 `url` |
| `content` | 默认用 `summary`；开启 `needContent` 时优先 `content`；再依次回退 `summary`、`snippet` |
| `time.published` | `date` 解析为毫秒时间戳；无法解析时省略 |

没有匹配结果时返回空数组，由 OpenCode 显示标准无结果提示。

### `webfetch`

插件通过 `ctx.tool.transform` 找到内置 `webfetch`，只替换其执行函数，保留原始输入 Schema（`url`、`format`、`timeout`）、输出 Schema、描述与权限流程。

1. 先调用原生 `webfetch`（OpenCode 的抓取、HTML 转 Markdown、重定向检查、响应大小限制、权限校验均沿用）。成功则直接返回，不调用 DeepSeek。
2. 原生失败且满足以下条件时，调用 `POST {baseURL}/v1/tools/fetch` **一次**：
   - 请求未被用户中止；
   - 不是权限被拒绝或修正；
   - URL 为不含凭据的 http/https 地址且（去掉片段后）长度不超过 8192。
3. 兜底成功返回 Markdown：

   ```jsonc
   {
     "output": { "contentType": "text/markdown", "output": "<Markdown 正文>" },
     "content": "<Markdown 正文>",
     "metadata": { "contentType": "text/markdown", "source": "deepseek", "title": "<页面标题（如有）>" }
   }
   ```

4. 兜底也失败时返回组合错误，包含原生失败原因和 DeepSeek Fetch 失败原因。兜底等待期间用户中止则直接传播中止错误，不再包装。

`fetch.fallback` 为 `false` 时完全不包装 `webfetch`。若当前 OpenCode 中找不到内置 `webfetch`，插件记录警告并禁用兜底，搜索 provider 仍正常注册。

## 权限

- 搜索仍走 OpenCode 原生 `websearch` 工具与 `websearch` 权限动作。
- 抓取仍由原生 `webfetch` 先做 `webfetch` 权限校验；权限失败不会触发 DeepSeek 兜底。
- 兜底请求在原生权限已通过并抓取失败之后才发生。

## 已知限制

- DeepSeek Fetch 只返回 Markdown；即使模型请求 `format: "text"` 或 `"html"`，兜底结果仍为 `text/markdown`。
- 搜索的 `count`、`need_content`、`localization` 是插件级配置，不能按单次 `websearch` 调用单独设置。
- 不自动重试：DeepSeek Search/Fetch 遇到 408、429 或 5xx 时直接报错，避免重复计费；可按需再次调用。
- 按 DeepSeek 文档，Search 与 Fetch 按成功请求次数计费；原生抓取成功后不会产生 DeepSeek 费用。
- 使用 Bun `fetch` 的 `proxy` 选项传递代理，具体支持的代理协议以运行时为准（HTTP/HTTPS 代理可用）。
- 依赖 OpenCode 2.6.x 内置的 `webfetch` 工具与 `ctx.websearch` / `ctx.tool` 扩展点；版本升级后如有改名需要适配。

## 开发与测试

```sh
pnpm install
pnpm --filter opencode-deepseek-search test
```

或在本目录：

```sh
node --test test/*.test.mjs
```

测试覆盖：

- `test/helpers.test.mjs`：配置默认值与校验、Endpoint 拼接、搜索结果映射、URL/查询校验、错误解析、权限错误识别、错误描述、兜底判定。
- `test/proxy.test.mjs`：`service.json` 读取、环境变量合并、代理 URL 规范化、协议选择、`NO_PROXY` 匹配、自动代理与进程环境回退。
- `test/deepseek.test.mjs`：API Key 优先级、Search/Fetch 请求头与请求体、代理与超时、用户中止、HTTP/业务错误、异常 JSON。
- `test/plugin.test.mjs`：provider 注册与默认选中、非法选项回退、搜索调用、`webfetch` 包装（成功不兜底、失败兜底一次、权限/中止/非法 URL 不兜底、组合错误、进度与超时、禁用兜底、缺少内置工具、清理还原）。

实现文件：

- `src/index.js`：插件入口、注册/清理
- `src/deepseek.js`：DeepSeek API 客户端与 Key 解析
- `src/proxy.js`：自动代理读取与选择
- `src/helpers.js`：纯辅助函数
