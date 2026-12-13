# 审查：权限确认插件（permission gate）和 extension 对话框

关联：[设计](../designs/2026-12-12-permission-gate.md)、[rpc 对话框的决定](../decisions/2026-12-13-rpc-extension-ui.md)、[始终允许的决定](../decisions/2026-12-13-permission-always-allow.md)。

## 第 1 轮（2026-12-13）

审查范围：设计第 1–5 步的全部改动。验证：smoke 全过，typecheck 0 错误；依赖方向、默认不装可回滚、rpc stdout 只有协议数据、“始终允许”语义均符合决定，没有超出范围。

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| 1 | 必须修 | rpc：stdin 关闭后模型再发一条危险命令，新的对话框没人回答也没有超时，`running` 结束不了，进程退不出 | 按建议 | `inputClosed` 标志：关闭后 `requestDialog` 直接按取消、不发请求；rpc-dialog-smoke 补“关闭后同一轮再弹一次” |
| 2 | 建议 | interactive：同一场景下第二次 `ask` 里 `rl.prompt()` 抛错，Promise reject，违反“永远不 reject”，并留下对话框、监听和计时器 | 按建议 | `closed` 时直接按取消；interactive-dialog-smoke 补同样的场景（不 reject、不再打印问题、不留计时器） |
| 3 | 需要人判断 | 对话框期间 abort，工具结果是“blocked by user”，设计写的是 loop 给出 “Operation aborted”（loop 先看 block，走不到 abort 检查） | 选 a：在 gate 里处理 | select 返回后先查 `ctx.signal.aborted`，拦截理由为 “aborted while waiting for confirmation”；设计流程图同步；permission-gate-smoke 补用例 |
| 4 | 建议 | 自定义 `patterns` 带 g / y 标志时，同一条命令第二次因 `lastIndex` 匹配不上而被放行 | 写文档 | `isDangerousCommand` 和 `PermissionGateOptions.patterns` 的注释写明不要带 g / y |
| 5 | 建议 | rpc 回答同时带 `cancelled: true` 和合法 `value` 时按选中处理，危险命令被放行 | 按建议 | 带 `cancelled` 一律按取消（confirm 同理）；rpc-dialog-smoke 补两个用例 |
| 6 | 建议 | 测试缺口：真实 gate + 两种 UI 的 Always allow 端到端；interactive 的 SIGINT 和对话框一起出现 | 先不做 | — |
| 7 | 建议 | `cli.ts` 的参数说明漏了 `--confirm-dangerous` | 按建议 | 已补 |

反向验证：第 1、2、3、5 条的修复各去掉一次，测试都能发现。

## 第 2 轮（2026-12-13）

审查范围：第 1 轮的修复。验证：smoke 全过，typecheck 0 错误；审查人在副本里逐个去掉 5 处修复，对应测试都失败。第 1 轮 #1、#2、#3、#5、#7 已修好，#4 按决定写了文档，没有超出范围。

| # | 级别 | 问题 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|
| 1 | 建议 | rpc 用 `"cancelled" in response` 只看键不看值：`{ value: "Allow once", cancelled: false }` 也按取消（只会多拦，不会误放行；协议里 `cancelled` 只能是 `true`） | 不改：看不懂的回答按取消 | — |

结论：没有必须修，审查结束。
