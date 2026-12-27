# 权限确认插件（permission gate）

2026-12-12 · AI 起草，用户拍板 · 已确认，已完成，两轮审查结束

## 要解决什么

模型执行危险的 bash 命令（`rm -rf`、`sudo` 等）之前，先问用户“允许吗？”，防止误操作。

定位（见[决定](../decisions/2026-12-12-core-scope-like-pi.md)）：

- **是 extension（插件），不是核心**：只用公开接口（`ToolHooks` + `ctx.ui`）实现，默认不装，用命令行参数开启。
- **是安全网，不是安全边界**：规则匹配做不全，需要隔离时在容器或沙箱里运行。

参考 pi 的 permission-gate 示例插件，以及 pi 在各运行模式下给插件提供 UI 的方式。

术语：**extension = 通过公开接口（`ToolHooks`、`ctx`）挂到 session 上的插件**（见[决定](../decisions/2026-12-13-extension-terminology.md)）。权限确认是第一个 extension。

## 已有的基础

- 工具调用 hook：`ToolHooks.beforeToolCall(call, ctx)`，返回 `{ block: true, reason }` 拦截（[设计](2026-12-08-tool-call-hooks.md)）。
- 约定：hook 必须响应 `ctx.signal`，abort 时尽快结束。
- `ToolHookContext` 现在只有 `signal`，设计时预留了 UI。
- 三种运行模式：interactive（readline）、print（无交互）、rpc（stdin / stdout JSONL）。session 在 bootstrap 里创建，**之后**才进入具体模式。

## 方案

### 1. 给 extension 用的 UI：`ExtensionUI`（`extensions/types.ts`）

```ts
export interface DialogOptions {
    signal: AbortSignal;
    /** 毫秒；到时按拒绝处理。不传就一直等。 */
    timeout?: number;
}
/** extension 能用的 UI。confirm 和 select，用到别的再加。 */
export interface ExtensionUI {
    /** 用户同意返回 true；拒绝、abort、超时都返回 false（不 reject）。 */
    confirm(title: string, message: string, options: DialogOptions): Promise<boolean>;
    /** 返回 choices 中选中的那一项；abort、超时、取消时返回 undefined（不 reject）。 */
    select(title: string, choices: readonly string[], options: DialogOptions): Promise<string | undefined>;
}
export interface ToolHookContext {
    signal: AbortSignal;
    /** 当前模式提供的 UI；没有 UI（print 模式）时为 undefined。 */
    ui?: ExtensionUI;
}
```

- `ui` 是可选的：TypeScript 强制插件先判断再用。pi 用的是“空对象 + `hasUI`”，我们用可选字段，漏判时编译就报错。
- abort / 超时返回 `false` / `undefined` 而不是 reject：对话框被取消就是“没同意 / 没选”，插件不用写 try/catch（和 pi 一致）。
- `select` 参考 pi 的 `ctx.ui.select`；`confirm` 和 `select` 共用 `DialogOptions`（原名 `ConfirmOptions`，被两个方法共用后改名）。

### 2. UI 怎么到 extension 手里：session 绑定，调用时现场读取

session 先创建、模式后启动，所以 UI 不能在创建时传入：

```ts
/** 宿主交给 extension 的能力。参数是对象：以后加 mode 等字段不用改方法签名。 */
export interface ExtensionBindings {
    ui?: ExtensionUI;
}
```

- `CodingAgentSession.bindExtensions(bindings: ExtensionBindings)`：各模式启动后调用（参考 pi 的 `bindExtensions`）。只覆盖传了的字段。
- `composeToolHooks(hooks, getUI?)`：多一个可选参数 `getUI: () => ExtensionUI | undefined`；每次调用 hook 前组装 `ctx = { signal, ui: getUI?.() }`。session 传一个读取当前绑定的函数。
- `ctx.ui` 放在 ctx 里、保持可选：它是“运行环境”的事实（有没有界面），不是某一次调用的数据；可选字段让 extension 必须处理“没有界面”的情况。

不传 `getUI` 时行为和现在一样，已有测试不用改。

### 3. extension 本身：`permissions/permission-gate.ts`（新目录）

```ts
export const DEFAULT_DANGEROUS_PATTERNS: readonly RegExp[] = [
    /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)/i,   // rm -rf / -fr / --recursive
    /\bsudo\b/i,
    /\b(chmod|chown)\b.*\b777\b/i,
];

/** 纯函数：命令是否匹配任一危险模式。 */
export function isDangerousCommand(command: string, patterns: readonly RegExp[] = DEFAULT_DANGEROUS_PATTERNS): boolean;

export interface PermissionGateOptions {
    patterns?: readonly RegExp[];
    /** 交给 ui.select 的超时（毫秒），不传就一直等。 */
    timeout?: number;
}
export function createPermissionGate(options?: PermissionGateOptions): ToolHooks;
```

`beforeToolCall` 的流程：

```
toolName 不是 bash，或 command 不危险 → 放行（undefined）
command 在 alwaysAllowed 里           → 放行，不再问
没有 ctx.ui                           → 拦截 "dangerous command blocked (no UI to confirm)"
await ctx.ui.select(`Dangerous command: ${command}`, ["Allow once", "Always allow (this session)", "Deny"], { signal: ctx.signal, timeout })
  ├─ 等待期间被中止（signal.aborted）→ 拦截 "aborted while waiting for confirmation"（说明是中止，不是用户拒绝）
  ├─ "Allow once"                  → 放行
  ├─ "Always allow (this session)" → 加入 alwaysAllowed，放行
  └─ 其他（"Deny"、undefined）     → 拦截 "blocked by user"
```

**“始终允许”**：`alwaysAllowed` 是 `createPermissionGate` 闭包里的 `Set<string>`，每个 gate 实例一份，只在内存里、跟着 session 走，进程退出即失效。

- 按**完全相同的命令字符串**记：只有一字不差的命令免问，不按规则放行（“以后 sudo 都允许”会让 `sudo rm -rf /` 也直接通过）。
- 不写配置文件，不做“始终拒绝”：拒绝后模型通常会换做法，价值不大。
- 记忆放在 gate 里而不是 UI 或 session：这是权限策略的状态，UI 只负责问，不知道选项的含义。

只管 bash：文件工具已经有路径检查；`write_file` / `edit_file` 要不要确认，等有需要再加规则。

### 4. Host：开关和三种模式

**开关**：`--confirm-dangerous` 参数 → `HostArgs.confirmDangerous` → `HostOptions` → bootstrap 在 `createSession({ toolHooks: [createPermissionGate()] })` 里装上。不加参数就不装（默认不装）。

**print**：不调 `bindExtensions`，`ctx.ui` 为 undefined，危险命令一律拦截。

**interactive**：实现 `ExtensionUI`，启动时 `session.bindExtensions({ ui })`：

- `confirm`：打印 `<title>: <message>  [y/N]`，等下一行输入：`y` / `yes` 为同意，其他都是拒绝。
- `select`：打印标题和带编号的选项（`1) Allow once` …），输入编号选中；直接回车或输入无效编号为取消（返回 undefined）。UI 是通用的，不认识权限的选项。
- 输入处理加一个状态 `pendingDialog`：有待回答的对话框时，下一行**优先作为回答**，不当成 steer，也不进压缩中的保留输入。
- `signal` abort（用户按 Ctrl+C → `session.abort()`）或超时：清掉 `pendingDialog`，打印“(已取消)”，按取消返回。

**rpc**：实现 `ExtensionUI`（参考 pi 的 rpc 对话框，和 pi 的差别见用户决定第 8 条）：

- 输出 `{ type: "extension_ui_request", id, method: "confirm", title, message, timeout? }` 或 `{ type: "extension_ui_request", id, method: "select", title, choices, timeout? }`（`id` 用 `randomUUID()`；`timeout` 让调用方显示倒计时）。
- 调用方回 `{ type: "extension_ui_response", id, confirmed }`、`{ ..., value }` 或 `{ ..., cancelled: true }`。回答**不是命令**：在分派命令前单独处理，不回响应；id 找不到（已超时 / 已取消 / 已回答过）时忽略。
- confirm 只认 `confirmed`；select 只认在 choices 里的 `value`；其余都按取消。
- 用 `Map<id, 收尾函数>` 存等待中的请求；abort、超时、stdin 关闭时都按取消返回并从 Map 删除，不留悬空请求。取消不另发通知（和 pi 一致）。
- stdin 关闭后，同一轮里再弹的对话框直接按取消、不发请求（模型被拦后常会换个写法再试，没人回答就会一直等）。interactive 同理。2026-12-27 起，输入关闭时还会解绑 UI（`bindExtensions({ ui: undefined })`），之后的危险命令走"没有 UI"分支，拦截原因是 `dangerous command blocked (no UI to confirm)`；这里的"直接按取消"只剩关闭前已拿到 UI 的调用会遇到。见 [question 工具审查记录](../reviews/2026-12-27-question-tool.md)。
- 回答里带了 `cancelled` 就按取消，即使同时带了合法的 `confirmed` / `value`。
- 新类型 `RpcExtensionUIRequest`（加进 `RpcOutput`）、`RpcExtensionUIResponse`（不进 `RpcCommand`）。

## 实现顺序

1. `isDangerousCommand` 和 `createPermissionGate`：用假的 ctx / ui 测试（放行、拦截、无 UI、用户拒绝、abort）。**纯函数为主，适合用户先写。**
2. `ExtensionUI`、`ToolHookContext.ui`、`composeToolHooks(hooks, getUI)`、`session.bindExtensions`；tool-hooks-smoke 补“ctx.ui 是调用时的当前值”。
3. 开关：`--confirm-dangerous`、bootstrap；print 模式拦截（host smoke）。
3.5. `ExtensionUI.select`；gate 改用 select，加“始终允许”（permission-gate-smoke：once 下次还问、always 下次不问、Deny / undefined 拦截、两个 gate 互不影响）。
4. interactive：confirm / select 和 `pendingDialog`（interactive smoke，内存流模拟输入 y / n / 编号 / 回车 / Ctrl+C）。
5. rpc：`extension_ui_request` / `extension_ui_response`（rpc smoke：confirm 和 select 的同意、拒绝、取消、value 不在 choices 里、未知 id、超时、abort、stdin 关闭）。

每一步做反向验证；第 5 步后统一审查（改了 rpc 协议和 Host 交互）。

## 不做

- “始终允许”写入配置文件、“始终拒绝”：只做会话内的始终允许（见第 3 节）。
- 规则配置文件：规则写死在插件里，可通过 `createPermissionGate({ patterns })` 替换。
- 文件工具的确认、TUI 的弹窗。
- 在 loop 或组合层用 `Promise.race` 兜底 abort：按约定由 `confirm` 自己响应 signal。

## 风险与回滚

- 默认不装：不加参数时行为完全不变，回滚只需去掉参数解析和插件文件。
- interactive 的输入冲突：确认期间用户输入的行要当回答，不能被当成 steer；由 `pendingDialog` 状态和测试保证。
- rpc 的 stdout 只能写协议数据：确认请求走 `ui_request` 事件，不能直接打印提示。
- 规则匹配做不全（`r''m -rf`、`$(echo rm) -rf` 等能绕过）：文档写明不是安全边界。

## 需要用户决定

1. **参数名**：`--confirm-dangerous`？
2. **危险模式**：上面三条够不够？要不要加 `git push --force`、`mkfs`、`dd if=`、重定向覆盖系统文件（`> /etc/...`）？
3. **rpc 的消息名**：`ui_request` / `ui_response`（通用，以后别的 UI 方法也能用），还是 `permission_request` / `permission_response`（专用）？
4. **interactive 默认答案**：直接回车算拒绝（`[y/N]`）？
5. **谁来写**：建议第 1 步由你先写，第 2–5 步视情况。

## 自审

- 依赖方向：`ExtensionUI` 在 coding-agent 的 extensions，`bindExtensions` 在 coding-agent 的 runtime，插件在 coding-agent 的 permissions，三种 UI 实现在 host；agent 层不变。
- 和已有决定：插件只用公开接口，核心不为它写特殊代码（session 的 `bindExtensions` 是通用的插件 UI 绑定，不是权限专用）；hook 响应 signal 的约定由 `confirm` 的 abort 行为落实。
- 改了 `@mini-pi/coding-agent` 的导出（`ExtensionUI`、`createPermissionGate` 等）和 rpc 协议，实现后需要审查。

## 用户的决定

2026-12-12：

1. 参数名 `--confirm-dangerous`。
2. 危险模式先用 pi 示例的三条（`rm -rf`、`sudo`、`chmod/chown 777`），和 pi 一致；需要时通过 `patterns` 替换。
3. rpc 用通用的 `ui_request` / `ui_response`。（已被第 8 条替代：改名 `extension_ui_request` / `extension_ui_response`。）
4. interactive 直接回车算拒绝（`[y/N]`）。
5. 第 1 步由用户先写，AI 检查。
6. （2026-12-13）术语统一为 extension；`setHookUI(ui)` 改为 `bindExtensions({ ui })`（对象参数，便于扩展）；`HookUI` 改名 `ExtensionUI`；`ctx.ui` 保持可选。
7. （2026-12-13）加“始终允许”：`ExtensionUI` 增加 `select(title, choices, options)`；`ConfirmOptions` 改名 `DialogOptions`；按完全相同的命令字符串记，只在当前 session 内有效；不做“始终拒绝”。gate 的 select 分支由用户写。
8. （2026-12-13）rpc 对话框按 AI 的建议和 pi 对齐：消息名 `extension_ui_request` / `extension_ui_response`；回答不是命令、不回响应、未知 id 忽略；回答用三种之一（`confirmed` / `value` / `cancelled`）；请求带 `timeout`。和 pi 不同的地方：select 的选项字段叫 `choices`（和 `ExtensionUI.select` 一致）；stdin 关闭时等待中的对话框按取消返回；select 的 value 不在 choices 里按取消。第 5 步由 AI 实现（用户要求）。

## 实现记录

- 第 1 步：用户实现 `isDangerousCommand`、`createPermissionGate`；AI 补 `packages/coding-agent/test/permission-gate-smoke.ts`（匹配 / 不匹配、非 bash、无 UI、同意、拒绝、timeout、自定义 patterns），反向验证 6 处，补了“别的工具参数也叫 command”的用例后全部能发现。
- 类型位置：`ExtensionUI` / `DialogOptions`（原 `ConfirmOptions`） / `ExtensionBindings` 放在新的 `extensions/types.ts`，不放 `tool-hooks.ts`——它们属于所有 extension，以后别的插手点也会用到。
- 第 2 步（AI 实现，用户要求）：`composeToolHooks(hooks, getUI)` 每次调用时读当前 UI，没有 UI 时 ctx 不带 `ui` 键；`createCodingAgentSession` 先建一个空的绑定对象，组合后的 hook 和 session 共用它；`session.bindExtensions(bindings)` 只覆盖传了的字段，`{ ui: undefined }` 解绑。tool-hooks-smoke 补 getUI 和经过 session 的绑定 / 解绑 / 空对象，反向验证 6 处均能发现。
- 第 3 步：用户实现 `--confirm-dangerous` 解析、`HostOptions.confirmDangerous` 和 bootstrap 装配；AI 补注释和 host smoke（开关解析、开关不吞后面的消息、`resolveHostOptions` 有无这个键）。print 模式拦截的端到端测试并入第 4 步。
- 第 3.5 步：AI 加 `ExtensionUI.select`、`ConfirmOptions` 改名 `DialogOptions`；用户实现 gate 的 select 分支和 `alwaysAllowed`；AI 重写 permission-gate-smoke（once 下次还问、always 下次不问且只认完全相同的命令、记住后无 UI 也放行、两个 gate 互不影响、Deny / 取消 / 意外值拦截且不记住）。测试抓到过一次“把选项而不是命令存进集合”；反向验证 4 处（集合放到模块顶层、先查 UI 再查集合、once 也记住、兜底改成放行）均能发现。
- 第 4 步：用户实现 interactive 的 `ExtensionUI`（`ask` + `pendingDialog`、confirm、按编号的 select、输入优先交给对话框、输入关闭时取消）；AI 整理注释并补 `packages/coding-agent/test/interactive-dialog-smoke.ts`（启动即绑定 UI、select 编号与各种无效输入、confirm、回答不进 steer 队列、超时、及时回答后计时器被清掉、abort、abort 后下一行正常处理、输入关闭时不卡住；print 模式装了 gate 时真实的 `rm -rf` 被拦截、目录仍在）。反向验证 9 处，8 处能发现；“去掉 `Number.isInteger`”发现不了，因为 `choices[0.5]` 本身就是 undefined，行为不变。
- 第 5 步（AI 实现，用户要求）：`types.ts` 加 `RpcExtensionUIRequest` / `RpcExtensionUIResponse`；`rpc-mode.ts` 加 `requestDialog`（结构和 interactive 的 `ask` 相同，等待中的请求放在 Map 里）、`extensionUI` 并在启动时绑定、输入行先分流对话框回答、stdin 关闭时取消等待中的对话框。补 `packages/coding-agent/test/rpc-dialog-smoke.ts`（请求格式、select / confirm 的各种回答、未知 id 和重复回答、超时与晚到的回答、abort、stdin 关闭、stdout 全是协议数据）。反向验证 9 处，8 处能发现；“finish 不防重复”发现不了：回答后 id 已从 Map 删除，重复回答根本到不了 finish，到点的计时器再调 resolve 也会被 Promise 忽略，行为不变。
- 审查第 1 轮（[记录](../reviews/2026-12-13-permission-gate.md)）：输入关闭后再弹对话框（rpc 卡死、interactive reject）、abort 被记成“用户拒绝”、cancelled 有歧义时按允许，均已修并补测试；正则 g / y 标志写进文档。
