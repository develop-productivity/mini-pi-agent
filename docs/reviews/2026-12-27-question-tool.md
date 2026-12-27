# extension 工具和 question 工具

2026-12-27 · 审查对象：提交 3a5757e、9bb1902、3cc5c67、948d8b7（`git diff ea2a1d6 948d8b7`）· [设计](../designs/2026-12-20-question-tool.md)

## 第 1 轮

结论：按方案 C 实现，名字和失败表与设计一致；agent 层没改，依赖方向没破坏；revert 4 个提交可回滚。typecheck 0 错误，smoke 全部通过。

用户事先的决定：没有「需要人判断」的条目就照建议全部修改；有的话先问用户。

| # | 级别 | 问题 | 失败场景 | 用户的决定 | 怎么改的 |
|---|---|---|---|---|---|
| 1 | 必须修 | 设计要求的宿主测试没写：没有经过 `createHostSession` 检查工具列表，rpc 下 question 的 `extension_ui_request` 没测 | 删掉 `bootstrap.ts` 里 `extensionTools: hostExtensionTools(options)`，smoke 仍全部通过；PROGRESS 的"由 host smoke 覆盖"没有支撑 | 照建议改 | `CreateHostSessionDeps` 加测试用的 `streamFn`；新增 host question smoke：三种模式发给模型的工具列表、rpc 下 `extension_ui_request` 的格式和回答后的结果；反向验证删掉那一行会被抓到；PROGRESS 改正 |
| 2 | 需要人判断 | rpc 默认装 question 且不设超时，不处理 `extension_ui_request` 的旧 rpc 调用方会卡住 | 只认 prompt 和事件的调用方：模型调用 question 后这一轮无限期挂起，直到 abort 或关闭 stdin | 只写文档，行为不变 | README 的「question 工具」和 `rpc/types.ts` 的 `RpcExtensionUIRequest` 说明写明调用方必须处理（至少回 cancelled） |
| 3 | 需要人判断 | 输入已关闭时 `select` 返回 undefined，模型收到"用户取消" | `printf "帮我选个数据库\n" \| cli`：stdin 关闭后模型调用 question，收到 `User cancelled the selection`，其实没人能回答 | 输入关闭时解绑 UI | interactive、rpc 在输入关闭时 `session.bindExtensions({ ui: undefined })`，question 走"没有 UI"分支；权限确认插件也按没有 UI 直接拦截。host question smoke 测两种模式（一行输入后马上关闭 → `ERROR: No UI available`），反向验证去掉解绑会被抓到；设计失败表加一行（关闭那一刻正在等的对话框仍按取消） |
| 4 | 需要人判断 | `toolRegistry` 的变更改掉了用户确认过的决定，记录里看不出是谁拍板，没有决定文件 | 无运行时影响 | 用户已在对话里拍板（"现在就改吧"），只补记录 | 新增[决定](../decisions/2026-12-27-coding-agent-no-tool-registry.md)，设计里注明用户拍板 |
| 5 | 建议 | abort 只测了工具本身，没经过 session | 说不出现在会坏的场景 | 照建议改 | question smoke 加经过 session 的 abort 用例：对话框里 `session.abort()`，结果是 `ERROR: Operation aborted`、isError |
| 6 | 建议 | 多导出了设计没列出的 `defineExtensionTool` | 无失败场景 | 照建议改 | 设计的方案和「用户的决定」里补上 |
