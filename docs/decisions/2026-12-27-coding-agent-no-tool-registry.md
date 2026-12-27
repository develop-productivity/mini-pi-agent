# createCodingAgentSession 不再接受 toolRegistry

2026-12-27 · 用户拍板 · 生效（替代 [question 工具设计](../designs/2026-12-20-question-tool.md)里 AI 提议、用户确认过的"同时传 `toolRegistry` 和 `extensionTools` 时报错"）

**决定**：coding-agent 的 `createCodingAgentSession` 参数类型里去掉 `toolRegistry`，注册表由 session 用 `tools` 和 `extensionTools` 自己建；agent 层的 `toolRegistry` 选项保留。

**为什么**
- 传了 `toolRegistry` 时 Agent 不读 `tools`，合并进去的 extension 工具会悄悄丢失；写进调用方的注册表或复制一份，都会产生调用方想不到的行为。
- 参考 pi：注册表只有 session 一个主人，以后统一插件入口在运行中登记工具、重建注册表也不会冲突。
- coding-agent 里没有调用方传过它，`createCodingAgentSession` 也不从包里导出，去掉不影响别人。
