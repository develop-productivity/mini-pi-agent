# 决定记录

一个决定一个文件，按日期排。被推翻的不删，标「已被替代」并写上新文件名。

| 日期 | 决定 | 状态 |
|---|---|---|
| 10-24 | [做成 npm workspaces monorepo](2026-10-24-monorepo.md) | 生效 |
| 10-24 | [规则和记录只放本仓库](2026-10-24-self-contained.md) | 生效 |
| 10-24 | [学习笔记不公开](2026-10-24-learn-note-private.md) | 生效 |
| 10-24 | [范围：只做 OpenAI 兼容格式；TUI 要能滚动、要有简单的权限弹窗；session 和 MCP 各一个文件](2026-10-24-scope-tui-provider.md) | 部分被替代（session/MCP 单文件限制） |
| 10-24 | [流式输出和上下文压缩都要做](2026-10-24-streaming-compaction.md) | 部分被替代（先非流式的顺序） |
| 11-01 | [延后处理工具边界审查的必须修问题](2026-11-01-defer-tool-review-fixes.md) | 部分被替代（第 4、6 条已处理） |
| 11-08 | [Session 和 MCP 按职责拆分](2026-11-08-session-mcp-file-layout.md) | 生效 |
| 11-08 | [大改动经用户确认后可以扩大范围](2026-11-08-large-change-confirmation.md) | 生效 |
| 11-08 | [不引入独立的 SessionManager](2026-11-08-no-session-manager.md) | 生效 |
| 11-08 | [CodingAgentSession 负责构造 Agent](2026-11-08-session-owns-agent-construction.md) | 生效 |
| 11-10 | [运行时组合关系](2026-11-10-runtime-composition-architecture.md) | 生效 |
| 11-22 | [流式生命周期审查问题延后到下一次 session](2026-11-22-defer-stream-lifecycle-decisions.md) | 生效 |
| 11-22 | [SessionEventHub 暂不接入](2026-11-22-defer-session-event-hub.md) | 生效；后续扩展 |
| 11-18 | [Agent loop 直接基于流式接口](2026-11-18-streaming-in-loop.md) | 生效 |
| 11-18 | [模型由调用方指定，记录在 AgentState](2026-11-18-model-in-agent-state.md) | 生效 |
| 11-18 | [assistant 消息带上 stopReason 和 errorMessage](2026-11-18-assistant-stop-reason.md) | 生效 |
| 11-18 | [abort 不自动清空队列，由上层取回排队消息](2026-11-18-abort-queue-handling.md) | 生效 |
| 11-19 | [参考 pi 提供 coding-agent SDK 入口](2026-11-19-coding-agent-sdk.md) | 生效 |
| 11-24 | [失败的 assistant 消息：去掉 toolCalls，保留文字](2026-11-24-failed-assistant-messages.md) | 生效 |
| 11-25 | [写作流程：用户先写一版，AI 检查和提示](2026-11-25-write-first-workflow.md) | 生效 |
| 11-29 | [rpc 的 abort 不清空队列](2026-11-29-rpc-abort-keeps-queue.md) | 生效 |
| 12-06 | [session 转发 Agent 事件，对外只有一种监听器](2026-12-06-session-event-forwarding.md) | 生效 |
| 12-07 | [遗留审查问题的处理（流式 3–6、工具边界 1/2/3/5）](2026-12-07-review-leftovers.md) | 生效 |
| 12-12 | [工具 hook 带 ctx；before 出错拦截，after 视来源而定；runner 为每个插手点提供适配器](2026-12-12-tool-hooks-context-and-errors.md) | 生效 |
| 12-12 | [核心不内置权限、plan mode、subagent；需要时写成插件，隔离靠容器](2026-12-12-core-scope-like-pi.md) | 生效 |
| 12-13 | [术语：extension；宿主能力用 bindExtensions 绑定](2026-12-13-extension-terminology.md) | 生效 |
| 12-13 | [权限确认的“始终允许”：会话内、按完整命令记](2026-12-13-permission-always-allow.md) | 生效 |
| 12-13 | [rpc 的 extension 对话框和 pi 对齐](2026-12-13-rpc-extension-ui.md) | 生效 |
| 12-14 | [路线：extension 注册工具（question 工具）和 TUI 宿主](2026-12-14-roadmap-question-tool-and-tui.md) | 部分被替代（见 12-26） |
| 12-26 | [extension 工具在 coding-agent 定义，不改 agent 层的 Tool 接口](2026-12-26-extension-tools-in-coding-agent.md) | 生效 |
| 12-27 | [createCodingAgentSession 不再接受 toolRegistry](2026-12-27-coding-agent-no-tool-registry.md) | 生效 |
