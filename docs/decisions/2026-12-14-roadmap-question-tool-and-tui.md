# 路线：extension 注册工具（question 工具）和 TUI 宿主

2026-12-14 · 用户拍板 · 部分被替代：第 9 步"会改 agent 层 `Tool` 接口"被 [2026-12-26 的决定](2026-12-26-extension-tools-in-coding-agent.md) 替代，其余仍生效

**决定**：PROGRESS 增加两步——第 9 步“extension 注册工具并让工具拿到 ctx”（第一个用例是 question 工具：模型给出问题和候选项，用户选择后作为工具结果返回，复用 `ExtensionUI.select`）；第 10 步“TUI 宿主”（全屏界面、流式渲染、状态栏，对话框用上下键选择）。两步都要先写设计。

**为什么**
- 用户想实现这两项功能；question 工具让模型能主动向用户提问，是 `ExtensionUI` 的第二个使用者。
- 两项都参考 pi（`pi.registerTool` 和 question 示例、interactive TUI）。
- 第 9 步会改 agent 层 `Tool` 接口、第 10 步要选终端 UI 库，影响面大，先写设计再动手。

关联：[权限确认插件](../designs/2026-12-12-permission-gate.md)（`ExtensionUI.select`）、[MCP 审查](../reviews/2026-12-14-mcp-integration.md)第 9 条。
