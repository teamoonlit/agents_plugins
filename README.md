# dsh-compact-lite

仓库：[teamoonlit/agents_plugins](https://github.com/teamoonlit/agents_plugins)

DSH 插件工作区（pnpm workspace）。当前包含的包：

| 包 | 说明 |
| --- | --- |
| [`dsh-compact-lite`](packages/dsh-compact-lite) | 在模型请求前、空闲时或模型调用 `compact_context` 时提前压缩长会话。 |

## 安装

需要 DSH `^0.3.0-rc.4`。克隆仓库后，在 DSH 的 **Plugins** 页面选择 **Add plugin**，安装 `packages/dsh-compact-lite` 目录。安装并启用后，在插件页直接修改设置，保存后立即生效。

每次压缩会额外发起一次摘要请求；原生自动压缩与 `/compact` 保持可用。完整设置、行为与限制见 [`REQUIREMENTS.md`](packages/dsh-compact-lite/REQUIREMENTS.md)。

## 开发

测试针对本机已安装的 DSH 运行，Node.js 需满足 DSH 的要求：

```sh
DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh" pnpm test
```

`pnpm test` 会递归运行 workspace 内各包的测试。GitHub Actions 使用 Node 24.22.3、DSH 0.3.0-rc.4 运行同一组测试。

## 许可

[MIT](LICENSE)
