# mini-pi-agent 开发进度

## 当前状态：Agent 双层循环、最小 CLI、Session 持久化与恢复已跑通，SDK 入口已提供，上下文压缩已完成

`npm run typecheck` 已清零，`npm run smoke` 通过包内测试和跨包测试。`Agent.prompt()` 通过注入的 `StreamFn` 跑完"模型调用 → 工具执行 → 结果回填 → 再次调用模型"，steering / follow-up 已接入，完整事件序列由 agent smoke 断言。

### 已完成

| 模块 | 状态 | 说明 |
|---|---|---|
| monorepo 和依赖方向 | 完成 | `coding-agent → agent → ai`，跨包只用包名 |
| `@mini-pi/ai` 类型和 provider | 基本完成 | 统一 `toolCalls/toolCallId`；mock 在 `src`；OpenAI translator 支持 stopReason、usage 和 abort；`stream()` 输出 `StreamEvent`（OpenAI SSE 和 mock 都已实现） |
| `@mini-pi/agent` 工具抽象 | 完成 | `ToolSpec`、`AgentTool`、`ToolContext`、`defineTool` |
| `@mini-pi/agent` registry/executor | 完成 | 实例级 `ToolRegistry`；执行前校验参数，失败转文本 |
| `@mini-pi/agent` 事件总线 | 基础完成 | 支持消息和工具生命周期事件、取消订阅、监听器错误隔离 |
| `@mini-pi/agent` agent loop | 基础完成 | `AgentLoopConfig`（model、streamFn、registry、steering/follow-up 回调）+ `AgentLoopContext`（历史拷贝、工具快照）；loop 只通过 `emit` 发事件 |
| `@mini-pi/agent` Agent 状态 | 基础完成 | `processEvents` 先根据事件更新 `state`（历史、流式消息、执行中的工具），再转发给监听器；历史只在 `message_end` 时追加 |
| `@mini-pi/coding-agent` 内置工具 | 完成 | read/write/edit/bash/current_time，由工厂按 cwd 创建 |
| `@mini-pi/coding-agent` sandbox | 基础完成 | 路径约束，以及 bash 超时、输出上限和进程树终止 |
| `@mini-pi/coding-agent` session | 基础完成 | `message_end` 写 JSONL，重开时 `buildContext` 恢复历史，`dispose()`；手动压缩 `compact()`；向 Agent 只订阅一次并转发事件；由 session smoke 覆盖 |
| `@mini-pi/coding-agent` SDK | 基础完成 | `createSession()` 只用显式参数组装；Host 的 bootstrap 负责把环境变量转成参数；ai 的 `apiConfigFromEnv` 是唯一读 provider 环境变量的地方 |
| `@mini-pi/coding-agent` MCP | 完成 | stdio 客户端、`~/.mini-pi/mcp.json` 或 `--mcp-config`，由 Host 接入；见[设计](designs/2026-12-13-mcp-integration.md)；支持 2026-07-28 协议并兼容旧版，见[设计](designs/2026-12-16-mcp-protocol-2026-07-28.md) |
| `@mini-pi/coding-agent` 上下文压缩 | 完成 | 手动（`/compact`、rpc `compact`）+ 每轮结束后按阈值自动压缩；`MINI_PI_CONTEXT_WINDOW`；见[设计](designs/2026-11-30-context-compaction.md) |
| 包内与跨包 smoke | 完成 | ai、agent、coding-agent 各自 smoke，根级验证三包协作 |

### 下一步

1. ~~实现 `Agent.prompt()`：模型调用 → tool calls → executor → tool result 回填 → 再次调用模型。~~ 已完成。
2. ~~turn/steering/follow-up/abort~~ 已完成：中止和出错都编码成带 `stopReason` 的 assistant 消息，必发 `agent_end`，不会留下没有结果的 tool call（见 loop-smoke 和[决定](decisions/2026-11-24-failed-assistant-messages.md)）。
3. ~~新建 CLI 宿主~~ 最小 CLI 已完成：`packages/coding-agent/src/host/`（bootstrap / renderer / cli），`PROVIDER=mock npx tsx packages/coding-agent/src/host/cli.ts [--session <path>] [--session-dir <dir>]` 跑通一整轮（session 目录也可用 `MINI_PI_SESSION_DIR`，默认 `<cwd>/.sessions/`）；根目录 `cli` 脚本由用户补回；Ctrl+C 中止还没验证（需要在真实终端里手动试）。
4. ~~将 session 接入 Agent，验证 JSONL 恢复和 context 构建。~~ 已完成，见 `test/session-smoke.ts`。
5. ~~Host 运行模式~~ 已完成（[设计](designs/2026-11-22-host-modes.md)）：interactive、print（text 输出，失败时非 0 退出码）、rpc（prompt / steer / follow_up / abort / clear_queue / get_state / set_model）都已可用；print 的 json 输出未做。
6. ~~Host 端流式渲染~~ 已完成（renderer 接 `message_update.delta`）。上下文压缩按[设计](designs/2026-11-30-context-compaction.md)分 6 步实现：第 1 步（usage 放到 `AssistantMessage` 上）、第 2 步（token 估算、阈值、`prepareCompaction`）、第 3 步（`serializeConversation`、`generateSummary`）、第 4 步（`Agent.replaceMessages`、`buildContext` 修正、`session.compact()` 和压缩事件、session 事件转发、interactive 的 `/compact`，[审查](reviews/2026-12-06-context-compaction-step4.md)）、第 5 步（每轮结束后按阈值自动压缩、`MINI_PI_CONTEXT_WINDOW`、`createSession({ compaction })`）已完成，由 compaction / session / sdk / host / agent smoke 覆盖；第 6 步（rpc 的 `compact` 命令；压缩期间拒绝 prompt / compact，steer / follow_up 缓存到压缩结束后自动发出；`get_state` 增加 `isCompacting`）已完成，由 rpc smoke 覆盖。上下文压缩全部完成。
7. 实现 hooks、权限弹窗和 MCP/Skill 工具注册。工具调用前后的 hook 按[设计](designs/2026-12-08-tool-call-hooks.md)分步实现：第 1 步（agent 层的 `beforeToolCall` / `afterToolCall`）、第 2 步（coding-agent 的 `ToolHooks`、`composeToolHooks`、`createSession({ toolHooks })`）已完成，由 loop smoke、tool hooks smoke 覆盖。核心不内置权限、plan mode、subagent（参考 pi，见[决定](decisions/2026-12-12-core-scope-like-pi.md)）；权限确认插件按[设计](designs/2026-12-12-permission-gate.md)完成第 1–5 步：`isDangerousCommand` / `createPermissionGate`（Allow once / Always allow (this session) / Deny）、`ExtensionUI`（confirm / select）和 `session.bindExtensions`、`--confirm-dangerous`（默认不装）、interactive 的对话框、rpc 的 `extension_ui_request` / `extension_ui_response`；由 permission gate、tool hooks、host、interactive dialog、rpc dialog smoke 覆盖，两轮审查结束（[记录](reviews/2026-12-13-permission-gate.md)）。MCP 按[设计](designs/2026-12-13-mcp-integration.md)完成第 1–4 步（stdio、`mcpServers` 配置、`connectMcpServers`、`--mcp-config`），由 mcp client / connect smoke 覆盖，三轮审查结束（[记录](reviews/2026-12-14-mcp-integration.md)）；高德地图 MCP 已用真实模型验证；工具边界审查第 5 条和建议第 9 条随之解决。之后：Skill。
8. ~~完整 Agent loop 跑通后，删除 CI typecheck 的 `continue-on-error`。~~ 已完成：typecheck 出错时 CI 失败。
9. （[决定](decisions/2026-12-14-roadmap-question-tool-and-tui.md)）extension 注册工具，并让工具拿到 ctx（参考 pi 的 `pi.registerTool`）：工具的 `execute` 能用 `ctx.ui` 等宿主能力；第一个用例是 question 工具——模型给出问题和候选项，用户选择后作为工具结果返回（复用 `ExtensionUI.select`；没有 UI 时返回错误结果）。~~会改 agent 层 `Tool` 接口~~ 按[设计](designs/2026-12-20-question-tool.md)不改 agent 层：coding-agent 定义 `ExtensionTool`，由 session 包装成 agent 工具（[决定](decisions/2026-12-26-extension-tools-in-coding-agent.md)）。已实现：`ExtensionTool` / `toAgentTools` / `extensionTools`、`createQuestionTool`、宿主在 interactive 和 rpc 模式装上 question；由 extension tools、question、host、host question smoke 覆盖（host question smoke 经过 `createHostSession` 检查发给模型的工具列表和 rpc 的 `extension_ui_request`）。
10. （同上决定）TUI 宿主（参考 pi 的 interactive TUI）：全屏界面、流式渲染、状态栏（`AgentUI.setStatus` 已留接口）；对话框用上下键选择列表代替输入编号。需要先写设计（终端 UI 库的选择、和现有 interactive / rpc 的关系）。 **已实现**（[设计](designs/2026-12-27-tui-host.md)，AI 全权实现）：`--mode tui` / `npm run tui`；自写差分渲染器（`src/tui/`）、对话记录 + 输入框 + 状态栏、↑↓ 对话框；由 tui smoke（含假终端上的随机差分测试）、tui mode smoke 覆盖，pty 中手动验证。回复的 Markdown 渲染和代码高亮也已完成（[设计](designs/2026-12-27-tui-markdown.md)），由 tui markdown smoke 覆盖。
11. 支持 MCP 2026-07-28 协议：用 `server/discover` 代替 `initialize` 握手，新版请求在 `_meta` 里带协议版本、clientInfo、clientCapabilities；连旧版 server 时退回 `initialize` 握手（接受 2024-11-05 到 2025-11-25 的旧版版本，参考 pi），新旧两种 server 都能连。`subscriptions/listen` 先不做。见[设计](designs/2026-12-16-mcp-protocol-2026-07-28.md)（已实现，由 mcp client smoke 覆盖失败表每一行，高德地图 MCP 已手动验证）。
12. 统一插件入口（参考 pi 的 `ExtensionAPI`）：插件写成 `(api) => { api.registerTool(...); api.on(...) }`，自己登记工具和 hook；权限确认插件迁过去。排在第 9 项（question 工具）之后，需要先写设计；`registerTool` 收集的工具复用第 9 项的 `extensionTools` → `toAgentTools`。

### 下一阶段设计焦点

1. `AgentUI` 放在哪个包、由谁创建；Agent 不应反向依赖 Host。
2. 持有关系：Host 持有 `CodingAgentSession`；Session 工厂构造并私有持有 Agent，同时直接持有 SessionStorage；不引入独立 SessionManager。
3. `coding-agent` 核心类的职责：组合模型、工具、session、hooks、sandbox 和事件。
4. 借鉴 Pi 的抽象：低层 Agent、产品级 AgentSession、StreamFn、AgentTool、ResourceLoader。

### 后续扩展

- `SessionEventHub` 暂不接入：未来统一处理 queue 状态、extension event、public listeners、持久化、agent_end 清理、compaction 和 retry。

设计草稿见 [Host、AgentUI 与 coding-agent 核心类](designs/2026-11-08-host-agent-ui-boundary.md)。

### 已知问题

- OpenAI translator 的 `parseToolArguments` 只保证是合法 JSON，不保证是对象（`null`、`[]` 会原样传下去，由 executor 的参数校验拦截）。
- `assertInSandbox` 的两种报错和以前不同：工作区根目录不存在时抛 `ENOENT`，链接成环时抛 `ELOOP`（不是 `escapes sandbox`）；都会拒绝操作。
- tools-smoke 用 `symlinkSync` 建链接，Windows 上没有权限时会报 EPERM；CI 加 Windows 时需要处理。
- 路径检查和实际读写之间有时间差（TOCTOU）：检查之后链接被替换，仍可能写到工作区外；彻底解决要靠系统级隔离。
- bash 不受路径约束（工具边界审查第 1 条）：需要隔离时在容器或沙箱中运行；权限确认插件只防误操作。
- MCP：server 返回的数据只用 `as` 断言类型，运行时不校验结构（如 `tools/list` 返回 `{ "tools": null }`），会在用到时报出难懂的错误；这类错误在连接阶段被捕获，那个 server 被跳过，不会让进程崩溃。以后可以用 typebox 给 MCP 的结果写 schema 校验。
- MCP（审查第 1 轮第 3–5 条，暂不处理）：超时或 abort 后不通知 server 取消；server 的 stderr 直接出现在终端里；启动连接时没有进度提示，卡住的 server 最多让启动等 discover 探测超时（最多 5 秒）加 2 倍请求超时（initialize、tools/list）。

### 待后续完成

- `SessionEventHub` 仍只是未来扩展骨架，暂不接入；后续统一处理 queue、extensions、public listeners、持久化和 agent_end 清理。

### 审查遗留

- 工具边界审查第 1、2、3、5 条已裁决，见[决定](decisions/2026-12-07-review-leftovers.md)；第 5 条（MCP 命令不存在时崩溃）和建议第 9 条（`env`、`isError`）已随 MCP 接入修复。
- 根 CLI/TUI 脚本由用户本人补回。
- 第 8–10 条建议仍待决定。

### 验证基线

```text
npm run typecheck  → 0 errors
npm run smoke      → agent smoke ok（含 Agent + mock stream 的事件序列、steering、follow-up）
                     ai smoke ok
                     coding-agent smoke ok
                     cross-package smoke ok
```

### 目标

`PROVIDER=mock` 时，CLI 能完成一次“请求工具 → 执行 → 结果回填 → 最终回复”，并能从事件流观察完整的 agent/turn/message/tool 生命周期。
