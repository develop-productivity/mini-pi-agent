# extension 工具在 coding-agent 定义，不改 agent 层的 Tool 接口

2026-12-26 · 用户拍板 · 生效（部分替代 [2026-12-14 的路线决定](2026-12-14-roadmap-question-tool-and-tui.md)第 9 步"会改 agent 层 `Tool` 接口"）

**决定**：需要宿主能力（UI）的工具用 coding-agent 自己的 `ExtensionTool`（`ctx` 多一个 `ui?`），由 session 在调用时读绑定的 UI、包装成 agent 层的 `AgentTool`；agent 层的 `Tool` 接口不变。见[设计](../designs/2026-12-20-question-tool.md)。

**为什么**
- agent 层不能依赖 coding-agent 的 `ExtensionUI`，给 `ToolContext` 加 `ui` 会破坏分层。
- 和 `composeToolHooks` 的做法对称：UI 在 session 创建之后才绑定，调用时再读。
- 以后给工具加宿主能力只改 coding-agent；统一插件入口（参考 pi 的 `ExtensionAPI`）以后再做，不受影响。
