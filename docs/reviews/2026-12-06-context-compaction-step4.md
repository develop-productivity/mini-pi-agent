# 上下文压缩第 4 步 · 代码审查

2026-12-06 · 第 1 轮审查 · 无必须修，已按用户决定修改

设计：[2026-11-30-context-compaction.md](../designs/2026-11-30-context-compaction.md)。审查对象是第 4 步尚未提交的改动：`Agent.replaceMessages`、`buildContext` 修正、`CodingAgentSession.compact()` 和压缩事件、session 事件转发、interactive 的 `/compact` 和 renderer 显示。

## 验证（审查人实跑）

- `npm run typecheck`：0 errors。
- `npm run smoke`：全部通过。
- `PROVIDER=mock` 跑 interactive：`/compact` 显示开始和“没有可压缩的内容”；默认设置下 CLI 只能走到跳过，成功路径由 session smoke 覆盖。
- 临时脚本：连续压缩两次，第二次带上一次的摘要、范围从上一次保留的位置开始；监听器抛错交给 `onListenerError`，后面的监听器照常收到事件。

## 问题和用户的决定

没有「必须修」。

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| 1 | 需要人判断 | 压缩中调用 `dispose()` 不中止也不等待：dispose 立刻返回、监听器被清空，摘要请求结束后仍写入 compaction entry | 先中止，再等压缩结束 | `dispose()` 调用压缩的 `abort()` 并等待压缩结束；session smoke 覆盖 |
| 2 | 需要人判断 | 决定表第 7 条和设计正文不一致；不会发出的占位事件进了公开类型和 rpc 输出；和“SessionEventHub 暂不接入”的界线不清 | 占位事件先从公开类型去掉 | 从 `AgentSessionEvent` 删去占位事件；设计第 5 节、自审同步；新增[决定](../decisions/2026-12-06-session-event-forwarding.md)写明界线 |
| 3 | 建议 | `docs/PROGRESS.md` 未更新 | 改 | 已更新 |
| 4 | 建议 | `buildContext` 找不到切点、`replaceMessages` 运行中抛错没有测试 | 改 | compaction smoke 和 agent smoke 补测试；`replaceMessages` 另测了拷贝语义 |
| 5 | 建议 | 压缩中输入的文字被丢掉 | 改 | 压缩中输入的行先保留，结束后放回输入行；Ctrl+C 取回队列时改为追加，不覆盖 |

补充：`buildContext` 里 `firstKeptIndex === -1` 的判断和用 -1 去 `slice` 结果相同（`slice(-1, compactionIndex)` 总是空数组），测试只能保证行为，保留显式判断是为了让意图清楚。
