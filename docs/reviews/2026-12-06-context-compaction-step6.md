# 上下文压缩第 6 步 · 代码审查

2026-12-06 · 第 1 轮审查 · 无必须修；已按用户决定处理

设计：[2026-11-30-context-compaction.md](../designs/2026-11-30-context-compaction.md)。审查对象是第 6 步的改动：rpc 的 `compact` 命令、压缩期间 rpc 的行为（`get_state` 增加 `isCompacting`，压缩期间拒绝 `prompt` / `steer` / `follow_up` / `compact`）、rpc 模式可传入输入输出流、新增 rpc smoke。

## 验证（审查人实跑）

- `npm run typecheck`：0 errors；`npm run smoke`：全部通过。
- cli rpc 模式（`MINI_PI_CONTEXT_WINDOW=4000` + 长消息）：阈值压缩事件顺序正确，`compact` 先发事件再回应，刚压缩过时 `data` 为 `null`。
- 临时脚本：手动压缩中 `abort` → `compaction_end { errorMessage }` 和 `compact` 的 `success: false`，之后能继续 `prompt`；摘要出错同样处理正确。

## 问题

| # | 级别 | 问题 | 处理 |
|---|---|---|---|
| 1 | 需要人判断 | 压缩期间拒绝 `steer` / `follow_up` 是 AI 定的；和 interactive（保留输入，结束后作为新的一轮发出）不一致。客户端不处理失败时消息会丢；另一种做法是缓存到压缩结束后自动发出 | 用户决定：先缓存，压缩结束后自动发出（第一条作为 prompt，其余作为 follow_up）；压缩被中止时留到下一次 prompt，`clear_queue` 可取回。rpc smoke 覆盖 |
| 2 | 建议 | smoke 没覆盖 `compact` 的失败路径（压缩中 `abort`、摘要出错）；失败分支若不清 `running`，之后所有 `prompt` / `compact` 都会被拒 | 已补测试；确认把失败分支的 `running = undefined` 去掉时测试失败 |
| 3 | 建议 | rpc smoke 用 `setTimeout(20)` 等 `running` 清掉 | 保留，在测试开头写明原因：经真实 stdio 时剩下的都是微任务，内存流同进程才需要等 |
| 4 | 建议 | `agent_end` 之后到 `session.prompt()` 返回之间，`isRunning`、`isCompacting` 都是 false，但 `prompt` 仍会被拒 | `RpcState` 注释写明：以收到 `agent_end`（之后若有 `compaction_start`，则是 `compaction_end`）为准 |
| 5 | 建议 | PROGRESS、设计索引先写了“已完成”，审查记录还没写 | 补本记录 |

补充：写第 2 条的测试时发现，测试里的替身摘要流要像真实 provider 一样处理“请求开始前 signal 就已中止”的情况，否则会一直等下去；这是测试替身的问题，`generateSummary` 把 signal 交给了 provider，真实的 `fetch` 会立刻失败。
