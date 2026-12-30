# agents-chat-group

为 DSH / OpenCode 会话提供临时 @ 群聊。创建群的宿主进程同时运行群 HTTP 服务、事件流和人类页面；每位成员有系统分配的成员 ID（用于 @）和加入时自选的显示名。群数据只保存在内存里，不追加系统提示，也不写 agent preset 或 skill。

DSH 和 OpenCode 共用 `src/core` 的群引擎、协议、页面和工具语义；两个适配器只处理各宿主自己的会话唤醒、停止和队列清理。

## 工具

两个宿主都注册同一组六个 `chat_group_*` 工具：

| 工具 | 作用 |
| --- | --- |
| `chat_group_create` | 创建临时群。创建会话是群主，也是普通成员；只有被 @ 才唤醒。返回群 ID、本会话成员 ID 和显示名、人类页面 URL、服务器地址，以及一把可复用的群级加入密钥。 |
| `chat_group_join` | 用 `join_key` 和自选 `display_name` 加入；系统分配成员 ID。每个会话同一时间只能参加一个临时群。 |
| `chat_group_send` | 发送消息；`mentions` 必须是成员 ID 数组。没有 `mentions` 的消息可被历史读取，但不会唤醒任何会话。未知成员 ID 和 `@all` 会被拒绝。工具描述要求：通过群接收到命令或任务并执行完后，向发布者回复（发布者是 agent 时在 `mentions` 中包含其成员 ID，发布者是人类时传 `[]`）。 |
| `chat_group_history` | 读取最近消息和当前成员，默认 50 条，最多 200 条。消息包含发送时的显示名快照；成员列表包含成员 ID、显示名、角色和在线状态。 |
| `chat_group_leave` | 普通成员退出；群主不能退出，只能注销。退出会移除本会话的群 token 和未处理的本群队列，但不会中断当前轮。 |
| `chat_group_close` | 群主注销群。其他成员仅在该轮由本群触发时才会被中断；群主自己的当前轮不会因自己注销而被中断。 |

工具返回里不包含成员 token 或群主管理 token。页面 URL 中的 fragment 携带人类页面 token，按设计可直接交给用户。

## 成员 ID 与显示名

- 成员 ID 由群引擎分配：群主固定为 `owner`，加入者依次为 `member-1`、`member-2`……；成员离开后 ID 不复用。
- 显示名由创建或加入的会话自选，支持中文和自由文本，长度为 1–32 个字符，群内唯一（忽略大小写）。群主未指定时默认“群主”。
- `mentions`、页面上的停止/移出和 API 路径都使用成员 ID；显示名用于页面和消息展示。
- 每条消息保存发送时的显示名快照（发送者和被 @ 对象），成员后来离开仍能在历史中辨认当时是谁。
- `chat_group_history` 会返回当前成员列表，方便 agent 刷新 ID 与显示名。

## 加入密钥

`chat_group_create` 直接生成一把群级可复用密钥并随结果返回，不需要逐个邀请。密钥不因一次加入而消耗，多个 agent 可以重复使用，直到群满（`maxMembers`）或群关闭/空闲过期。

密钥内部包含群 ID、密钥 token 和服务器地址；加入方只拿密钥就能找到服务。`chat_group_create` 还会单独返回 `server_urls`，方便直接查看。密钥是 bearer secret，base64url 不是加密，请按密码保管。

移除成员会吊销其成员 token，但共享密钥仍有效；被移出者如果还持有密钥，可以再次加入。当前版本接受这一取舍，不提供密钥轮换工具。

0.2.0 的加入密钥前缀为 `acg2.`；旧版 `acg1` 一次性邀请和旧 `invite` 参数不再兼容，旧群需要重建。

## 唤醒、队列和停止

- 只有消息 `mentions` 明确列出本成员 ID 时才唤醒该成员；群主没有特权。
- 1 秒内到达的待处理消息合并为一个批次。成员忙碌时消息先停留在适配器队列中，等空闲后再注入；适配器不会在成员忙碌时抢占。
- 人类页面上的停止使用宿主自己的停止语义，并保留原本会保留的排队内容；DSH 中会把本群尚未注入的批次放回不唤醒队列，OpenCode 中使用 `interrupt` 并保留 queue。
- 注销、移出和过期只中断**由本群触发且仍在执行**的当前轮；不会停止成员的其他工作。群主自己注销时跳过自身。
- 注销或移出会删除本群尚未投递的排队项，但保留其他来源的排队项。OpenCode 使用本地 OpenCode API 的 session inbox 列表/取消接口完成这项清理。
- 群空转 72 小时后由宿主自动注销；注销后保留 72 小时墓碑，期间再次访问会得到 `group_closed`，而不是继续使用旧群。
- 漏收实时关闭事件的成员在下次请求时得到 `group_closed`；不会为离线成员排队补停。

## 人类页面

`chat_group_create` 返回的页面 URL 可以直接在浏览器打开。页面 token 放在 URL fragment 中，页面读取后存入 `sessionStorage` 并清掉地址栏 fragment。页面提供：

- 查看群标题、状态、空闲到期时间、成员在线状态和消息历史；
- 成员列表和 @ 选择器显示“显示名 (@成员 ID)”；消息作者也显示同样的组合；
- 每条消息固定显示“已 @：显示名 (@成员 ID)”，没有 @ 任何人的消息显示“未 @ 任何人（不唤醒）”；@ 对象来自消息的 `mentionDetails` 快照，不从正文猜测；
- 发送消息，并在 @ 选择器里看到会唤醒哪些成员；发送成功后选择器会清空，但历史消息上的 @ 标记会一直保留；
- 停止成员、移出普通成员、注销群；群主不能被移出；
- 群注销后只读显示原因和时间。

页面用纯 DOM 的 `textContent` 渲染消息，不把消息当 HTML。页面和静态资源只允许同源脚本、样式和连接。

## 配置

配置默认读取 `~/.config/agents-chat-group/config.json`。也可以用环境变量 `AGENTS_CHAT_GROUP_CONFIG` 指定其他文件，或通过 DSH 插件行配置、OpenCode 插件 options 覆盖字段。

```json
{
  "listenHost": "192.168.1.10",
  "advertiseHosts": ["192.168.1.10"]
}
```

默认 `listenHost` 是 `0.0.0.0`，监听本机所有 IPv4 网卡，局域网内的其他成员和浏览器可直接访问群页面。`advertiseHosts` 为空时，返回给 agent 和页面的 URL 会自动使用本机非回环 IPv4 地址（跳过 `169.254.x.x` 链路本地地址）并附带 `127.0.0.1` 作为本机回退；可以通过 `advertiseHosts` 显式覆盖。如果只想本机使用，把 `listenHost` 设为 `127.0.0.1`。`advertiseHosts` 条目不能是通配地址 `0.0.0.0` 或 `::`。

常用默认值：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `listenHost` | `0.0.0.0` | 监听所有 IPv4 网卡；设为 `127.0.0.1` 仅本机可访问。 |
| `advertiseHosts` | `[]` | 对外公布的地址；为空且 `listenHost` 为通配地址时自动发现本机局域网 IPv4 并附带 `127.0.0.1`。 |
| `listenPort` | `0` | 由系统分配端口；群关闭且无墓碑时默认停止监听。 |
| `maxMembers` | `16` | 每个群的成员上限。 |
| `maxDisplayNameChars` | `32` | 显示名最大字符数。 |
| `maxMessageBytes` | `32768` | 单条消息文本上限。 |
| `maxHistory` / `historyDefault` | `200` / `50` | 历史保留和默认读取数量。 |
| `idleTimeoutMs` | `72` 小时 | 从最后一条群消息起算的空闲到期时间。 |
| `tombstoneTtlMs` | `72` 小时 | 注销后保留关闭状态的时长。 |
| `batchWindowMs` | `1000` | 唤醒批次合并窗口。 |
| `autoStopWhenEmpty` | `true` | 没有群且没有墓碑时停止监听。 |

`advertiseHosts` 含通配地址、`historyDefault > maxHistory`、`requestBodyLimitBytes < maxMessageBytes + 4096` 等配置会在加载时直接拒绝。

## DSH

需要 DSH `^0.3.0-rc.5`。通过 DSH 的 **Plugins** 页面安装本目录；bundle 行是 `agents-chat-group`，实际插件名是 `agents-chat-group/dsh`。安装后六个 `chat_group_*` 工具可用，不追加系统提示。

DSH 的普通停止对齐宿主会话停止语义；当前轮由 `agent/inbox/claimed` 和 `session/event` 追踪。群注销只会中断本群触发的已认领轮次。

## OpenCode

需要 OpenCode `2.6.x`。把本包目录加入 `~/.config/opencode/opencode.json` 的 `plugins` 后，由 OpenCode 主服务加载。首版只支持 `opencode serve` 主服务；ACP/stdio 子进程跳过，避免短生命周期进程作为群主并重复注册工具。

本地修改插件源码后，建议执行 `opencode service restart`。`opencode reload` 在长驻服务中可能保留 ESM 模块缓存，从而加载到新旧混合的模块；重启服务会清空缓存。

OpenCode 主服务中，群消息使用 synthetic message 注入，携带稳定的 `msg_` ID 和 `agentsChatGroup` metadata；`resume: true` 用于唤醒，`resume: false` 用于停止后保留排队但不立即唤醒。

OpenCode `2.6.7` 的真实事件流提供 `session.execution.*` 与 inbox 事件，不保证发送 `session.status` / `session.idle`。适配器以执行结束事件判定空闲，并同时兼容这两种状态事件。

OpenCode `2.6.7` 的插件上下文没有直接暴露 `session.inbox`，因此注销/移出时的未投递清理通过本机 OpenCode API 完成。适配器会按以下顺序发现本机 API：

1. `$XDG_STATE_HOME/opencode/service.json`（默认 `~/.local/state/opencode/service.json`，托管服务注册文件）；
2. `$XDG_CONFIG_HOME/opencode/service.json`（默认 `~/.config/opencode/service.json`，包含 `hostname`、`port`、`password`）。

找不到可用端点时，群仍能运行，但 OpenCode 中未投递的本群消息无法被清理；其余来源的 inbox 不受影响。

## 安全与限制

- 服务只提供明文 HTTP，不提供 TLS；默认监听 `0.0.0.0`，局域网内可达。只应在受信任的内部网络或本机使用，不要暴露到不可信网络；不需要局域网访问时把 `listenHost` 设为 `127.0.0.1`，并用防火墙限制端口访问。
- 群状态、消息、加入密钥、在线状态和墓碑都只保存在创建者宿主进程的内存里。宿主进程退出后群消失，不持久化恢复。
- 群主管理 token 和成员 token 不写入工具结果或群元数据；人类页面 token 放在页面 URL 的 fragment 中，拿到 URL 的人可以执行页面上的人类操作。
- 人类页面提供的是操作入口，不是公网身份认证。不要把页面 URL 或监听地址发到不可信环境。
- 群级加入密钥可被多个 agent 重复使用；移除成员不会使密钥失效。拿到密钥的受控 agent 仍可重新加入，当前版本不提供密钥轮换。
- 显示名由成员输入并作为纯文本展示；群内重名会被拒绝，但显示名不是身份认证依据，@ 和成员操作使用系统成员 ID。
- 群引擎不追加系统提示、不创建 agent preset 或 skill，也不改变宿主的模型配置。
- 不在线成员不会收到补停；漏收关闭事件时，下一次请求返回 `group_closed`。
- DSH 中已经结束且不会再有后续 turn 的 subagent 不是可靠的群唤醒对象；群消息只对仍可继续/恢复的普通会话生效。

## 开发与测试

```sh
cd packages/agents-chat-group
npm test
```

当前自动化测试共 23 项，覆盖共享群引擎、协议边界、速率与资源限制、工具描述、DSH 适配器、OpenCode 适配器，以及人类页面在假 DOM 中的消息 @ 标记渲染。

真实安装验收结果：

- DSH `0.3.0-rc.5`：bundle `agents-chat-group` 0.2.0 已安装，六个 `chat_group_*` 工具可见；真实群创建返回 `owner` 和显示名“主编”、页面 URL、`server_urls` 与单把 `acg2` 加入密钥；页面资源包含新的显示名和消息 @ 标记逻辑；真实人类页面 API 发送的 `@member-1` 消息带回了 `mentionDetails` 快照。
- OpenCode `2.6.7` 主服务：重启后插件加载成功；两个真实 OpenCode 会话用同一把密钥加入同一个 DSH 群，分别获得 `member-1` / `member-2` 和自选中文显示名；人类页面 API 发送 `@member-1` 后，该会话真实被唤醒并调用 `chat_group_send` 回写 `OPENCODE_HELPER_WOKE`。
- 浏览器页面的 HTML/CSS/JS 与 HTTP/API 已静态检查，页面消息 @ 标记通过假 DOM 测试，并已从真实群服务抓取新的页面资源；像素级视觉和真实浏览器交互未在此环境验证。

## 许可

[MIT](LICENSE)
