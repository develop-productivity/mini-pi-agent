# 上下文压缩第 5 步 · 代码审查

2026-12-06 · 第 1 轮审查 · 已按用户决定修改，用户决定不再开第 2 轮

设计：[2026-11-30-context-compaction.md](../designs/2026-11-30-context-compaction.md)。审查对象是第 5 步尚未提交的改动：每轮结束后按阈值自动压缩、`MINI_PI_CONTEXT_WINDOW`、`createSession({ compaction })`，以及 renderer / interactive 的相应调整。

## 验证（审查人实跑）

- `npm run typecheck`：0 errors；`npm run smoke`：全部通过。
- interactive、print、rpc 在 `MINI_PI_CONTEXT_WINDOW=1` 下正常结束；非法值报错、退出码 1。
- 临时脚本确认了第 1、2、4 条。

## 问题和用户的决定

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| 1 | 必须修 | 工具执行中被中止的一轮仍触发阈值压缩：assistant 消息的 stopReason 是 `tool_use`，只看它判断不出中止；中止后还会发一次摘要请求并写入 entry | 按建议改 | session 记录“这一轮调用过 `abort()`”，`prompt` 开始时重置；补工具执行中中止的测试；设计第 5 节同步 |
| 2 | 需要人判断 | 窗口较小（约 36000 以下）时，保留段本身超过阈值，每轮都真正调一次模型；设计的风险描述不成立 | B：窗口小时按比例缩小默认值 | 新增 `resolveCompactionSettings`：没指定的 `reserveTokens`、`keepRecentTokens` 取 min(默认值, 窗口 × 25%)；设计决定 9、风险描述更新 |
| 3 | 需要人判断 | 阈值压缩期间 rpc 客户端发 `prompt` 被拒、`steer` 只进队列、`get_state` 显示没在运行 | 留给第 6 步 | 设计决定 10、PROGRESS 记录 |
| 4 | 建议 | SDK 不检查 `compaction` 的值：`{ contextWindow: undefined }` 让阈值变成 NaN，永远不压缩；0、负数也被接受 | 改 | `resolveCompactionSettings` 忽略值为 undefined 的键，不是正整数、`reserveTokens` 不小于窗口时抛错 |
| 5 | 建议 | `CompactionSettings`、`CompactionResult` 没从包入口导出 | 改 | 从 `src/index.ts` 导出 |
| 6 | 建议 | interactive 用事件维护的“压缩中”标志没有测试 | 改 | `runInteractiveMode` 可以传入输入输出流；新增 interactive smoke，用内存流检查阈值压缩期间的输入被保留、不进 steer 队列，结束后回车作为新的一轮发出 |
| 7 | 建议 | session smoke 的注释过时 | 改 | 已改 |
| 8 | 建议 | provider 出错的一轮也触发阈值压缩 | 改 | 最后一条 assistant 消息是 `error` 时跳过；补测试；设计第 5 节写明 |

测试确认：逐个把“工具执行中中止仍压缩”“出错的一轮仍压缩”“中止标志不按轮重置”“interactive 不跟踪阈值压缩”“小窗口不缩放”改坏，对应测试都会失败。
