# 审查：接入 MCP 工具

关联：[设计](../designs/2026-12-13-mcp-integration.md)、[工具边界审查](2026-11-01-tool-boundary-migration.md)（第 5 条、建议第 9 条）。

## 第 1 轮（2026-12-14）

审查范围：提交 `0578e57`（MCP 第 1–4 步）。验证：smoke 全过，typecheck 0 错误；审查人另外复现了 rpc 模式下三个异常 server（往 stdout 写日志、命令不存在、卡在 initialize）时 stdout 为空、正常退出、没有残留子进程，以及 session 创建失败时 MCP 子进程被关闭。配置来源、格式、失败处理都符合用户的决定，依赖方向正确，没有和已有决定冲突。

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| 1 | 必须修 | server 的 stdin 管道断开（server 关了输入，或刚崩溃、exit 事件还没到）时，`send()` 写入得到 EPIPE，`child.stdin` 没有 `error` 监听，宿主进程崩溃 | 按建议 | 监听 `child.stdin` 的 `error`：当成连接已断，请求全部失败、报告一次、结束子进程；fake server 加 `--close-stdin-after-list`，client smoke 补“关了输入”和“崩溃后紧接着调用” |
| 2 | 建议 | 有数字 `id` 的消息都当成响应：server 发来的请求（如 ping）和等待中的请求同 id 时，顶掉了真正的结果 | 按建议 | 先看 `method`：有 method 的是 server 的请求或通知；请求要回应（ping 回 `{}`，其余回 -32601）；fake server 加 `--ping-during-call` |
| 3 | 建议 | 超时或 abort 后没有给 server 发 `notifications/cancelled`，server 继续执行 | 记为已知限制 | 写进设计“不做”和 PROGRESS 已知问题 |
| 4 | 建议 | 子进程 stderr 直接继承，server 的横幅和日志会插进 interactive 界面 | 记为已知限制 | 同上 |
| 5 | 建议 | 启动连接 MCP 时没有提示，卡住的 server 最多让启动等 2 倍超时 | 记为已知限制 | 同上 |
| 6 | 建议 | 启动失败的诊断报告两次（client 的 onDiagnostic 和 connect 的汇总） | 按建议 | client 只经 onDiagnostic 报告启动之后的问题，启动阶段的问题由 `start()` 的 reject 交给调用方；client / connect smoke 断言不重复 |
| 7 | 建议 | `--mcp-config` 指向目录、JSON 写错、缺 `mcpServers` 时只警告，不报错 | 改成报错 | `loadMcpConfig` 对整个文件不能用的情况返回 `config: null` 和 `error`；显式指定时报错退出，默认位置时报告后不用 MCP |
| 8 | 建议 | “session 创建失败时关闭 MCP”没有测试；第 1 条也缺测试 | 按建议 | fake server 加 `--pid-file`，connect smoke 让 session 创建失败后检查子进程已结束；第 1 条见上 |
| 9 | 需要人判断 | PROGRESS 新增的第 9 条（question 工具）、第 10 条（TUI）和 MCP 无关；MCP 在 PROGRESS 标“完成”而设计写“待审查” | 写进决定记录；MCP 那一行改成“完成，审查中” | 新增[决定](../decisions/2026-12-14-roadmap-question-tool-and-tui.md)；PROGRESS 已改 |

反向验证：第 1、6、7、8 条的修复各去掉一次，测试都能发现；第 1 条“EPIPE 后不结束子进程”也能发现；第 2 条在解析和处理两层都有防护，两层都去掉时能发现。

## 第 2 轮（2026-12-15）

审查范围：第 1 轮的修复。验证：smoke 全过，typecheck 0 错误。第 1、2、6、7、8、9 条修复到位且有测试；第 3–5 条按决定记为已知限制。

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| A | 必须修 | 第 2 条的修复引入回归：回应 server 请求时 `this.child` 可能已经是 null（close 过程中、stdin 断开后、exit 先于剩下的 stdout 数据），`send()` 抛 TypeError，宿主崩溃（审查人 5/5 复现） | 按建议 | `handleMessage` 只在连接还在时回应；`send()` 没有连接或 stdin 已销毁时什么都不做（两层）。fake server 加 `--ping-on-sigterm`，`--close-stdin-after-list` 模式下断开后继续发 ping；client smoke 补“关闭过程中 / 断开后 server 发请求” |
| B | 建议 | 第 1 条测试的断言 `/connection to server lost\|EPIPE\|exited/` 偏宽 | 按建议 | 改成只接受“连接断开”（这次调用发现，或已经由回应 ping 发现时的 not connected），不接受“server 退出” |
| C | 建议 | 回应 -32601 的分支和字符串 id 没有测试 | 按建议 | fake server 加 `--unknown-request-during-call`（字符串 id、不支持的方法，确认收到 -32601 才给结果） |

反向验证：A 的两层防护都去掉时测试能发现；去掉 -32601 回应时测试能发现。

## 第 3 轮（2026-12-15）

审查范围：第 2 轮 A、B、C 的修复。验证：smoke 全过（`mcp-client-smoke` 连跑 10 次无偶发失败），typecheck 0 错误。A 的两层防护单独都能防住、两层都去掉时测试能发现；审查人确认“stdin 已销毁而 child 不为 null”的状态到不了，不会引入新的挂起。B、C 修复有效。第 1 轮已确认的修复和第 3–5 条已知限制没有出现新的失败。

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| 1 | 建议 | ping 和“不支持的请求”两个用例回归时要等默认 60 秒超时才失败，失败信息只有 timed out | 改 | 两个用例的 server 配置设 `timeout: 2` |

结论：三轮完成，没有必须修，审查结束。
