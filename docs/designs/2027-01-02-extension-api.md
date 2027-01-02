# 统一插件入口（ExtensionAPI）

2027-01-02 · AI 起草 · 用户已确认，实现中

## 要解决什么

现在一个插件要提供什么，就得用对应的入口分开交给 session：

- 工具调用前后插手（权限确认）：`createSession({ toolHooks: [createPermissionGate()] })`，类型是 `ToolHooks`；
- 新增需要 UI 的工具（question）：`createSession({ extensionTools: [createQuestionTool()] })`，类型是 `ExtensionTool`。

问题：

- 一个插件如果既要提供工具又要拦截调用，调用方得知道它内部有什么，分两处传；
- 插件的形状由宿主决定（宿主调用 `createPermissionGate()`、`createQuestionTool()` 再分别塞进两个选项），以后接第三方插件时，宿主不可能事先知道每个插件里有什么；
- 和参考的 pi 对不上：pi 的插件是一个函数 `(pi) => { pi.registerTool(...); pi.on("tool_call", ...) }`，插件自己登记。

目标：插件统一写成一个函数，拿到 `api` 后自己登记工具和事件处理；`createSession` 只有一个 `extensions` 选项。已有的权限确认和 question 迁过去。

依据：PROGRESS 第 12 项、[question 工具设计](2026-12-20-question-tool.md)里"下一步单独设计统一入口"的决定、参考 pi 的 `ExtensionAPI` / `ExtensionFactory`（`core/extensions/types.ts`）和 `examples/extensions/permission-gate.ts`。

## 方案

### 插件的形状（参考 pi）

```ts
/** 插件：一个函数，创建 session 时调用一次，在里面登记工具和事件处理。可以是 async（比如要先读配置）。 */
export type Extension = (api: ExtensionAPI) => void | Promise<void>;

export interface ExtensionAPI {
    /** 登记一个工具（ExtensionTool：ctx 里有 ui?）。 */
    registerTool(tool: ExtensionTool): void;
    /** 工具调用前：可以拦截（返回 { block: true, reason }）。对应现在的 ToolHooks.beforeToolCall。 */
    on(event: "tool_call", handler: (event: ToolCallEvent, ctx: ExtensionContext) => Promise<ToolCallResult | undefined>): void;
    /** 工具调用后：可以改写结果。对应现在的 ToolHooks.afterToolCall。 */
    on(event: "tool_result", handler: (event: ToolResultEvent, ctx: ExtensionContext) => Promise<ToolResultResult | undefined>): void;
}

/** 事件处理拿到的 ctx：signal 和宿主绑定的 ui（没有界面时没有这个键）。和现在的 ToolHookContext 一样。 */
export interface ExtensionContext { signal: AbortSignal; ui?: ExtensionUI }
```

事件的内容沿用现在的类型：`tool_call` 的 event 就是现在的 `ToolCallInfo`（toolCallId、toolName、args），`tool_result` 多了 result、isError；返回值沿用 `BeforeToolCallResult` / `AfterToolCallResult`。只是换了登记方式，语义不变（多个插件的 tool_call 按登记顺序调用、第一个拦截的生效；tool_result 链式改写）。

### 谁调用插件函数：`createSession`

```ts
createSession({ ..., extensions: [permissionGate(), questionTool()] })
```

`createCodingAgentSession` 在创建 Agent 之前依次调用每个插件函数（`await`），把登记的工具收集成 `ExtensionTool[]`、把事件处理收集成 `ToolHooks[]`，再走现在已有的路：`toAgentTools`（调用时读 UI）和 `composeToolHooks`。所以 agent 层不变，`toAgentTools` / `composeToolHooks` 保留为内部实现。

- 登记只在插件函数执行期间有效：函数返回之后再调用 `api.registerTool` / `api.on` 抛错（运行中注册工具要重建注册表，这一版不做）。
- 插件函数抛错：`createSession` reject，错误信息带上是第几个插件（和工具重名时 reject 一样）。

### 旧的两个选项：去掉

`CreateSessionOptions.toolHooks`、`extensionTools` 和 `CodingAgentSessionOptions` 里对应的两个选项去掉，只留 `extensions`。

- 目前只有宿主（bootstrap）和测试在用，没有外部调用方；
- 留着就是两套入口，正是要解决的问题；
- `ToolHooks`、`ExtensionTool` 类型保留（插件内部还在用：`registerTool` 收的就是 `ExtensionTool`）。

这属于删除已有接口，需要用户确认（见下面）。

### 迁移已有插件

| 现在 | 改成 |
|---|---|
| `createPermissionGate(options): ToolHooks` | `permissionGate(options): Extension`，里面 `api.on("tool_call", ...)`；`isDangerousCommand`、选项不变 |
| `createQuestionTool(): ExtensionTool` | `questionTool(): Extension`，里面 `api.registerTool(...)`；工具本身不变 |
| bootstrap：`toolHooks: [...]`、`extensionTools: hostExtensionTools(options)` | `extensions: hostExtensions(options)`（按 `confirmDangerous`、`questionTool` 决定装哪些） |

`createQuestionTool` 可以保留为内部函数（question 的测试直接测工具本身）。

## 失败表

| 情况 | 处理 |
|---|---|
| 插件函数抛错（同步或 async） | `createSession` reject，信息写明是第几个插件；已经启动的 MCP 由宿主照旧关掉 |
| 插件函数返回后再登记 | 抛错：`registerTool / on 只能在插件函数执行期间调用` |
| 插件登记的工具和内置工具、其他插件的工具重名 | 交给 ToolRegistry，`createSession` reject（和现在一样） |
| `on` 传了不认识的事件名 | 抛错（TypeScript 编译期就会报错，运行时再兜底） |
| 事件处理抛错 | 和现在的 hook 一样：tool_call 抛错按拦截处理，tool_result 抛错按工具失败处理（agent 层已有的规则） |

## 不做什么

- 从文件或目录加载第三方插件（宿主仍然自己决定装哪些插件）。
- 运行中注册工具、重新加载插件（pi 会重建注册表）。
- 工具调用以外的事件（`session_start`、`message_end`、`agent_end` 等）、命令、快捷键、自定义渲染（pi 的 `registerCommand` 等）。
- 插件之间的依赖和顺序声明（按传入数组的顺序）。

以后要加事件时，在 `ExtensionAPI.on` 上加重载即可，不影响已有插件。

## 风险

- 接口变化：`createSession` 去掉两个选项，只影响仓库内的宿主和测试，一次改完。
- 回滚：revert 即可（旧选项和插件写法一起回来）。

## 实现顺序

1. `Extension` / `ExtensionAPI` / `ExtensionContext` 类型和收集逻辑（`loadExtensions(extensions) → { tools, hooks }`），单元测试。
2. `createSession` / `createCodingAgentSession` 改成 `extensions`，去掉 `toolHooks`、`extensionTools`。
3. 迁移权限确认、question、bootstrap。
4. 改测试（tool hooks、extension tools、permission gate、question、host、tui / rpc / interactive 对话框），README、DESIGN、PROGRESS。

预计改动约 300–400 行（含测试，大部分是测试改写）。

## 用户的决定（2027-01-02）

- 下面 1～6 条 AI 提议全部同意。
- 由用户写代码，AI 引导和检查（写作流程）。

AI 提议：

1. 插件形状照 pi：`(api) => void | Promise<void>`，`api.registerTool`、`api.on("tool_call" | "tool_result")`。
2. 事件名照 pi 用 `tool_call` / `tool_result`（代替现在的 beforeToolCall / afterToolCall）。
3. 去掉 `createSession` 的 `toolHooks`、`extensionTools` 两个选项，只留 `extensions`（删除已有接口）。
4. 这一版只有工具相关的两个事件；不做文件加载、运行中注册、其他事件和命令。
5. 插件函数返回后再登记就报错。
6. 规模约 300–400 行（含测试）。
7. 谁来写：你起草代码我来看（写作流程），还是我来写、写完讲解？
