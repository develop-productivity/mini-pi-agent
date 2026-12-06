# 上下文压缩

2026-11-30 · AI 起草，用户拍板 · 已确认，第 1–6 步已完成

## 要解决什么

Agent 每一轮都把完整历史发给模型。工具结果（读文件、bash 输出）很长，长对话会超过模型的上下文窗口，provider 直接报错；即使没超，每轮的费用也随历史线性增长。

需要参考 pi：把较早的对话总结成一段摘要，之后的请求用摘要代替原文，只保留最近几轮的原文。

## 已有的基础

- `session/types.ts` 已定义 `CompactionEntry { summary, firstKeptEntryId, tokensBefore }`。
- `session/build.ts` 的 `buildContext` 已按“摘要 + 保留段 + 之后的消息”拼上下文。
- mock 把不带 tools 的请求当作压缩请求，返回固定摘要。
- `docs/DESIGN.md` 已定方向：超限时调用不带 tools 的模型生成摘要，append 一条 marker，历史不删。

## 用户的决定

| # | 问题 | 决定 |
|---|---|---|
| 1 | token 数怎么算 | 把 provider 的 usage 放到 `AssistantMessage` 上，优先用它；没有时按 字符数 / 4 估算 |
| 2 | 触发方式 | 手动 + 阈值；溢出后压缩并重试暂不做 |
| 3 | 切点 | 只在 user 消息处切，一轮不拆开 |
| 4 | 窗口大小 | 环境变量 `MINI_PI_CONTEXT_WINDOW`，默认 128000；`reserveTokens`、`keepRecentTokens` 为常量默认值，可由参数覆盖 |
| 5 | 替换 Agent 历史 | 给 Agent 加 `replaceMessages(messages)`，参考 pi 直接替换 state 里的历史 |
| 6 | 事件 | 发 `compaction_start` / `compaction_end` |
| 7 | 监听器类型 | 沿用 `runtime/types.ts` 的 `AgentSessionEvent`（`AgentEvent` + 压缩事件）和 `SessionEventListener`；session 向 Agent 只订阅一次并转发；还不会发出的事件不进公开类型（见[决定](../decisions/2026-12-06-session-event-forwarding.md)） |
| 8 | dispose 时正在压缩 | 和 prompt 一样：先中止压缩，再等它结束 |
| 9 | 小窗口时的默认值 | 没指定的 `reserveTokens`、`keepRecentTokens` 取 min(默认值, 窗口 × 25%)；显式给的值不缩放（第 5 步审查第 2 条） |
| 10 | 阈值压缩期间的 rpc 行为 | 第 6 步处理（第 5 步审查第 3 条）：`get_state` 增加 `isCompacting`；压缩期间 `prompt`、`compact` 返回失败，调用方等 `compaction_end` 再发 |
| 11 | 压缩期间 rpc 收到的 `steer` / `follow_up` | 先缓存，压缩结束后自动发出：第一条作为新的 prompt，其余作为 follow_up；压缩被中止时不自动发出，留到下一次 prompt，`clear_queue` 可以取回（用户拍板，第 6 步审查第 1 条） |

## 方案

### 1. `@mini-pi/ai`：usage 跟着消息走

```ts
export interface Usage { inputTokens: number; outputTokens: number }

export interface AssistantMessage {
    // ...已有字段
    /** 产生这条消息的那次请求的 token 用量；旧数据和手写消息里没有。 */
    usage?: Usage;
}
```

- provider（OpenAI 的 `complete` / `stream`、mock）在最终的 assistant 消息上写 `usage`。`done` 事件上的 `usage` 保留，不改事件格式。
- 消息在 `message_end` 时写入 JSONL，usage 随之持久化，重开 session 后仍然可用。
- `CompletionResponse["usage"]` 改为引用 `Usage`，类型只有一个来源。

### 2. `@mini-pi/agent`：`Agent.replaceMessages(messages)`

- 用传入数组的拷贝替换 `_state.messages`。
- 正在运行时调用直接抛错：运行中的 loop 拿的是开始时的历史快照，中途替换会让 state 和 loop 不一致。

### 3. `@mini-pi/coding-agent`：压缩的纯函数（新目录 `src/compaction/`）

不做 I/O，全部可以单独测试。

```ts
export interface CompactionSettings {
    contextWindow: number;     // 默认 128000
    reserveTokens: number;     // 默认 16384：给下一次回复和工具结果留的空间
    keepRecentTokens: number;  // 默认 20000：保留原文的大致 token 数
}

estimateTokens(message: Message): number
// 当前上下文的 token 数：最后一条带 usage 的 assistant 消息的 input + output，
// 加上它之后所有消息的估算值；没有 usage 时全部估算
estimateContextTokens(messages: Message[]): number
shouldCompact(contextTokens: number, settings: CompactionSettings): boolean

// 从上一次压缩保留的位置之后、最新的消息往前累加估算 token，
// 攒够 keepRecentTokens 后，在最近的一条 user 消息 entry 处切。
// 没有可压缩的内容（例如只有一轮）时返回 undefined
prepareCompaction(entries: SessionEntry[], settings: CompactionSettings):
    | { firstKeptEntryId: string; messagesToSummarize: Message[]; previousSummary?: string; tokensBefore: number }
    | undefined

serializeConversation(messages: Message[]): string
```

- **切点只落在 user 消息上**，所以保留段总是从一轮的开头开始，tool call 和它的结果不会被拆开。
- **要总结的范围**：上一次压缩的 `firstKeptEntryId`（没有压缩过就从头开始）到本次切点之前的消息 entry。
- 上一次压缩的摘要作为 `previousSummary` 交给模型，让它在旧摘要的基础上更新。

### 4. 生成摘要

```ts
generateSummary(input: {
    streamFn: StreamFn; model: string;
    messagesToSummarize: Message[]; previousSummary?: string;
    signal?: AbortSignal;
}): Promise<string>
```

- 把要总结的消息用 `serializeConversation` 转成纯文本，连同摘要说明放进一条 user 消息，**不带 tools** 调用 `streamFn`，读到 `done` 为止。
- 摘要说明参考 pi 的结构：目标、约束和偏好、进度（已完成 / 进行中 / 卡住）、关键决定、下一步、必须保留的上下文（文件路径、函数名、报错原文）。
- 结果是 `error` / `aborted` 时抛错，不写 entry。

### 5. Session 编排：`CodingAgentSession.compact()`

```ts
compact(reason: "manual" | "threshold" = "manual"): Promise<CompactionResult | undefined>
```

步骤：

1. 正在运行时抛错（手动压缩只能在两次 prompt 之间做）。
2. 发 `compaction_start { reason }`。
3. `prepareCompaction`；没有可压缩的内容时发 `compaction_end { reason, skipped: true }`，返回 `undefined`。
4. `generateSummary`；失败时发 `compaction_end { reason, errorMessage }`，然后抛错（手动）或吞掉（阈值）。
5. 追加 `CompactionEntry`（由 session 直接写 storage，不经过 `message_end`）。
6. `buildContext(entries)` 重建历史，`agent.replaceMessages(...)`。
7. 发 `compaction_end { reason, result }`。

**阈值触发**：`session.prompt()` 里 `agent.prompt()` 结束后，`shouldCompact(estimateContextTokens(agent.state.messages))` 成立时调用 `compact("threshold")`。以下情况不压缩：这一轮调用过 `abort()`（由 session 记录；工具执行中中止时 assistant 消息的 stopReason 是 `tool_use`，只看消息判断不出来）；最后一条 assistant 消息是 `error`（再请求出错的 provider 多半也失败）；已 dispose。阈值压缩失败不影响这次 prompt 的结果。

**中止**：压缩有自己的 `AbortController`，`session.abort()` 同时中止它；`dispose()` 也先中止压缩、再等它结束。压缩只在生成摘要时能被打断，摘要生成后的写入不打断。压缩中调用 `prompt()` 会抛错。

**事件**：session 的监听器类型改为（`runtime/types.ts`）

```ts
export type AgentSessionEvent =
    | AgentEvent
    | { type: "compaction_start"; reason: "manual" | "threshold" }
    | { type: "compaction_end"; reason: "manual" | "threshold";
        result?: CompactionResult; skipped?: boolean; errorMessage?: string };
```

压缩事件只存在于 coding-agent 层，不进 `@mini-pi/agent` 的 `AgentEvent`：Agent 不知道压缩的存在。session 向 Agent 只订阅一次，把 AgentEvent 转发给自己的监听器；压缩事件由 session 直接发给同一组监听器，监听器出错交给 `onListenerError`。

### 6. `buildContext` 的修正

- 摘要消息外面包一层说明（“之前的对话被压缩成了下面这段摘要：<summary>…</summary>”），让模型知道这不是用户刚说的话。
- `firstKeptEntryId` 找不到时（`findIndex` 返回 -1）不保留任何旧原文，只用“摘要 + 压缩之后的消息”，不能用 -1 去 `slice`。
- **保留段里的消息去掉 `usage`**：这些 usage 是压缩前的大上下文算出来的，留着会让 `estimateContextTokens` 以为上下文还很大，压缩完立刻又触发一次压缩。只有压缩之后产生的新消息带 usage。

### 7. Host

- 设置：`bootstrap` 读 `MINI_PI_CONTEXT_WINDOW`（必须是正整数，写错直接报错），作为 `createSession({ compaction })` 的参数传进去；`compaction` 是 `Partial<CompactionSettings>`，没给的字段用默认值；SDK 本身不读环境变量（同 SDK 的决定）。
- interactive：输入 `/compact` 时调用 `session.compact()`；renderer 显示“压缩中…”和“已压缩：before → after tokens”。阈值压缩每轮都可能检查一次，大多会跳过，所以只显示成功和失败，开始和跳过不打印。阈值压缩发生在 `session.prompt()` 里，interactive 靠压缩事件知道正在压缩，压缩中的输入不当 steer。
- rpc：新增 `{ type: "compact" }` 命令，压缩完成后才回应，`data` 是 `CompactionResult`，没有可压缩的内容时是 `null`；失败时回应 `success: false`。prompt 运行中、正在压缩时拒绝。压缩事件和其他事件一样原样转发，在 `compact` 的响应之前。压缩期间 Agent 没在运行，交给 session 队列的 `steer` / `follow_up` 要等下一次 prompt 才会被取出，所以由 rpc 先缓存、压缩结束后自动发出（决定 11）；`get_state` 的 `isCompacting` 表示正在压缩。
- print：不改，阈值压缩照常生效。

## 实现顺序

每一步由用户先写，AI 检查：

1. ai：`Usage` 类型、`AssistantMessage.usage`，provider 和 mock 写上 usage。
2. compaction 纯函数：`estimateTokens`、`estimateContextTokens`、`shouldCompact`、`prepareCompaction`，配 smoke。
3. `serializeConversation` + `generateSummary`，用 mock 测。
4. `Agent.replaceMessages`、`buildContext` 修正、`session.compact()` 和事件、interactive 的 `/compact`。
5. 阈值自动触发、环境变量。
6. rpc 的 `compact` 命令。

## 不做

- 溢出后压缩并重试（要识别各家 provider 的“超长”错误，还要防重试死循环）。
- 拆开一轮（split turn）和它的第二份摘要。
- 摘要里附带读写过的文件列表。
- 压缩前的 hooks、自定义摘要说明。

## 风险与回滚

- **数据格式向后兼容**：`AssistantMessage.usage` 是可选字段；`CompactionEntry` 是新增的 entry 类型，旧 session 文件里没有，按原来的方式恢复。回滚就是还原提交。已经写入了 compaction entry 的 session 文件，在回滚后的代码里会被忽略（`buildContext` 只读 message entry），历史原文都还在，不会丢数据。
- **反复压缩**：保留段本身就超过阈值时，每次 prompt 后都会真正压缩一次（多一次模型调用）。默认值下保留段约 20000，窗口小于约 36000 就会出现，所以没指定的 `reserveTokens`、`keepRecentTokens` 按窗口的 25% 封顶（决定 9），保留段远低于阈值（窗口的 75%）。仍可能出现的情况：单独一轮就超过阈值（切点只落在 user 消息上，一轮不拆开），或者调用方显式给了过大的 `keepRecentTokens`。
- **陈旧 usage**：见第 6 节，在 `buildContext` 里去掉保留段的 usage。
- **摘要质量**：摘要会丢细节，这是压缩本身的代价；保留最近 `keepRecentTokens` 的原文来缓解。

## 怎么验证

- 纯函数 smoke：切点只落在 user 消息上；只有一轮时返回 `undefined`；已经压缩过一次时，范围从上一次的 `firstKeptEntryId` 开始，并带上 `previousSummary`；`estimateContextTokens` 优先用 usage，usage 之后的消息再加估算。
- session smoke（mock）：把 `contextWindow` 设得很小，跑几轮后检查：JSONL 里追加了 compaction entry；agent 历史的第一条是摘要；重开 session 后恢复出同样的历史；保留段里没有 usage；收到了 `compaction_start` / `compaction_end`。
- ai smoke：mock 和 OpenAI stream 的最终消息带上 usage。
- `npm run typecheck` 保持 0 错误，`npm run smoke` 全部通过。
- 改了 agent 的接口和工具执行之外的 loop 周边，并且走了设计：实现完成后触发代码审查。

## 自审

- 依赖方向不变：ai 只加类型和字段；agent 只加 `replaceMessages`，不知道压缩；压缩逻辑全部在 coding-agent。
- 对外接口变化：`@mini-pi/ai` 新增 `Usage` 和一个可选字段；`@mini-pi/agent` 新增一个方法；`@mini-pi/coding-agent` 的 session 监听器类型变成 `AgentSessionEvent`（从包入口导出），`createSession` 的 `onListenerError` 改为接收 `AgentSessionEvent`。现有调用方只处理 `AgentEvent` 的分支，不受影响，但 rpc 的 `RpcOutput` 需要把新事件加进去。
- 未决：摘要说明用中文还是英文。建议英文，和 pi 一致，模型对英文的结构化指令更稳定。
