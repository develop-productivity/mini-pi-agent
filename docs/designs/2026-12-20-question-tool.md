# extension 工具和 question 工具（让用户从选项中选择）

2026-12-20 · 用户起草，AI 整理 · 用户已确认（2026-12-26），已实现

## 要解决什么

现在模型遇到需要用户拍板的事，只能在回复里提问、结束这一轮；extension 只能拦截工具调用，不能新增需要 UI 的工具。

现状：工具的 `execute(args, ctx)` 拿到的 `ctx` 是 agent 层的 `ToolContext`，只有 `signal` 和 `onProgress`；UI 只有 hook 拿得到（`composeToolHooks` 创建的 `ToolHookContext` 里有 `ui?`，通过 `bindings` 在调用时读取）。

目标：

- 模型能通过一个工具（question）让用户从几个选项里选一个；
- extension 能新增需要 UI 的工具。

## 方案

### extension 工具怎么传入 coding-agent

**方案 A：给 agent 层的 `ToolContext` 加 `ui`。** agent 层不能 import coding-agent 的 `ExtensionUI`。硬加的话，要么类型写成 `unknown`，要么把 UI 的概念搬进 agent 层，都违反分层。不采用。

**方案 B：工厂函数，用闭包传 `getUI`。** 在 coding-agent 里写 `createQuestionTool(getUI: () => ExtensionUI | undefined): AgentTool`，agent 层不用改。问题是宿主（bootstrap）创建工具时还没有 session，拿不到 `bindings`，还得让 session 把 `getUI` 交出来；每个需要 UI 的工具都要自己处理闭包。不采用。

**方案 C（采用）：coding-agent 定义自己的"extension 工具"，由 session 转换成 agent 工具（参考 pi 的 `registerTool`）。** 做法和 `composeToolHooks` 对称：extension 工具的 `ctx` 比 agent 层多一个 `ui?`；宿主通过 `createSession` 的新选项传进去；session 在内部把它包装成普通的 `AgentTool`，包装后的 `execute` 在调用时读 `bindings.ui`。

选 C 的原因：不改 agent 层，不会破坏依赖方向；以后给工具加能力（`cwd`、`mode` 等）只改 coding-agent 的 ctx，扩展性好。

"以后第三方插件很多"包含三件事，这次只做第一件：

| 内容 | 这次 |
|---|---|
| 插件能新增需要 UI 的工具（方案 C） | 做 |
| 统一的插件入口：一个插件同时提供工具和 hook（参考 pi 的 `(pi: ExtensionAPI) => { pi.registerTool(...); pi.on(...) }`） | 不做 |
| 从文件或目录加载第三方插件 | 不做 |

方案 C 的类型不会挡住以后的统一入口：到时插件对象上多一个 `tools` 字段，装的就是这次的 `ExtensionTool`。

### 方案 C 的具体形状

**1. 类型**（`src/extensions/types.ts`，和 `ExtensionUI` 放在一起）

```ts
/** extension 工具拿到的 ctx：agent 层的 ToolContext 加上宿主绑定的 UI。 */
export interface ExtensionToolContext extends ToolContext {
    /** 没有界面（print 模式）时没有这个键，和 ToolHookContext 一致。 */
    ui?: ExtensionUI;
}

/** extension 提供的工具：和 AgentTool 只差 execute 的 ctx。 */
export interface ExtensionTool<S extends TSchema = TSchema> extends ToolSpec {
    parameters: S;
    execute(args: Static<S>, ctx: ExtensionToolContext): Promise<string>;
}
```

`ToolContext`、`ToolSpec` 从 `@mini-pi/agent`、`@mini-pi/ai` 用包名导入，依赖方向不变。`extensions/types.ts` 原来"不依赖项目里的其他文件"的说明要改成"只依赖下层包"。

**2. 转换**（`src/extensions/extension-tools.ts`）

```ts
/** 把 extension 工具包装成 agent 工具：每次调用时读当前绑定的 UI（UI 在 session 创建之后才绑定）。 */
export function toAgentTools(tools: readonly ExtensionTool[], getUI: () => ExtensionUI | undefined): AgentTool[]
```

包装后的 `execute(args, ctx)`：`ui = getUI()`，有就传 `{ ...ctx, ui }`，没有就原样传 `ctx`。

**3. 传入 session**

- `CreateSessionOptions`（SDK）和 `CodingAgentSessionOptions` 各加一个 `extensionTools?: ExtensionTool[]`，和 `toolHooks` 并列。
- `createCodingAgentSession` 里，在已有的 `bindings` 建好之后，用 `toAgentTools(extensionTools, () => bindings.ui)` 转换，接在 `agentOptions.tools` 后面一起交给 `Agent`。
- 重名：交给 `ToolRegistry`，它遇到重名会抛 `Tool already registered`，`createSession` reject。
- `createCodingAgentSession` 的参数不再接受 `toolRegistry`（`Omit` 里去掉）：注册表由 session 用 `tools` 和 `extensionTools` 自己建，参考 pi。外部传入的注册表会让 Agent 不读 `tools`，extension 工具会悄悄丢失。agent 层的 `toolRegistry` 选项保留，直接使用 `@mini-pi/agent` 时仍可传。

`src/extensions/extension-tools.ts` 里还有 `defineExtensionTool(tool)`：原样返回，只用来让 TypeScript 从 `parameters` 推断 `execute` 的 `args` 类型（对应 agent 层的 `defineTool`）。

**4. question 工具**（`src/extensions/question.ts`）

- 工厂函数 `createQuestionTool(): ExtensionTool`。
- 参数：`question: string`，`options: string[]`（`minItems: 1`）。
- 调用 `ctx.ui.select(question, options, { signal: ctx.signal })`，不传 `timeout`。
- 结果文本见下面的失败表。

**5. 宿主接入**

- 宿主按运行模式决定：interactive、rpc 装上 question；print 不装（没有 UI，装了模型也只会拿到错误）。实现：`resolveHostOptions` 按 `--mode` 设 `HostOptions.questionTool`，`hostExtensionTools(options)` 返回要装的工具，`createHostSession` 经 `extensionTools` 交给 SDK。
- 万一 print 模式下 SDK 调用方自己装了，按失败表"没有 UI"处理。

### 失败表

| 情况 | 怎么判断 | 返回还是抛出 | 给模型的文本 |
|---|---|---|---|
| 用户选中一项 | `select` 返回选项 | 返回 | `User selected: <选项>` |
| 用户取消 | `select` 返回 `undefined`，且 `ctx.signal` 没有 abort | 返回（不算错误，参考 pi） | `User cancelled the selection` |
| 输入已关闭（管道读完、rpc 调用方关掉 stdin） | interactive / rpc 检测到输入关闭时 `bindExtensions({ ui: undefined })` 解绑，之后 `ctx.ui` 不存在 | 同"没有 UI" | 同"没有 UI"。关闭那一刻正在等的对话框仍按取消返回（工具已经拿到 UI，分不出来） |
| 没有 UI（print 模式） | `ctx.ui` 不存在 | 抛出（工具失败） | `No UI available (non-interactive mode); ask the user in your reply instead` |
| 选项是空数组 | 参数 schema 的 `minItems: 1`，executor 校验参数时拒绝，`execute` 不运行 | 工具失败 | 参数校验错误（由 executor 生成） |
| abort（Ctrl+C） | `select` 返回 `undefined`，且 `ctx.signal.aborted` | 抛出（工具失败） | `Operation aborted`（executor 加前缀后是 `ERROR: Operation aborted`，和其他被中止的工具一致）。这一轮不会再调用模型，下一轮模型会在历史里看到 |

## 不做什么

- Other 自由输入，以及它需要的 `ExtensionUI.input`（interactive 实现、rpc 协议扩展）：下一步再做。
- 超时：question 是在等人思考，不设超时；abort 照样能中断。
- 选项描述、一次问多个问题（参考 pi 的 `questionnaire.ts`）。
- 统一的插件入口（参考 pi 的 `ExtensionAPI`）：下一步单独设计，按 pi 的写法让插件自己调用 `registerTool` / `on` 登记，权限确认插件一起迁过去；`registerTool` 收集到的工具仍交给这次的 `extensionTools` → `toAgentTools`。
- 从文件或目录加载第三方插件。

## 风险

- `extensions/types.ts` 开始依赖 `@mini-pi/agent` 的类型：仍是 coding-agent → agent，方向正确。
- 回滚：新增的文件和 `createSession` 的新选项都是可选的，revert 即可，不影响已有的 hook 和工具。

## 实现顺序

1. `ExtensionToolContext`、`ExtensionTool`、`toAgentTools`；`createSession` / `createCodingAgentSession` 的 `extensionTools`。
2. `createQuestionTool`。
3. 宿主接入：interactive、rpc 装上，print 不装。
4. `index.ts` 导出新类型和函数。

每一步跑 `npm run typecheck` 和 `npm run smoke`。

## 测试

- 不需要真人：给 session 绑定一个假的 `ExtensionUI`，`select` 直接返回固定值（参考 permission gate smoke 的假 ui）。
- 转换：extension 工具的 `execute` 拿到的 `ctx.ui` 是调用时绑定的那个；没绑定时 `ctx` 里没有 `ui` 键；`signal` 原样传过去。
- question：选中、取消、没有 UI、abort 四种情况各一个用例，断言结果文本和是否为错误；空选项由参数校验拒绝。
- 重名时 `createSession` reject。
- 宿主：interactive 和 rpc 的工具列表里有 question，print 没有；rpc 下模型调用 question 时输出 `extension_ui_request`（复用 rpc dialog smoke 的做法）。

## 用户的决定（2026-12-20）

- 采用方案 C。
- 这次只做"插件能新增需要 UI 的工具"；统一入口、加载第三方插件不做。
- 文件放在 `src/extensions/`。
- 用户取消时返回 `User cancelled the selection`，不算错误。
- print 模式（没有 UI）抛出，算工具失败。
- 不设超时。
- Other 自由输入放到下一步。
- 登记方式（2026-12-26）：这一步由宿主把 `extensionTools` 数组交给 session；最终做成 pi 的写法（插件自己调用 `registerTool`），放在下一步的"统一插件入口"设计里。

AI 提议，用户已确认（2026-12-26）：

- 类型和选项的名字：`ExtensionTool`、`ExtensionToolContext`、`extensionTools`、`toAgentTools`、`createQuestionTool`。
- 宿主默认在 interactive、rpc 装上 question，print 不装。
- 选中时的文本格式 `User selected: <选项>`。

[2026-12-14 的决定](../decisions/2026-12-14-roadmap-question-tool-and-tui.md)里"会改 agent 层 `Tool` 接口"不再成立，已由 [2026-12-26 的决定](../decisions/2026-12-26-extension-tools-in-coding-agent.md)替代。
- coding-agent 不再接受 `toolRegistry`（2026-12-27，用户拍板）：替代原来"同时传 `toolRegistry` 和 `extensionTools` 时报错"；agent 层的 `toolRegistry` 保留。见[决定](../decisions/2026-12-27-coding-agent-no-tool-registry.md)。
- `defineExtensionTool`（2026-12-27，用户实现时加入）：和 agent 层的 `defineTool` 一样，从 `parameters` 推断 `execute` 的 `args` 类型；从包里导出。
- 审查第 1 轮（2026-12-27）：rpc 仍默认装 question、不设超时，在 README 和 rpc 协议说明里写明调用方必须处理 `extension_ui_request`；输入关闭时解绑 UI，按"没有 UI"处理（权限确认插件也随之直接拦截危险命令）。见[审查记录](../reviews/2026-12-27-question-tool.md)。
