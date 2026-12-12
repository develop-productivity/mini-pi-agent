# 工具调用前后的 hook · 代码审查

2026-12-12 · 两轮完成，无遗留必须修，已按用户决定修改

设计：[2026-12-08-tool-call-hooks.md](../designs/2026-12-08-tool-call-hooks.md)。范围：第 1 步（agent 层，已提交）和第 2 步（coding-agent 层）。

## 验证

`npm run typecheck` 0 errors；`npm run smoke` 全部通过；审查人对第 2 步的 5 处逻辑做了反向验证，均失败。

## 问题

### 必须修

1. 参数校验移出了 try/catch（`packages/agent/src/tools/executor.ts` 的 `prepareToolCall`）：schema 里有 JS 不认的正则时校验抛错，整轮中断，没有 `tool_execution_end`，tool call 没有结果，`prompt()` 抛错。改动前会转成 ERROR 文本。
2. 工作区多了一个实验文件 `packages/coding-agent/src/runtime/scratch.ts`，提交会进入公开仓库的 src。

### 需要人判断

3. before hook 不响应 signal 时，abort 打断不了等待，`prompt()` 不返回。
5. loop 第 1 步因 abort 跳过的调用不经过 after hook，审计类 hook 看不到。

### 建议

4. 响应 abort 而 reject 的 hook，结果是 `beforeToolCall failed: ...` 而不是 `Operation aborted`。
6. session 在数组为空时也装上组合后的 hook（行为等价）。
7. 设计、PROGRESS 没有同步第 2 步；修订一节编号顺序错乱。
8. `executeTool` 的检查顺序从“abort → 校验”变成“校验 → abort”。

## 用户的决定

全部按建议，第 1 条由 AI 修改：

- 第 1 条：`prepareToolCall` 捕获校验异常并转成 ERROR 结果；loop-smoke 新增“schema 正则非法”场景（事件成对、本轮照常结束、`executeTool` 同样返回 ERROR），反向验证通过。
- 第 2 条：删除。
- 第 3 条：接受约定“hook 必须响应 signal”（参考 pi：对话框接收 signal，abort 时自己结束并返回默认值），写入设计的风险一节；由权限确认插件的实现和测试保证。
- 第 4 条：before 的 catch 中先判断 `signal.aborted`，统一为 `ERROR: Operation aborted`；新增测试，反向验证通过。
- 第 5 条：保持，写入设计的实现记录。
- 第 6、8 条：不改，第 8 条写入实现记录。
- 第 7 条：已同步。

同时，用户决定核心范围和 pi 保持一致（见[决定](../decisions/2026-12-12-core-scope-like-pi.md)）。

## 第 2 轮

验证：typecheck 0 errors；smoke 全部通过；对第 1 轮两处修复重新做了反向验证，均失败。第 1 轮决定均已落实。

结论：无「必须修」，代码无新问题，剩下的是文档没跟上“核心不内置权限”的决定。

### 建议

1. 设计第 9 行仍说权限确认是 bash“唯一可靠的防线”，和新决定矛盾。
2. DESIGN.md：“权限必须问用户”“TUI 的权限弹窗”与“插件默认不装”矛盾；目录图里的 `sandbox/permissions.ts`、`hooks/`、`.permission.json` 与实际不符。
3. README 把还没实现的权限插件写成了已有。
4. 设计的“怎么验证”和实现记录与实际测试对不上（测试位置、场景数），修订一节混进了实现记录。
5. “hook 必须响应 signal”只约定了 before，after 也会被 await。

### 需要人判断

6. 组合层在多个 before hook 之间不检查 abort：一个 hook 因 abort 放行后，后面的仍会被调用；不守约定的 hook 可能在 abort 后再弹确认。

### 用户的决定

全部按建议：第 1–5 条改文档（约定扩到 before 和 after）；第 6 条和 pi 一致，组合层不加检查，完全靠约定，写入设计的风险一节。只改文档，不再进行第 3 轮。
