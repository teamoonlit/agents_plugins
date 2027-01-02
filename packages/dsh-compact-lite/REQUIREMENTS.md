# dsh-compact-lite 需求

> 给实现会话：先加载 `dsh-doc` 技能，按当前安装的 API 实现。本文件只定需求边界，不规定逐行代码。

## 目标

为 DSH Web profile 的长自动化会话补三个低侵入能力：

1. **自动提前压缩**：可配置触发比例与触发时机（每个 step 前，或仅新轮次首个 step 前），达到后在下一次模型请求前压缩旧历史。
2. **空闲自动压缩**：会话空闲且超过阈值时自动压缩，不必等用户再发消息。
3. **模型主动申请压缩**：会话可调用工具提出压缩请求，等 Agent 空闲后再执行。

插件只做“触发和调度”，摘要、日志锁、checkpoint、token 计量全部复用原生压缩后端。

## 范围

- 运行版本：DSH `^0.3.0-rc.4` 与 `^0.4.0-rc.2`，Web profile，目标模型为现有的大窗口模型。
- 形式：Host + Web client bundle，工作名 `dsh-compact-lite`；Host 负责压缩调度，client 只向 Plugins 的插件页提供直接显示的设置表单。
- 作用于所有能取到原生压缩引擎的会话；第一版不做按 preset/session 的白名单。
- 配置放在插件自己的 Config 中，改动不涉及 Agent preset 声明。

## 功能需求

### F1 自动提前触发

- 配置项 `thresholdRatio`，按当前模型的 `contextWindow × thresholdRatio` 计算触发线，用 `tokenMeter` 的当前用量判断是否达到。
- 配置项 `triggerMode`：`step`（默认）在每个 `agent/pre-step` 检查；`turn` 只在 `step === 1` 的新轮次首个 step 检查，跳过同一轮次内工具调用后的后续 step。
- 在 `agent/pre-step` 检查；达到阈值且当前低于原生压缩阈值时，在下一次模型请求前压缩一段安全的旧历史。
- 压缩区间必须：
  - 排除初始 system 节点；
  - 保持 tool call / tool result 成对，不能切在未配对调用之间；
  - 保留最近一段尾部（参考原生默认约 16%），避免一次压到底。
- 每次 `pre-step` 最多触发一次；压缩失败、正在压缩、找不到安全区间都只记录日志并继续，不阻断对话。
- 原生自动压缩仍然保留，作为安全兜底；插件不得禁用、替换或改写原生压缩后端。
- 这是“更早触发”，不是任意改原生阈值：配置高于原生实际阈值时，原生照常先触发；插件不保证把压缩推迟到更晚。

### F2 空闲自动压缩

- 配置项 `idleThresholdRatio`（与 F1 的 `thresholdRatio` 独立）和 `idleDelayMinutes`（分钟，可填小数，默认 90）。Agent 变为 idle 后开始计时；期间重新运行或销毁则取消计时。
- 经过延迟后仍空闲，且用量达到 `idleThresholdRatio` 对应阈值，就调用原生空闲压缩。
- 配置项 `idleMaxAgeMinutes`：按会话最新事件时间判断闲置时长，超过该时长的旧会话不压缩；`0` 表示不限制。默认 1440 分钟（24 小时）。
- 低于阈值时不因空闲而自动压缩。
- 空闲路径直接调用原生 `compactNow()`，因此语义接近 `/compact`：比 F1 更彻底地压缩旧历史。第一版接受这一差异。
- 不自己实现空闲/并发锁；连锁定时器和清理由插件负责。

### F3 模型主动申请压缩

- 向模型注册一个工具，名字用 `compact_context`；工具不需要参数。
- 模型调用时插件不立刻压缩，只记录该会话的 pending 请求，并返回类似“已安排压缩，将在会话空闲后执行”的结果。
- 调用该工具的轮次结束、会话进入 idle 后，按独立的 `pendingDelayMs`（默认 0，立即开始；与 F2 的 `idleDelayMinutes` 不共用）执行一次原生空闲压缩，即使当前低于自动阈值。pending 的处理应优先于其他 idle 唤醒，避免下一轮任务抢先开始。
- 同一会话多次请求合并成一次；若请求之后已经发生过成功的原生压缩，就视为已满足，不再重复压缩。
- pending 只保存在内存中；插件或 DSH 重启后丢失可以接受，原生自动压缩仍兜底。
- 工具 `description` 保持精简，只说明在完成一个阶段或进入重任务前使用、重复调用会合并以及会在空闲时执行；不要写冗长提示词。
- F3 不写临时上下文，也不注入一次性用户消息：模型看到的提示来自工具注册表中的 `compact_context` 工具定义与 `description`。工具在 F3 开关打开且插件未禁用/卸载时保持注册；修改其他配置不重新注册、不移除工具。

## 配置

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `preStepEnabled` | `true` | F1 独立开关 |
| `triggerMode` | `step` | F1 触发时机：`step` 每个 step 前检查；`turn` 仅新轮次首个 step 前检查 |
| `thresholdRatio` | `0.7` | F1 提前触发比例，`0 < x <= 0.99`；过高时会被原生更早触发取代 |
| `retainRatio` | `0.16` | F1 保留尾部比例，`0 < x < thresholdRatio` |
| `idleEnabled` | `true` | F2 独立开关 |
| `idleThresholdRatio` | `0.7` | F2 空闲触发比例，与 F1 独立，`0 < x <= 0.99` |
| `idleDelayMinutes` | `90` | F2 空闲稳定延迟，非负数，单位为分钟（可填小数） |
| `idleMaxAgeMinutes` | `1440` | F2 最大闲置时长，非负数，单位为分钟（可填小数）；超出则跳过，`0` 表示不限制 |
| `compactTool` | `true` | F3 独立开关：注册或移除 `compact_context` 工具 |
| `pendingDelayMs` | `0` | F3 轮次结束进入 idle 后的延迟，非负整数毫秒；0 表示立即开始 |

以上字段全部是 `.volatile()`，在插件页直接保存后热更新，无需重启。

## 非目标与已知限制

- 不改原生压缩阈值到更高值，不替换原生 `compaction-basic` 引擎。
- 不自定义摘要器、摘要模板、摘要模型、归档检索或回滚 UI。
- 不做独立于 Plugins 的前端页面、时间线或自定义摘要页面；设置直接显示在插件的 Plugins 页面内，不提供单独的行设置页。
- 不做按 preset/会话开关；不加自定义 session 事件或持久化状态。
- 不修改、不同步任何 Agent preset 文件。
- F2/F3 的空闲压缩保留量少于 F1 的保留尾部，这是调用原生 `compactNow()` 的既定语义。
- pending 跨进程重启会丢；重启后靠原生自动压缩保底。

## 实现要点

- Web 下 Host 的 `compaction-basic` 已禁用，压缩引擎在每个 Agent preset 内隔离。用 `ctx.agentPresets.serviceFor(agent, 'compaction')` 取当前会话的引擎；不要直接 `ctx.compaction`。
- token 计量在 Host：`ctx.tokenMeter.measure(session, header)`。模型窗口/能力通过 `ctx.llm.resolveModelInfo(provider, model)` 获取。
- F1 必须用 `engine.compactRegion(start, end, agent, signal)`（回合中不能用 `compactNow`，它要求 idle）。F2/F3 用 `engine.compactNow(agent, signal)`。
- `agent/pre-step` 的 payload 带 `turn` 与 `step`；`step` 在每个新轮次从 1 开始，`triggerMode: 'turn'` 仅当 `step === 1` 时执行 F1 检查。不要用 turn 变化或 idle 状态代替。
- F1 的区间选择要检查配对边界；可直接复用 `@deepseek-ai/dsh-compaction` 导出的 `toolPairingBalancedBefore/After`。不要自己重写摘要或压缩事务。
- 工具用 `ctx.tools.register()` 注册，从 `exec.agent`、`exec.signal` 取目标和取消信号。所有监听器、定时器、工具都用 Cordis effect 管理，卸载时清理。
- Config 字段使用 `.volatile()` 并从 getter 读取，才能进入 DSH 的插件设置表单并热更新；F1/F2 在触发路径读取开关，F3 根据开关动态注册/移除工具，并在关闭时取消 pending。
- 插件页设置通过 client 注册 `plugins.bundle.config`，key 为 `dsh-compact-lite`；组件经 `ctx.configForms.get('compact-lite')` 订阅并保存插件行 Config，保存走 DSH 的配置写入与 revision 冲突保护。
- F2 的 `idleMaxAgeMinutes` 在定时器到点后读取会话最新事件时间；读不到时退回会话创建时间，无法读到时间则按不超限处理。
- 压缩是额外开销：F1 失败不要重试循环，F2 不应每次 idle 都检查压缩，F3 的 pending 只尝试一次，避免无意义摘要调用。
- F3 在 idle 事件中立即调用 `compactNow()` 以同步占住 maintenance 锁，并用 `prepend` 监听避免被其他 idle 唤醒抢先；F2 只按 `idleDelayMinutes` 延迟检查。
- 保持零外部运行依赖（只用 DSH 已有包）；声明当前 DSH 兼容范围。
- 插件实际导入的 DSH 包（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-compaction`、`@deepseek-ai/schemastery`）必须写入 `peerDependencies`：DSH 运行时解析器只对插件 manifest 声明的 peer 从安装目录提供模块，否则链接安装后导入会失败。`engines.dsh` 单独声明兼容范围。

## 验收

在可丢弃的测试会话或测试 profile 中验证，不要改动用户现有的长自动化会话：

1. 阈值低于原生且达到后，下一次模型请求前出现原生压缩记录，历史确实被摘要替换，工具调用配对完整，对话继续正常；`triggerMode: 'step'` 在轮内后续 step 前也检查，`triggerMode: 'turn'` 仅在每个新轮次首个 step 前检查。
2. 未达阈值不压缩；原生自动压缩、`/compact` 仍正常。
3. 空闲达到 `idleDelayMinutes` 且超 `idleThresholdRatio` 时，不发送新消息也会自动压缩；未超阈值不会；F1 阈值变化不影响 F2。新消息到来后定时器不误触发。
4. 模型调用 `compact_context` 后工具返回“已安排”；调用轮次结束进入 idle 后按 `pendingDelayMs` 执行一次压缩（不等待 `idleDelayMinutes`）；若期间已发生原生压缩则不重复。
5. 禁用/卸载插件后原生压缩不受影响；安装没有改动任何 preset 声明。
6. 插件页直接显示全部设置项（含 F1/F2/F3 开关、F1 触发时机和 `idleMaxAgeMinutes`），无需先点开插件行；保存后热更新且不重启；F3 工具在无关配置变化时保持注册，关闭 F3 或禁用插件后才移除。
7. `dsh-doc` 规定的基本插件检查通过，仓库中包含可安装的 bundle 和简短 README（配置、限制、验证记录）。

## 交付

- 工作区内可安装的 Host + Web client bundle 源码。
- 简短 README：安装/配置方式、上述限制、验证结果。
- 如果当前会话没有安装权限，交付源码和安装命令，由有权限的会话完成安装和最终验收。
