# 设计文档

一个主题一个文件，按日期排。末尾附自审结论和用户的决定。

| 日期 | 设计 | 状态 |
|---|---|---|
| 10-24 | [做成 monorepo](2026-10-24-monorepo.md) | 已执行，PR #1 CI 通过，待合并 |
| 11-01 | [工具边界迁移](2026-11-01-tool-boundary-migration.md) | 已执行，typecheck 和 smoke 通过 |
| 11-08 | [Host、AgentUI 与 coding-agent 核心类](2026-11-08-host-agent-ui-boundary.md) | 设计草稿，等待用户拍板 |
| 11-19 | [coding-agent SDK 入口](2026-11-19-coding-agent-sdk.md) | 已实现，第 1 轮审查问题已按用户决定处理 |
| 11-22 | [参考 pi 的流式生命周期](2026-11-22-pi-stream-lifecycle.md) | 部分实现，待决策项见审查记录 |
| 11-22 | [Host 运行模式：interactive / print / rpc](2026-11-22-host-modes.md) | 骨架已建，TODO 待用户实现 |
| 11-30 | [上下文压缩](2026-11-30-context-compaction.md) | 用户已确认，已完成 |
| 12-08 | [工具调用前后的 hook](2026-12-08-tool-call-hooks.md) | 用户已确认，第 1、2 步已完成 |
| 12-12 | [权限确认插件（permission gate）](2026-12-12-permission-gate.md) | 用户已确认，已完成，两轮审查结束 |
| 12-13 | [接入 MCP 工具](2026-12-13-mcp-integration.md) | 用户已确认，已完成，三轮审查结束 |
| 12-16 | [MCP 支持 2026-07-28 协议（兼容旧版）](2026-12-16-mcp-protocol-2026-07-28.md) | 已实现 |
| 12-20 | [extension 工具和 question 工具](2026-12-20-question-tool.md) | 已实现 |
| 12-27 | [TUI 宿主（差分渲染）](2026-12-27-tui-host.md) | 已实现 |
| 12-27 | [TUI 的 Markdown 渲染和代码高亮](2026-12-27-tui-markdown.md) | 已实现 |
| 01-02 | [统一插件入口（ExtensionAPI）](2027-01-02-extension-api.md) | 用户已确认，实现中 |
