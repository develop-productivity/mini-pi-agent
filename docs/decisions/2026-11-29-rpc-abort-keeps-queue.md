# rpc 的 abort 不清空队列

2026-11-29 · 用户拍板 · 生效

**决定**：rpc 模式的 `abort` 命令只调用 `session.abort()`，不清空 steering / follow-up 队列；调用方要取回排队消息时，先发 `clear_queue`（响应的 `data` 里带回被清掉的消息），再发 `abort`。

**为什么**
- 延续 [abort 不自动清空队列](2026-11-18-abort-queue-handling.md)：排队消息怎么处理由上层决定，rpc 的调用方就是上层。
- `abort` 的响应不带 `data`，如果顺手清空，被清掉的消息会直接丢失。
- 风险：调用方只发 `abort` 时，旧的排队消息会被下一次运行取出；这一点写在 rpc-mode 的注释里。
