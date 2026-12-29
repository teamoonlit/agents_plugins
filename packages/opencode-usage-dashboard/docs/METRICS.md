# 指标口径（METRICS）

本文是本插件所有指标的定义说明。权威实现为 [`../gui/metrics.ts`](../gui/metrics.ts)，
相关测试见 `test/metrics.test.mjs`、`test/data.test.mjs`。修改公式或阈值时，请同步更新本文件与测试。

口径参考并与以下开源项目核对（源码级）：

- [`TTWK/opencode-tokenwatch`](https://github.com/TTWK/opencode-tokenwatch)
  —— `src/kernel/perf-aggregate.ts`、`src/host/v2/adapter.ts`。
- [`lemantorus/opencode_analytics`](https://github.com/lemantorus/opencode_analytics)
  —— `public/aggregator.js`、`server/db.js`。

> 已按 OpenCode `2.6.7`（插件契约 `1.23`）的消息 schema、REST 返回与模型定价结构复核。

---

## 0. 关键结论：用 `streamed` 就自动排除了工具时间

一条 assistant 消息的时间轴（实测确认）：

```text
created ──[TTFT/排队]──► 模型生成 ──► streamed ──────────────► completed
                                        │                        │
                                        └── 工具开始执行 ─────────┘
                                        （工具执行在 streamed→completed 之间）
```

实测带工具的步：`streamed − 工具开始执行` 的中位数只有几毫秒，
而工具执行（`min(工具.completed) − streamed`）的 p95 可达数秒到数十秒。

**因此：以 `streamed` 为终点，窗口 `created → streamed` 已经排除了工具执行等待时间。**
（这正是 tokenwatch 特意选 `streamed` 而非 `completed` 的原因，其注释称“剔除收尾 settlement 时间”。）

窗口内**仍包含**的是“等第一个字”（TTFT / 排队 / 缓存未命中）。新版 OpenCode 在
assistant 消息上记录了 `time.firstToken`，可以直接得到任意首 token 的等待时间；
旧消息没有 `firstToken` 时才回退到 `reasoning.created`（纯文本响应无法拆分）。

> 实测复核（2.6.7）：抽样会话的 assistant 消息均带 `time.firstToken`，其中约两成没有
> `reasoning` part；这些步骤只有 `firstToken` 能提供 TTFT。有 `reasoning` 的步上两种时间
> 非常接近，但仍以 `firstToken` 为准；缺少 `firstToken` 的旧消息才回退到 `reasoning.created`。

---

## 1. 原始数据

一条 assistant 消息（`GET /api/session/{id}/message`）的关键字段：

```jsonc
{
  "time": {
    "created": 1791167903749,
    "firstToken": 1791167906810,
    "streamed": 1791167910091,
    "completed": 1791167911000
  },
  "model": { "providerID": "opencode-go", "id": "deepseek-v4.1-flash" },
  "tokens": {
    "input": 6029,
    "output": 344,
    "reasoning": 314,
    "cache": { "read": 512, "write": 0 }
  },
  "cost": 0.0013,
  "finish": "tool-calls",
  "content": [
    { "type": "reasoning", "text": "...", "time": { "created": 1791167906812, "completed": 1791167910000 } },
    { "type": "text", "text": "..." },                 // 无时间戳
    { "type": "tool", "name": "shell", "time": { "created": 1791167910005, "ran": 1791167910010, "completed": 1791167910900 } }
  ]
}
```

时间戳均为 Unix 毫秒。`time.firstToken` 是任意首 token（含纯文本）的时刻；
`reasoning` 与 `tool` part 也带时间，`text` part 不带。

---

## 2. Token 总量（五分量）

```text
tokenTotal = input + output + reasoning + cache.read + cache.write
```

五分量均为 `0` 的失败请求 / 空步骤在 `messageMetrics` 中返回 `null`，跳过且不编号、不计入统计。

---

## 3. 主指标：生成速度 tps

```text
生成窗口 fullMs = streamed − created        （streamed 缺失时回退 completed）
生成速度 tps    = (output + reasoning) / (fullMs / 1000)    单位 tok/s
```

- 思考与输出**同口径**合并计数。
- **已排除工具执行时间**（见 §0）。
- **包含**首字等待（TTFT / 排队）——无法拆分，如实体现。
- `fullMs <= 0` 或时间戳缺失时，该步 `tps` 为 `null`，不参与速率聚合。

---

## 4. 辅助指标

| 指标 | 公式 | 条件 |
|---|---|---|
| **TTFT 首字延迟** | `time.firstToken − time.created` | 优先；`firstToken` 缺失时回退 `reasoning.created − created` |
| **思考窗口** | `reasoning.completed − reasoning.created` | 仅当存在带时间戳的 reasoning part |
| **思考速率** | `(output + reasoning) / 思考窗口` | 同上；且要求 `reasoning ≥ 50` tok；比主指标更“纯”（不含首字等待） |
| **端到端延迟** | `completed − created` | 含工具执行 + 收尾 |

> `time.firstToken` 缺失且没有带时间戳的 reasoning part 时，TTFT 记为 `null`（界面显示 `—`），不伪造。
>
> **思考速率的小样本过滤**：思考窗口只有几十毫秒时，若思考内容很少（数十 token），
> `(output + reasoning) / 思考窗口` 会被除成几千 tok/s 的虚高值。因此 **`reasoning < 50` tok
> 的步不参与思考速率计算**（逐条与轮次 / 会话聚合一致；该步的思考速率记为 N/A）。
> 阈值定义为 `gui/metrics.ts` 的 `MIN_REASON_TOKENS`。

---

## 5. 成本

```text
cost = 上游持久化的 msg.cost / session.cost        （正值时优先）
cost = (input×p.in + (output+reasoning)×p.out
        + cache.read×p.cache.read + cache.write×p.cache.write) / 1e6   （回退估算）
```

- 实测：用 `/api/model` 的定价乘 token 算出的值，与 OpenCode 2.1.x 上游写入的 `cost` 一致
  （n=273 条消息，比值中位数 = 1.000）。`reasoning` 与 `output` **同价**。
- **OpenCode 2.2.0 起**，message / session 的 `cost` 恒为 `0`（上游不再计算），
  但 `/api/model` 仍返回各模型的定价（2.6.7 上仍有分档定价模型）。因此当 `cost` 为 `0` / 缺失时，
  插件按上表估算；`cost > 0` 时仍以上游值为准（旧会话口径不变）。
- 定价可能带 `tier`（按上下文大小分档）：取 `input + cache.read + cache.write`
  超过 `tier.size` 时的最高档（恰好等于边界仍用低档）。
- 会话列表只有 Token 合计与 `session.model`，跨模型会话按最后一个模型的价目估算；
  会话详情（逐条消息）按每条消息自己的模型定价，更精确。
- 模型价格来自 `GET /api/model`，以 `providerID/id` 建索引并缓存 5 分钟（随渲染刷新）。

---

## 6. 缓存命中率

```text
cacheHitRate = cache.read / (input + cache.read) × 100
```

分母**不含** `cache.write`（与 tokenwatch 一致）；分母为 `0` 时结果为 `null`。

> **低命中标注（仅展示）**：判定粒度是 **step**（单条 assistant 消息）。轮次视图下，若某轮
> 内存在 step 的缓存命中 `< 30%` 且分母 `input + cache.read ≥ 1000`，则在该轮位置标红，
> 表格对应行命中率标红、tooltip 提示是哪一步。
> **例外**：**会话第 1 步（seq=1，即第一轮第一步）不参与判定**——它是会话首次 API 调用，
> 缓存必然为空（`cache.read=0` → 命中率 `0%`），属冷启动的预期噪音，不是“骤降”。
> 该标注**不改变**上述公式与聚合口径。API 不暴露 prompt 前缀 / 缓存键，故
> **无法区分「冷启动」与「缓存失效」**，标红只陈述“该轮有 step 命中骤降”，不宣称原因。
>
> 阈值与判定实现位于 `gui/format.ts`：`STEP_LOW_HIT_PCT = 30`、`MIN_STEP_DENOM = 1000`、
> `lowStepHit`。

---

## 7. 轮次（turn）

**轮次定义**：一个 **user（或 synthetic）提问** → 下一个提问之前的所有 assistant 步；
到会话结尾也算收尾；包含被停止 / 中断的情况。边界用消息 `time.created`。
没有任何 assistant 步的空轮次不会出现在结果中。

| 指标 | 公式 |
|---|---|
| 本轮生成速度 | `Σ(output+reasoning) / Σ(fullMs)`（该轮各步加权） |
| 本轮耗时 | 本轮提问 `time.created` → 最后一个 assistant 步的流式终点（`created + fullMs`） |
| 本轮首字 TTFT | 该轮**第一步**的 TTFT |
| 本轮 TTFT 分布 | 该轮各步 TTFT 的中位 / P95 |
| 本轮 Token / 成本 / 命中率 | 该轮各步累加；命中率按累加后的分量重算 |

**加权，不是逐条平均**——这才是真实吞吐。

> **step → 轮次 归属（`item.turnIndex`）**：`buildTimeline` 切轮后把每个 assistant step 的
> 所属轮次写回 `item.turnIndex`（值 = `turn.index`），用于按 step 粒度判定（如低命中打点）。
> 这是结构标注，不改变任何指标口径。

---

## 8. 聚合与分位数

- 会话 / 轮次速率一律**加权**：`Σ(out+reason) / Σ窗口`；思考速率同样按有效步（`reasoning ≥ 50`）
  的 token 与窗口分别求和后再相除。
- 分位数：P50 / P95 / P99，升序线性插值（`percentile`）。仅对非 `null` 样本计算。
- 均值：有效样本的算术平均。
- 轮次级汇总 `aggregateTurns`：每轮先得到自己的加权速率，再对各轮速率取算术平均；
  TTFT 汇总使用每轮 TTFT 的 P50 作为该轮样本，再取均值 / P50 / P95；本轮耗时同理。
- 生成窗口为 0 或缺失、无法计算速率时，界面显示 `—` 而不是 `0`。

---

## 9. 视图与默认显示

| 视图 | X 轴 | 用途 |
|---|---|---|
| **按轮次**（默认） | 轮次序号 / 时间 | 每次提问的生成速度 |
| 按消息 | assistant 步序号 / 时间 | 逐步诊断 |

四张紧凑图表同时展示，可分别通过复选框开启 / 关闭：

- **速度（tok/s）**：本轮生成速率（按轮次）/ 生成速率（按消息），可选思考速率。
- **延迟（秒）**：TTFT，可选本轮耗时（仅按轮次视图）。
- **缓存命中率（%）**：固定 0–100 范围，低命中轮次标红提示。
- **Token 构成**：输出 / 思考 / 输入 / 命中读取四个系列，可选最近 100 条 / 全部。

性能趋势默认只显示最近 100 条（按轮次视图为最近 100 轮，按消息视图为最近 100 条消息），可切换为全部；切换时重置趋势图的悬停与横轴缩放/平移。

思考速率系列中缺失或为 0 的点在绘图时按前后最近的非零点线性插值（首尾缺失值沿用最近的非零值），不把无思考步骤画成 0 尖刺；悬停读出与明细仍展示该点实际指标。

所有横轴时间、tooltip 时间、明细时间均按宿主本地时区显示（通过 `System.UtcOffset(ms)` 的秒偏移换算），避免插件 JS 运行时的 UTC 时区导致时间偏移。

三张趋势图共享横轴缩放与悬停读取；Token 构成图使用独立的缩放与悬停状态。
图表数据来自当前可见窗口切片，悬停读出始终显示该点实际数值。

---

## 10. 实测数据与已知差异

- 生成速率分布（历史 2962 步）：p50 ≈ 44、p90 ≈ 109 tok/s（含首字等待）。
- 思考速率（有 reasoning 且 ≥ 50 tok 时）：p50 ≈ 100–150 tok/s，更干净。
- 工具执行时长：p50 约几十毫秒、p95 可达十余秒（已排除在主指标外）。
- 会话列表 / 汇总卡片的 Token 合计来自会话级累计（包含压缩、标题生成等用量）；
  逐 assistant 步骤的时间线与图表只统计 `tokens` 全零以外的 assistant 消息，不包含压缩等消息。
  两者可能存在小额差异，属数据边界，不是公式错误。
