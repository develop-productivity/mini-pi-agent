# mini-pi-agent 架构设计
mini-pi-agent 用来学习抽象：自己实现最小内核、会话、工具、流式和扩展机制。
企业生产直接接 Pi SDK：不要把 mini-pi 当生产框架，重点做隔离、会话服务、权限、可观测性和可靠性封装。

## 运行时分层

```
Host（CLI / TUI / RPC）
  │ 创建并持有
  ▼
CodingAgentSession（coding-agent/runtime）
  ├── 持有 SessionStorage
  ├── 配置工具、sandbox、hooks
  ├── 订阅 Agent 事件并持久化事实
  └── 创建并持有
        ▼
      Agent（agent/core）
        ├── 持有当前运行状态、队列、事件总线和 ToolRegistry
        ├── 调用 agent loop
        │     └── 模型调用 → @mini-pi/ai
        └── 通过 executor 调用 AgentTool
              └── 具体工具实现 → sandbox / 文件 / bash / MCP
```

关键区别：

- `Host → CodingAgentSession → Agent` 是持有和调用方向。
- `agent → @mini-pi/ai` 是模型依赖，不是独立的下层运行时。
- `session/` 是 `CodingAgentSession` 持有的持久化组件，不画在 loop 下面。
- `sandbox` 是 `coding-agent` 中工具实现使用的执行适配能力，不是 Agent loop 的下一层。
- Agent loop 只依赖 `AgentTool`、模型调用和事件抽象，不知道 sandbox、文件或 MCP 的具体实现。

## mini-pi 精简方案

### 目标

在 mini-pi-agent 中实现一个**可运行的编程智能体**，核心理念是
"一切皆插件"，但模块尽量精简——不做 web，不做 metrics，不做会话配额。

### 精简原则

1. **Host 只负责外部交互和组合入口**——不实现 Agent 循环
2. **CodingAgentSession 是产品运行时**——组合 Agent、SessionStorage、工具和资源
3. **Agent loop 只依赖抽象**——模型、工具和事件，不依赖 sandbox 或具体宿主
4. **sandbox 是工具执行适配器**——由 `coding-agent` 提供，不由 Agent loop 实现
5. **模块按职责拆分**——简单模块可以单文件，复杂能力按内聚职责拆分

### 项目结构

npm workspaces monorepo，依赖只能往下：`coding-agent → agent → ai`。

```
mini-pi-agent/
├── packages/
│   ├── ai/src/                   # @mini-pi/ai —— 模型接入（runtime 的 provider 部分）
│   │   ├── types.ts              # Message / Tool / CompletionRequest / Response
│   │   ├── factory.ts            # provider 表；apiConfigFromEnv() 读 env，createApi(config) 不读
│   │   ├── openai.ts             # OpenAI 兼容 translator（DeepSeek/OpenRouter）
│   │   └── mock.ts               # 离线确定性 mock
│   ├── agent/src/                # @mini-pi/agent —— agent_loop
│   │   ├── core/agent.ts         # while 循环 + turn + abort + steering
│   │   ├── core/events.ts        # AgentEvent + EventBus
│   │   └── tools/
│   │       ├── types.ts          # AgentTool + ToolContext + defineTool
│   │       ├── registry.ts       # 实例级 ToolRegistry
│   │       └── executor.ts       # 参数校验 + 统一执行入口
│   └── coding-agent/src/         # @mini-pi/coding-agent
│       ├── runtime/              # CodingAgentSession + sdk.ts（createSession，对外唯一组装入口）+ tool-hooks.ts（工具 hook 的组合）
│       ├── host/                 # args / bootstrap / renderer / cli（入口分发）/ modes（interactive、print、rpc、tui）
│       ├── tui/                  # 差分渲染器、终端接口、按键解析、组件、Markdown 渲染和代码高亮（不依赖 session）
│       ├── tools/builtin.ts      # bash / read_file / write_file / edit_file
│       ├── session/              # append-only JSONL + buildContext
│       ├── extensions/           # 给 extension 的能力：ExtensionUI、ExtensionBindings
│       ├── permissions/          # 权限确认 extension（默认不装）
│       ├── sandbox/              # path.ts / bash.ts
│       └── mcp/                  # client / loader / adapter / connect（Host 按配置接入）
├── demo/                         # 单文件 demo，不依赖任何包
├── packages/*/test/              # 包内 smoke
├── scripts/smoke.ts              # 跨包冒烟测试
├── .env.example
├── package.json                  # workspaces
└── tsconfig.json
```

### 各层要点

#### Agent + agent_loop

保留的核心：
- 两层 while 循环（inner: tool_call, outer: turn + steering）
- AbortController 中止当前 turn
- steering / follow-up 两个队列
- 事件总线 emit agent_start/end, turn_*, message_*, tool_execution_*

#### CodingAgentSession（产品运行时）

保留的核心：
- Tool 接口和 registry 属于 `@mini-pi/agent`
- 内置工具、sandbox、hooks 和 MCP 由 `coding-agent` 组合后注入 Agent
- Provider：`createApi()` → `{ complete(req), stream(req) }`；Agent loop 直接用 `stream()` 输出的 `StreamEvent`
- 上下文压缩（`coding-agent` 的 `compaction/`）：手动或每轮结束后超过阈值时，调用不带 tools 的模型生成摘要，append 一条 compaction entry，历史不删；`buildContext` 用“摘要 + 保留段 + 之后的消息”重建上下文（见 `docs/designs/2026-11-30-context-compaction.md`）
- Session：append-only JSONL，`appendMessage()` + `getEntries()` + `buildContext()`
- Hooks：`register(kind, matcher, hook)` + `run(kind, ctx, toolName?)`
- MCP：stdio JSON-RPC，外部 server 的 tool 注册为本地 Tool
- Skills：从 skills/ 目录加载 .md，元数据注入 system prompt

#### sandbox（工具执行适配层）

保留的核心：
- 路径约束：所有文件操作限定在 SANDBOX_ROOT 下；先解析符号链接（realpath）再比较，链接到工作区外的路径会被拒绝
- bash 执行：超时、输出上限、进程树 kill、abort signal。**bash 不受路径约束**：`cwd` 只是起始目录，不是安全边界，命令可以用绝对路径或 `cd ..` 访问工作区外的文件。需要隔离时，把整个 agent 放进容器或沙箱运行（参考 pi）；权限确认只是防误操作的安全网，不是安全边界
- 权限确认不在核心：作为插件提供（`ToolHooks` + `ctx.ui`），默认不装，见[决定](decisions/2026-12-12-core-scope-like-pi.md)

#### Host（外部适配层）

保留的核心：
- CLI：readline + AgentUi 接口 + 给插件用的确认 UI
- TUI：raw mode + ANSI 渲染 + steering/follow-up 模式 + spinner + 鼠标滚轮翻看之前的内容 + 给插件用的确认 UI

### "一切皆插件"在 mini-pi 中的体现

```
内置工具 (coding-agent/tools/builtin.ts)
    ├── bash        → sandbox/bash.ts（超时、输出上限；不受路径约束）
    ├── read_file   → sandbox/path.ts（路径约束）
    ├── write_file  → sandbox/path.ts（路径约束）
    └── edit_file   → sandbox/path.ts（路径约束）

插件工具 (plugins/)
    ├── MCP server  → mcp/ 按 ~/.mini-pi/mcp.json（或 --mcp-config）连接，每个 server 的 tool 包装成 Tool，由 Host 经 tools 传给 SDK
    └── Skills      → skills.ts 加载 skills/*.md，read_skill 注册为 Tool

    ↓ 全部归一成同一个 Tool 接口 ↓

Agent 持有的 ToolRegistry
    registry["bash"] = { execute: ... }
    registry["mcp__filesystem__read"] = { execute: ... }
    registry["read_skill"] = { execute: ... }

    ↓ agent_loop 只认这个表 ↓

core/agent.ts
    for (const tc of response.message.toolCalls) {
        const result = await executeTool(tc.name, tc.arguments, signal)
    }
```

agent_loop 不知道、也不需要知道一个 tool 是内置的还是来自 MCP 的还是来自 skill 的。
它只调 `executeTool(name, args)`，注册表负责找到对应的 `Tool` 并执行。

### 实现顺序

按依赖从底向上（路径相对 `packages/`）：

1. `ai/src/types.ts` — Message/Tool/CompletionRequest/Response 类型定义
2. `ai/src/openai.ts` — OpenAI 兼容 translator（DeepSeek）
3. `ai/src/factory.ts` — createApi()
4. `coding-agent/src/sandbox/path.ts` — 路径约束
5. `coding-agent/src/sandbox/bash.ts` — 带安全约束的 bash
6. `coding-agent/src/permissions/` — 权限确认插件（默认不装）
7. `agent/src/tools/registry.ts` — Tool 接口 + 注册表 + 参数校验
8. `coding-agent/src/tools/builtin.ts` — bash/read_file/write_file/edit_file
9. `agent/src/tools/executor.ts` — 统一执行入口
10. `coding-agent/src/session/storage.ts` — JSONL 存储 + buildContext
11. `coding-agent/src/hooks/registry.ts` — 简化版 hooks
12. `agent/src/core/events.ts` — 事件总线
13. `agent/src/core/agent.ts` — 主循环
14. `coding-agent/src/host/cli.ts` — CLI 宿主
15. `coding-agent/src/tui/` + `host/modes/tui.ts` — TUI 宿主（差分渲染）
16. `coding-agent/src/plugins/mcp.ts` — MCP 插件（可选）
17. `coding-agent/src/plugins/skills.ts` — Skills 插件（可选）

### 保留 vs 砍掉

| 保留 | 砍掉 | 理由 |
|---|---|---|
| agent_loop 两层循环 | metrics 统计 | mini-pi 不需要 token 计数 |
| 事件总线 | web 宿主 | 只做 CLI + TUI |
| steering/follow-up | 会话隔离/配额 | 单用户单会话 |
| abort | session manager | 不做多会话 |
| Tool 注册表 + 参数校验 | subagent、plan mode | 核心不做（参考 pi），需要时写成插件 |
| 工具调用 hook（权限确认作为插件） | retry + 退避 | 放到 provider 内部简化 |
| MCP 插件 | | |
| Skills 插件 | | |
| 流式输出（SSE） | | 已实现：agent loop 基于 stream() |
| 上下文压缩 | | 已实现：手动 + 阈值，摘要只 append 一条 entry，历史不删 |
| append-only JSONL | | |
| 路径约束 + bash 约束 | | |
| OpenAI 兼容格式 + mock | Anthropic 原生格式 | DeepSeek、OpenRouter 都走 OpenAI 兼容接口，一种 translator 就够 |
| TUI 鼠标滚轮翻看之前的内容 | | 长对话必须能往回翻；tui 画在主屏幕上，用终端自己的滚动历史翻看（见 [TUI 设计](designs/2026-12-27-tui-host.md)） |
| 给插件用的简单确认 UI（允许 / 拒绝） | 复杂的权限弹窗交互 | 权限确认是插件、默认不装（参考 pi）；装了时只需要简单确认 |
| session：按 storage / projection / types 等职责拆分 | | 复杂运行时的职责需要独立文件 |
| MCP：按 client / adapter / loader / types 拆分 | | 外部协议和传输生命周期不适合塞进单文件 |
