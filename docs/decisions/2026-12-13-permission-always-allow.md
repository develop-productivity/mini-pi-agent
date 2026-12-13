# 权限确认的“始终允许”：会话内、按完整命令记

2026-12-13 · 用户拍板 · 生效

**决定**：permission gate 提供 Allow once / Always allow (this session) / Deny 三个选项；“始终允许”按完全相同的命令字符串记在 gate 闭包的 `Set` 里，只在当前 session 内有效，不写配置文件、不做“始终拒绝”；为此 `ExtensionUI` 增加 `select(title, choices, options)`，`ConfirmOptions` 改名 `DialogOptions`。

**为什么**
- 按完整命令记范围最小；按规则记（如“sudo 都允许”）会让同一规则下的任何命令都免问，等于在安全网上开口子。
- 记忆是权限策略的状态，放在 gate 里；UI 只负责问，`select` 是通用对话框（参考 pi 的 `ctx.ui.select`），不认识权限的选项。
- 持久化要设计存储位置、格式和撤销方式，单独做；“始终拒绝”价值不大，拒绝后模型通常会换做法。

关联：[权限确认插件](../designs/2026-12-12-permission-gate.md)、[术语：extension](2026-12-13-extension-terminology.md)。
