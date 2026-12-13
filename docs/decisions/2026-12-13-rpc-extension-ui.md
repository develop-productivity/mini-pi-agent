# rpc 的 extension 对话框和 pi 对齐

2026-12-13 · 用户拍板（同意 AI 的建议） · 生效（替代[权限确认插件设计](../designs/2026-12-12-permission-gate.md)用户决定第 3 条的消息名）

**决定**：rpc 用 `extension_ui_request` / `extension_ui_response`；回答不是命令，不回响应，id 找不到时忽略；回答是 `confirmed` / `value` / `cancelled` 三种之一，请求带 `timeout`。保留三处不同于 pi 的地方：选项字段叫 `choices`，stdin 关闭时取消等待中的对话框，select 的 value 不在 choices 里按取消。

**为什么**
- 名字和 extension 术语一致；对话框超时或被中止后，调用方的回答晚到是正常情况，不该当成失败。
- 三种回答的可辨识联合让“取消”有明确写法，不靠“字段没传”推断。
- 三处不同：`choices` 和 `ExtensionUI.select` 的参数名一致；不取消会让 stdin 关闭后进程卡住；调用方可能回任意字符串，不能直接交给 extension。

关联：[权限确认插件](../designs/2026-12-12-permission-gate.md)、[术语：extension](2026-12-13-extension-terminology.md)。
