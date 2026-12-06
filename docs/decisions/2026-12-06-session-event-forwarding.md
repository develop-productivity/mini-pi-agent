# session 转发 Agent 事件，对外只有一种监听器

2026-12-06 · 用户拍板 · 生效

**决定**：`CodingAgentSession` 向 Agent 只订阅一次，把 `AgentEvent` 转发给自己的监听器集合；session 自己的事件（目前只有 `compaction_start` / `compaction_end`）发给同一组监听器。对外的事件类型是 `AgentSessionEvent = AgentEvent | 压缩事件`，只包含真正会发出的事件；`session_start`、`session_end`、`entry_appended`、`session_error` 等计划中的事件，真正发出时再加入。

**为什么**
- 调用方（renderer、rpc、SDK）只能拿到 session，拿不到 Agent；一个入口、一条按时间排序的事件流、一个取消函数。
- 同一个监听器只登记一处，监听器错误只在 `session.emit` 里交给 `onListenerError`，Agent 不再需要它。
- 公开类型和 rpc 输出里的事件就是对外承诺，不承诺不会发出的事件。

和[SessionEventHub 暂不接入](2026-11-22-defer-session-event-hub.md)的界线：这次只在 session 里实现了“对外监听器”这一部分；持久化仍然通过 Agent 的 `onLifecycleEvent`，queue、extensions、retry 都没有接，`SessionEventHub` 本身仍不接入。
