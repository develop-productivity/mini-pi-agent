# 工具调用前后的 hook

2026-12-08 · AI 起草，用户拍板 · 已确认，第 1、2 步已完成（第 4 节已修订：hook 带 ctx）

## 要解决什么

现在模型要调用什么工具，agent loop 就直接执行，中间没有任何插手的位置：

- **权限确认做不了**：执行 bash 之前问用户“允许吗？”，需要在执行前拦下来，用户拒绝就不执行。（2026-12-12 修订：权限确认只防误操作，不是安全边界；隔离靠容器或沙箱，权限确认写成插件、默认不装，见[决定](../decisions/2026-12-12-core-scope-like-pi.md)。）
- **结果加工做不了**：比如把过长的工具输出截短、给结果加说明、记审计日志。
- 以后的 extension、MCP 工具的策略，也需要同一个插手点。

需要参考 pi：在 agent loop 执行每个工具的前后各留一个 hook，agent 层只提供**机制**（在哪里调、返回值怎么用），**策略**（拦什么、问不问用户）放在 coding-agent 层。

## 已有的基础

- loop 执行工具的位置：`packages/agent/src/core/agent-loop.ts` 中 `for (const tc of toolCalls)` 那一段：先检查 abort，再发 `tool_execution_start`，调 `executeTool`，发 `tool_execution_end`，追加 tool 消息。
- `executeTool`（`packages/agent/src/tools/executor.ts`）一次做完四件事：找工具、校验参数、检查 abort、执行；所有失败都转成 `ERROR: ...` 文本。
- 工具结果是字符串；`isError` 由 `ERROR:` 前缀判断。
- `CodingAgentSession` 构造并私有持有 Agent（[决定](../decisions/2026-11-08-session-owns-agent-construction.md)），事件已经由 session 统一转发（[决定](../decisions/2026-12-06-session-event-forwarding.md)）。

## 方案

### 1. `@mini-pi/agent`：两个 hook 的类型

```ts
/** 交给 hook 的工具调用信息。args 是校验并转换过的参数。 */
export interface ToolCallInfo {
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
}

/** 返回 { block: true } 就不执行；reason 写进 tool result 发给模型。不返回（undefined）表示放行。 */
export interface BeforeToolCallResult {
    block?: boolean;
    reason?: string;
}
export type BeforeToolCallHook = (call: ToolCallInfo, signal: AbortSignal) => Promise<BeforeToolCallResult | undefined>;

/** 返回的字段覆盖原结果，没返回的字段保持不变。不返回表示不改。 */
export interface AfterToolCallResult {
    result?: string;
    isError?: boolean;
}
export type AfterToolCallHook = (
    call: ToolCallInfo & { result: string; isError: boolean },
    signal: AbortSignal,
) => Promise<AfterToolCallResult | undefined>;
```

- `AgentOptions` 加 `beforeToolCall?`、`afterToolCall?`；Agent 把它们放进 `AgentLoopConfig` 交给 loop。
- **agent 只接受一个函数**，不管“多个 hook 怎么组合”，组合是策略，放在 coding-agent（见第 4 节）。

### 2. `executeTool` 拆成两步

hook 要拿到**校验过的参数**（权限规则按参数匹配，比如 bash 的 `command`），所以校验必须在 before hook 之前。现在找工具、校验、执行在同一个函数里，拆成：

- `prepareToolCall(registry, name, rawArgs)` → `{ ok: true, tool, args }` 或 `{ ok: false, error }`（未知工具、参数校验失败）。
- `runPreparedTool(tool, args, context)` → 字符串结果（已中止、执行抛错都转成 `ERROR:` 文本）。

`executeTool` 保留，内部改为依次调用这两步（不带 hook），已有调用方和测试不受影响。

### 3. loop 里的顺序

每个工具调用：

1. 已中止 → 补 `ERROR: Operation aborted`，不发执行事件（不变）。
2. 发 `tool_execution_start`。
3. `prepareToolCall`；失败 → 结果是 `ERROR: ...`，跳到第 7 步（不调 hook：没有合法参数，也没什么可确认的）。
4. **before hook**；返回 `block` → 结果是 `ERROR: Blocked: <reason>`，跳到第 7 步。
5. hook 返回后再检查一次 abort（等用户确认时按了 Ctrl+C）→ 结果是 `ERROR: Operation aborted`，跳到第 7 步。
6. `runPreparedTool` 执行。
7. **after hook**（第 3–5 步的失败也经过 after hook：日志、审计类的 hook 需要看到所有结果）；返回的字段覆盖结果。
8. 发 `tool_execution_end`，追加 tool 消息（不变）。

hook 抛错：

- before 抛错 → **当成拦截**（fail closed）：结果是 `ERROR: beforeToolCall failed: <message>`。权限检查出错时放行是不安全的。
- after 抛错 → 结果换成 `ERROR: afterToolCall failed: <message>`，`isError: true`。

### 4. `@mini-pi/coding-agent`：session 注册和组合 hook

（2026-12-12 修订：hook 带 ctx，见[决定](../decisions/2026-12-12-tool-hooks-context-and-errors.md)。）

```ts
/** 交给 hook 的上下文。这一步只有 signal；权限确认时再加 hasUI / ui。 */
export interface ToolHookContext {
    signal: AbortSignal;
}
export interface ToolHooks {
    beforeToolCall?: (call: ToolCallInfo, ctx: ToolHookContext) => Promise<BeforeToolCallResult | undefined>;
    afterToolCall?: (
        call: ToolCallInfo & { result: string; isError: boolean },
        ctx: ToolHookContext,
    ) => Promise<AfterToolCallResult | undefined>;
}
```

- agent 层的 hook 签名不变（`(call, signal)`）：ctx 里会放 UI，agent 层不能知道。
- `composeToolHooks(hooks)`（纯函数，`runtime/tool-hooks.ts`）把数组组合成 agent 层的**一对** hook，并把 `signal` 包装成 ctx 交给每个 hook：
  - before：按数组顺序调用，**第一个返回 block 的生效**，后面的不再调用。
  - after：按顺序链式调用，后一个拿到的是前一个改过的结果。
  - 不捕获 hook 的错误：交给 loop 处理（before 抛错 → 拦截，after 抛错 → 结果变错误）。要容错的 hook 自己在内部 catch。
- `CodingAgentSessionOptions` 和 `createSession()` 加 `toolHooks?: ToolHooks[]`；session 构造 Agent 时只传组合后的那一对（和事件转发一样：对 Agent 只挂一次）。`createCodingAgentSession` 的 `agentOptions` 类型去掉 `beforeToolCall` / `afterToolCall`，入口只有 `toolHooks`。
- 第 7 步的权限确认就是一个 `ToolHooks`（下一份设计）。将来的 extension runner 是独立的中心，为每个插手点各提供一个适配器，工具调用的适配器是数组里的一项；runner 内部：extension 的 before 出错时往外抛（拦截），after 出错时上报并跳过（参考 pi）。

### 5. 事件

不新增事件类型。被拦截的调用照常有 `tool_execution_start` / `tool_execution_end`，`end` 里 `isError: true`、`result` 是拦截原因。renderer 不用改就能显示“✗ ERROR: Blocked: ...”。

## 实现顺序

1. agent：类型、`executeTool` 拆分、loop 接入 hook；loop-smoke 覆盖第 3 节每一步。
2. coding-agent：`ToolHooks`、session 组合、`createSession({ toolHooks })`；session / sdk smoke 覆盖组合规则。
3. 权限确认：另写设计（规则、interactive / rpc / print 各自怎么问用户）。

## 不做

- pi 的 `terminate`（拦截后结束整轮）、工具调用其他工具时也走 hook、把 assistant 消息和整个上下文交给 hook：现在没有用到的场景。
- 修改参数的 hook（before 返回新参数）：会让“模型要求的”和“实际执行的”不一致，等有明确需求再加。
- 工具并行执行：现在是顺序执行，hook 也按顺序调用。

## 风险与回滚

- 新增的都是可选字段：不传 hook 时行为和现在完全一样，已有测试应当全部不改就通过，这是回滚的保证。
- `executeTool` 拆分后保留原函数和签名，导出不删。
- 风险：before hook 会等待用户输入，这段时间 Agent 处于运行中、`tool_execution_start` 已发出。**约定：before 和 after hook 都必须响应 signal**（和工具的 `execute` 一样），abort 时自己尽快结束；组合层在多个 hook 之间也不检查 abort（和 pi 一致），完全靠这条约定，所有 hook 返回后由 loop 第 5 步统一检查；loop 不用 `Promise.race` 兜底，否则 hook 仍在后台运行（比如确认提示还挂着）。响应 abort 而 reject 的 hook，结果统一为 `ERROR: Operation aborted`。

## 怎么验证

- loop-smoke：放行、拦截（有 / 没有 reason）、before 抛错被当成拦截、等待 hook 时 abort、参数校验失败时不调 before 但调 after、after 改结果和 isError、after 抛错、事件顺序（被拦截的调用也有 start / end）、不传 hook 时行为不变。
- tool-hooks-smoke（coding-agent）：多个 hook 的组合（第一个 block 生效、after 链式）和经过 `createSession` 的接入。
- 每一处都做反向验证。
- `npm run typecheck`、`npm run smoke`。

## 需要用户决定

1. **被拦截的调用要不要发 `tool_execution_start` / `end`？** 建议发（第 5 节）：UI 能看到“模型想做什么、被拦了”，每个 tool call 的事件也始终成对。另一种是拦截时不发执行事件，只追加 tool 消息。
2. **before 抛错时拦截还是放行？** 建议拦截（fail closed）。
3. **组合放在哪一层？** 建议 agent 只接受一个函数，coding-agent 组合数组。另一种是 agent 直接接受数组。
4. **谁来写？** 按写作流程，建议你先写第 1 步（agent 层），我检查；第 2 步视情况。

## 自审

- 依赖方向：hook 类型在 agent，策略在 coding-agent，Host 只创建具体的 hook，没有反向依赖。
- 和已有决定：不改“失败转成 ERROR 文本”的约定；不改 abort 后补结果的做法；session 对 Agent 只挂一次，和事件转发一致。
- 改的是 `@mini-pi/agent` 和 `@mini-pi/coding-agent` 的导出接口，实现后需要走代码审查。

## 用户的决定

2026-12-08，第 1–3 条按建议：

1. 被拦截的调用照常发 `tool_execution_start` / `end`。
2. before hook 抛错时拦截（fail closed）。
3. agent 只接受一个函数，coding-agent 组合数组。
4. 第 1 步（agent 层）由用户先写，AI 检查。

## 实现记录

第 1 步（agent 层）已完成：

- 用户实现类型、`AgentOptions` / `AgentLoopConfig` 的 hook 字段、`executeTool` 拆分（`prepareToolCall` / `runPreparedTool`）、loop 中的 `runToolWithBeforeHook` 和 after hook；AI 修正命名、默认拦截原因、多余的 import。
- loop-smoke 新增 10 个场景：放行、参数转换后 before / after 看到的参数一致、拦截（有 / 没有原因）、before 抛错、等待 hook 时 abort、参数校验失败、after 只改 result、只改 isError、after 抛错。审查后又加 2 个（响应 abort 而 reject 的 hook、schema 正则非法导致校验抛错），共 12 个。
- 反向验证：每一处 hook 逻辑去掉后都有测试失败。例外：第 5 步“hook 返回后复查 abort”和 `runPreparedTool` 里的 abort 检查互为保险，单独去掉任意一处行为不变，两处同时去掉测试失败。
- 第 1 步按用户要求直接推送，未单独走代码审查；第 2 步（coding-agent 组合 hook）完成后，两步一起审查。

第 2 步（coding-agent）已完成：

- 用户实现 `ToolHooks` / `ToolHookContext`、`composeToolHooks`、session 和 SDK 的 `toolHooks`、导出；AI 补测试（`packages/coding-agent/test/tool-hooks-smoke.ts`：组合规则 6 个场景，经过 `createSession` 的不传 hook / 拦截 / 改写）。
- 实现中发现并修复：after 的“当前结果”初始值写成了空字符串，session 总会装上组合后的 hook，导致所有工具结果变成空串；已有测试没检查工具结果的内容，新测试覆盖。
- 审查见 [2026-12-12-tool-call-hooks](../reviews/2026-12-12-tool-call-hooks.md)。
- 补充说明：第 1 步就因 abort 跳过的调用（loop 开头补 `Operation aborted` 的那些）不经过 after hook，它们没有开始执行，也不发执行事件；`executeTool` 现在先校验再查 abort，只在“已中止且参数非法”时返回的错误不同，loop 不受影响。

## 修订（2026-12-12，用户拍板）

参考 pi 的 `ExtensionRunner` 后修订第 4 节：

1. 错误处理两种都保留：before 出错一律拦截；after 出错时，内置 hook 把结果换成错误，extension 由 runner 上报并跳过（参考 pi）。按来源区分，不加开关。
2. coding-agent 层的 `ToolHooks` 带 `ctx`（这一步只有 `signal`），agent 层签名不变。插件从文件加载，拿不到 Host 的 UI，只能靠 ctx；权限确认也走同一条路。
3. extension runner 是独立的中心，为每个插手点各提供一个适配器，不属于工具调用这一个插手点；其他插手点用到时再加，不做通用 hook 机制。
