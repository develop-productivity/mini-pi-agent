# 遗留审查问题的处理 · 代码审查

2026-12-07 · 两轮审查完成，已按用户决定修改；用户决定不再进行第 3 轮

决定：[2026-12-07-review-leftovers.md](../decisions/2026-12-07-review-leftovers.md)。

## 第 1 轮

范围：流式第 3–6 条（重复 start、`done.stopReason` 必填、OpenAI 不完整回复报错、测试）、`sse.ts` 流结束不退出、executor 的 abort 检查、DESIGN.md 中 bash 的说明。

验证：`npm run typecheck` 0 errors；`npm run smoke` 全部通过；审查人对 7 处修复逐一做了反向验证，均失败或超时，文件已还原。

结论：无「必须修」。

### 需要人判断

1. `mapStopReason` 由流式和 `complete()` 共用，`complete()` 遇到 null 或不认识的 finish_reason 也会报错，超出决定写的范围（`packages/ai/src/openai.ts`）。目前 src 中没有调用 `complete()` 的地方。
2. 白名单只认 4 种 finish_reason：旧版 `function_call` 会整条记成 error；OpenRouter 流中出错时发 `finish_reason: "error"` 并在 chunk 中带 `error` 对象，真实错误信息会丢失。

### 建议

3. `sse.ts` 的修复在决定范围之外，决定和 PROGRESS 中没有记录。
4. `parseToolArguments` 只保证是合法 JSON，不保证是对象。原有问题。
5. 工具边界第 2 条修完后要同步更新审查索引的状态。

### 用户的决定

- 第 1 条：接受，在决定中写明。
- 第 2 条：`function_call` 映射为 `tool_use`；chunk 带 `error` 时报出真实错误信息。由用户实现。
- 第 3 条：在决定中补记。
- 第 4 条：记入 PROGRESS 已知问题，本次不改。
- 第 5 条：工具边界第 2 条（符号链接）应用户要求由 AI 实现，状态已同步。

## 第 2 轮

范围：第 1 轮决定的落实（`function_call`、chunk 的 `error`）、符号链接修复（`packages/coding-agent/src/sandbox/path.ts`）、文档一致性。

验证：typecheck 0 errors；smoke 全部通过；审查人对 6 处修复做了反向验证，均失败；另试了 `/etc/passwd`、`.`、多层嵌套链接、成环链接，没有发现能写到工作区外的路径。

结论：无「必须修」。

### 需要人判断

1. 旧版 `function_call` 只映射了 finish_reason，没有解析 `delta.function_call`：旧版接口的工具调用会变成“正常结束、空回复”。测试用的是新版 `tool_calls` 加旧版 finish_reason 的组合，实际不会出现。

### 建议

2. `openai.ts` 多了一行没用到的 `import { error } from "node:console"`。
3. 悬空链接的相对目标按未解析的所在目录拼接：`a/b/lnk/d`（`lnk` 指回工作区根）会算成工作区内的另一个位置，和系统实际跟随的位置不同。不会越界。
4. Windows 上没有权限时 `symlinkSync` 报 EPERM，tools-smoke 会失败。
5. root 不存在时抛 `ENOENT`、链接成环时抛 `ELOOP`，错误信息和以前不同，未记录。
6. “允许不存在的多级路径”只说明路径检查放行，`write_file` 本身不建目录。
7. 流式生命周期审查记录的第 5 条小节没写第 1 轮后补的两项。

### 用户的决定

- 第 1 条：补上 `delta.function_call` / `message.function_call` 的解析，由 AI 实现；测试改用旧版的真实格式，流式和 `complete()` 各一个，反向验证通过。
- 第 2–7 条：按建议。删掉多余的 import；所在目录先 realpath 再拼接相对目标，新增 `a/b/lnk/relative-dangling` 用例（反向验证通过）；Windows 暂不处理；错误信息变化记入 PROGRESS；测试注释写明 `write_file` 不建目录；流式审查记录补一句。
- 改完不再进行第 3 轮审查，直接提交。
