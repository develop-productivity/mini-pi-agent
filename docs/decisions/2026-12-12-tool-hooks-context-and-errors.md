# 工具 hook：coding-agent 层带 ctx；出错时 before 拦截，after 视来源而定

2026-12-12 · 用户拍板 · 生效（同日修订：extension 的错误处理、runner 的定位）

**决定**：

1. coding-agent 层的 `ToolHooks` 第二个参数是 `ToolHookContext`（由 session 组合时提供），agent 层的 hook 签名不变。
2. 出错处理：before 出错一律拦截（内置 hook 和 extension 都是）；after 出错时，内置 hook 把结果换成错误，extension 由 runner 捕获、上报后跳过，继续下一个（参考 pi）。`composeToolHooks` 不捕获错误，容错由 hook 自己（或 runner）决定。
3. 将来的 extension runner 是独立的中心：为每个插手点各提供一个适配器。工具调用的适配器是 `toolHooks` 数组里的一项；其他插手点（用户输入、发请求前等）用到时再加，各自有自己的组合规则；只通知的事件走已有的 `session.subscribe`。

**为什么**
- “一切皆插件”：插件从文件加载，创建时拿不到 Host 的 UI，只能通过 ctx 拿到；ctx 会包含 UI，只能放在 coding-agent 层（依赖方向）。
- before 往往是权限检查，出错时放行不安全；after 只是加工结果，一个第三方插件的 bug 不应该让所有工具结果失败，但内置的脱敏等加工出错时不能把原结果发出去。
- 不同插手点的组合规则不同（第一个拦截生效 / 链式改写 / 只通知），不做通用 hook 机制；runner 不属于某一个插手点，否则 extension 只能在工具调用时插手。

关联设计：[工具调用前后的 hook](../designs/2026-12-08-tool-call-hooks.md)。
