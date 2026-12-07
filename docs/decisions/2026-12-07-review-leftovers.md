# 遗留审查问题的处理：流式第 3–6 条、工具边界第 1/2/3/5 条

2026-12-07 · 用户拍板 · 生效

**决定**：

| 条目 | 处理 |
|---|---|
| 流式第 3 条：重复 `start` | 只认第一次 `start`，后来的忽略 |
| 流式第 4 条：`done` 缺 stopReason | `StreamEvent` 的 `done.stopReason` 改为必填，由 provider 负责 |
| 流式第 5 条：OpenAI 缺 finish_reason | 流结束时没收到 finish_reason、tool 参数 JSON 解析失败、不认识的 finish_reason 都报错，不当成 `end_turn`。非流式的 `complete()` 共用同一个映射，finish_reason 为 null 或不认识时同样报错（审查后确认接受）。旧版 function calling（`delta.function_call` / `message.function_call`，finish_reason 为 `function_call`）解析成 tool call，id 由我们生成；chunk 带 `error` 对象时报出其中的真实错误信息 |
| 顺带：`sse.ts` 读到流结束后不退出 | 修复：流不以 `[DONE]` 结尾时迭代器会一直空转 |
| 流式第 6 条：测试缺口 | 随第 3、5 条补测试，连同第 2 轮延后的“流结束后 abort 复核”“跳过的工具不发执行事件” |
| 工具第 1 条：bash 绕过路径约束 | 不做字符串层面的拦截；文档写明 bash 不受路径约束，防线放到第 7 步的权限确认 |
| 工具第 2 条：符号链接绕过路径检查 | 现在修：两边都 realpath 后再比较，处理不存在的路径和悬空链接（用户要求由 AI 实现） |
| 工具第 3 条：已中止仍执行工具 | loop 已在每个工具前检查，视为已解决；executor 再加一层检查 |
| 工具第 5 条：MCP 命令不存在时进程崩溃 | 留到第 7 步接入 MCP 时一起修（连同建议第 9 条） |

**为什么**
- 不完整的回复被当成成功，会静默存进 session，比报错更难发现。
- bash 命令无法靠字符串检查做到安全，权限确认才是可靠的防线。
- MCP 尚未接入 CLI，现在修没有实际收益。

关联审查：[流式生命周期](../reviews/2026-11-22-pi-stream-lifecycle.md)、[工具边界迁移](../reviews/2026-11-01-tool-boundary-migration.md)。
