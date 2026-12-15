# 接入 MCP 工具

2026-12-13 · AI 起草，用户拍板 · 已完成，三轮审查结束

## 要解决什么

`packages/coding-agent/src/mcp/` 已经有 stdio 客户端（`McpClient`）、配置加载（`loadMcpConfig`）和工具适配（`mcpTool`），也纳入了 typecheck，但没有接到 session 和 CLI 上：用户没法让 agent 用上 MCP server 的工具。

现有代码还有几个已知问题，接入时一起处理：

1. **命令不存在时进程崩溃**（工具边界审查第 5 条）：`spawn` 失败时子进程发出 `error` 事件，没有监听，Node 直接抛出未处理的错误。
2. **配置的 `env` 没有传给子进程，`callTool` 丢掉了 `isError`**（工具边界审查建议第 9 条）：server 报告的失败会被当成成功结果交给模型。
3. **往 stdout 打日志**：`loadMcpConfig` 用 `console.log` / `console.warn`。rpc 模式下 stdout 只能出现协议数据，这会破坏协议。
4. **请求没有超时**：server 不回应时，工具调用一直等，只能靠 abort。
5. **没有不依赖网络的测试**：`test/mcp-smoke.ts` 要用 `npx` 下载 server，没有放进 `npm run smoke`。

## 参考 pi

pi 的 MCP 支持很完整（stdio 和 HTTP、OAuth、用户级和项目级配置、项目信任、`direct` / `deferred` / `codemode` 三种暴露方式、resources、`pi mcp add/list`、`/mcp` 管理界面）。我们只取最小的一块，和 pi 保持一致的地方：

- 配置格式：`{ "mcpServers": { "<name>": { "command", "args", "env", "cwd" } } }`（也是其他客户端常用的格式）。
- 工具名：`mcp__<server>__<tool>`，名字里字母、数字、`_` 以外的字符换成 `_`。
- server 名只能包含字母、数字、`_`、`-`。
- MCP 不进 SDK 的默认组装：pi 的 SDK session 不加载内置 extension，要用 MCP 时自己加。我们的 `createSession` 也不变，Host 负责连接 server、把工具通过已有的 `tools` 参数传进去。
- 连接失败不影响启动：报告一次错误，其余照常。
- 请求有超时（pi 默认 60 秒）。
- 工具结果里的 `isError` 当作工具失败。

## 方案

### 1. 客户端修复（`mcp/client.ts`）

- 监听子进程的 `error` 事件：`start()` 期间出错时 reject（报出命令名和原因），之后出错时和 `exit` 一样 reject 所有等待中的请求。
- `spawn` 带上 `env: { ...process.env, ...config.env }` 和 `cwd`。
- `callTool`：结果带 `isError: true` 时抛错（错误信息是结果文本），executor 会把它变成 `isError` 的工具结果。
- 每个请求有超时（`McpServerConfig.timeout`，秒，默认 60），到时 reject 并删除等待项。
- 不直接打印：需要报告的情况交给构造时传入的 `onDiagnostic(message)` 回调（默认什么都不做），由 Host 决定写到 stderr。

### 2. 配置（`mcp/loader.ts`）

```ts
export interface McpServerConfig {
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;          // 相对路径按配置文件所在目录解析
    timeout?: number;      // 秒，默认 60
}
export interface McpConfig { mcpServers: Record<string, McpServerConfig> }

/** 不打印、不抛错：问题放进 diagnostics，由调用方决定怎么显示。 */
export async function loadMcpConfig(path: string): Promise<{ config: McpConfig; diagnostics: string[] }>;
```

- 文件不存在：由调用方决定是否算错误——`--mcp-config` 显式指定的文件不存在要报错（配置写错了）；默认位置 `~/.mini-pi/mcp.json` 不存在是正常情况，当作没有配置。`loadMcpConfig` 用返回值区分（如 `{ config: null }` 表示文件不存在）。
- 某个 server 配置不合法（缺 `command`、名字不合法等）：跳过它，记一条诊断。

### 3. 连接（新文件 `mcp/connect.ts`）

```ts
export interface McpConnection {
    tools: AgentTool[];         // 所有连上的 server 的工具
    diagnostics: string[];      // 连接失败、工具名冲突等
    close(): Promise<void>;     // 关闭所有 client
}
export async function connectMcpServers(config: McpConfig, options?: { onDiagnostic?: (message: string) => void }): Promise<McpConnection>;
```

- 所有 server 并行连接（`start` + `listTools`），每个都有超时；失败的跳过并记诊断，不影响其他 server。
- 工具名冲突（两个工具清理后名字相同）：后来的跳过并记诊断（pi 是加哈希后缀，我们先简单处理）。

### 4. Host 接入

- 配置位置：`--mcp-config <path>` 优先；不加参数时读用户级默认位置 `~/.mini-pi/mcp.json`，文件不存在就不连接任何 MCP server（没有配置的用户行为不变）。不读项目里的配置。
- 用户主目录由 `resolveHostOptions` 的参数传入（默认 `os.homedir()`），测试里可以换成临时目录。
- bootstrap：有配置时先 `connectMcpServers`，诊断写 stderr，再 `createSession({ tools: [...内置工具, ...connection.tools] })`。
- `cli.ts`：`session.dispose()` 之后调用 `connection.close()`，确保子进程被关掉。
- 三种模式都只往 stderr 写诊断，rpc 的 stdout 不受影响。

### 5. 测试

- `test/fixtures/fake-mcp-server.mjs`：用 Node 写一个最小的 stdio MCP server（initialize、tools/list、tools/call），可以按参数模拟正常结果、`isError`、不回应、启动即退出。不依赖网络。
- `test/mcp-smoke.ts` 改写并放进 `npm run smoke`：客户端（命令不存在、`env` 传递、`isError`、超时、abort、server 中途退出）、配置加载、`connectMcpServers`（部分失败、名字清理和冲突）、经过 session 调用一次 MCP 工具。
- 原来用 `npx` 连真实 server 的脚本保留为手动测试（`smoke:mcp`）。

## 实现顺序

1. 客户端修复 + fake server + 客户端测试。
2. 配置格式和 `loadMcpConfig` 的诊断。
3. `connectMcpServers`。
4. `--mcp-config`、bootstrap 和 `cli.ts` 接入；经过 session 的测试。
5. README、PROGRESS；改了公开导出和 Host 参数，第 4 步后统一审查。

## 不做

- HTTP 传输、OAuth。
- 项目级配置和项目信任（用户决定第 1 条）。
- `deferred` / `codemode` 暴露方式和 `tool_search`：所有工具都直接交给模型。
- resources、server 发来的通知（工具列表变化、日志）、图片结果（仍然写成 `[image]`）。
- `mini-pi mcp add/list` 命令和 `/mcp` 管理界面。
- 让 extension 注册 MCP server（等 PROGRESS 第 9 步的 extension 注册工具）。
- 已知限制（审查第 1 轮第 3–5 条，用户决定暂不处理）：超时或 abort 后不给 server 发 `notifications/cancelled`；子进程 stderr 直接继承，server 的日志会出现在终端里；启动连接 MCP 时没有进度提示，卡住的 server 最多让启动等 2 倍请求超时。

## 风险与回滚

- 没有配置时不连接：不加 `--mcp-config`、也没有 `~/.mini-pi/mcp.json` 时行为完全不变，回滚只需去掉参数和 bootstrap 里的接入。
- 用户级配置对所有项目生效：在任何目录启动都会连接里面的 server。只放自己信任的 server；临时不想用时加 `--mcp-config` 指向别的文件（以后可加 `--no-mcp`）。
- MCP 工具的 `inputSchema` 是普通 JSON Schema，直接当成 TypeBox schema 交给 executor 校验。TypeBox 1.x 能校验大部分 JSON Schema；遇到不支持的关键字时，校验失败会变成工具错误（`prepareToolCall` 已捕获校验时的异常），不会崩溃。测试里覆盖一个典型 schema。
- 子进程泄漏：异常退出时没调用 `close()` 会留下子进程。`cli.ts` 在 `finally` 里关闭；被强杀时由操作系统回收（stdin 关闭后大多数 server 会自己退出）。
- MCP server 和 bash 一样以当前用户权限运行，不受路径约束：只连接自己信任的 server，文档写明。

## 需要用户决定

1. **配置从哪里来？**
   - (a) 只用 `--mcp-config <path>` 显式指定（推荐）：不会因为打开了一个陌生仓库就启动它配置的命令，不需要“项目信任”。
   - (b) 再加一个用户级默认位置（如 `~/.mini-pi/mcp.json`），不加参数时也读取。
   - (c) 像 pi 一样也读项目里的配置，并先询问是否信任这个项目（工作量大，建议以后再做）。
2. **配置格式**：改成和 pi 一样的 `mcpServers`（推荐），还是保留现在的 `servers`？
3. **连接失败**：跳过并在 stderr 报告（推荐，和 pi 一致），还是直接退出？
4. **谁来写**：建议第 1 步的客户端修复（`error` 事件、`env`、`isError`、超时）和第 2 步由你先写；fake server 和测试由 AI 写。

## 自审

- 依赖方向：MCP 代码都在 coding-agent；用到 agent 层的 `defineTool` / `AgentTool`，不改 agent 层。
- 和已有决定：核心不内置的是权限、plan mode、subagent；MCP 也不进 SDK 的默认组装，由 Host 显式接入，和“核心保持小”一致。工具边界审查第 5 条和建议第 9 条在第 1 步解决。
- 改了 `@mini-pi/coding-agent` 的导出（`McpConfig` 格式、`loadMcpConfig` 返回值、新增 `connectMcpServers`）和 Host 参数，实现后需要审查。

## 用户的决定

2026-12-13：

1. 配置来源选 (b)：`--mcp-config <path>` 优先，否则读用户级 `~/.mini-pi/mcp.json`；不读项目配置。
2. 配置格式改成和 pi 一样的 `mcpServers`。
3. 连接失败时跳过并在 stderr 报告，不退出（和 pi 一致）。
4. 第 1 步客户端修复和第 2 步配置由用户先写，AI 检查；fake server 和测试由 AI 写。（2026-12-14 调整：第 1 步由用户写完；第 1 步的收尾改动和第 2–5 步由 AI 写，用户要求。）

## 实现记录

- 第 1 步（用户实现）：`error` 事件（命令不存在不再崩溃）、`env` 合并、`cwd`、`isError` 抛错、请求超时、关闭后请求直接失败、诊断交给 `onDiagnostic`。AI 写 fake server（`test/fixtures/fake-mcp-server.mjs`）和 `mcp-client-smoke`；测试发现过一次“请求结束后计时器没清，进程多挂 60 秒”。收尾由 AI 完成（用户要求）：`failAll`、统一的 `cleanup`、超时信息带方法名、主动 `close()` 后不报告退出，`close()` 等子进程真正退出（2 秒后强制结束）。
- 第 2 步（AI）：配置格式 `mcpServers`；`loadMcpConfig` 返回 `{ config, diagnostics }`，文件不存在时 `config: null`；逐项校验，server 名规则和“只差 - / _ 算同名”，`cwd` 按配置文件目录解析。工具名清理放进 `adapter.ts`（`mcpToolName`）。
- 第 3 步（AI）：`connectMcpServers` 并行连接，失败的跳过并关闭 client；清理后重名、超过 64 个字符的工具跳过。启动超时直接用请求超时（`initialize`、`tools/list` 都是请求），没有另设。
- 第 4 步（AI）：`--mcp-config <path>`；`HostOptions.mcpConfig`（`resolveHostOptions` 多一个 `home` 参数）；`createHostSession` 返回 `{ session, dispose }`，连接 MCP 后把内置工具和 MCP 工具一起经 `tools` 交给 SDK，session 创建失败时关闭 MCP；诊断默认写 stderr。`cli.ts` 退出时调用 `host.dispose()`。
- 测试：`mcp-client-smoke`、`mcp-connect-smoke`（配置的各种错误、部分失败、重名 / 超长、经过 session 和经过 Host 的端到端调用、不留计时器）、host smoke 补参数解析。反向验证 10 处均能发现（其中“连接失败不关 client”“close 后报告退出”起初发现不了，补了“启动卡住”的 fake server 场景，并让 `close()` 等子进程退出后才能发现）。
- 手动验证：高德地图 MCP（`npx -y @amap/amap-maps-mcp-server`）能连接、列出 12 个工具，schema 都能通过 executor 校验；用无效 key 调用时 `isError` 正确变成工具错误。
- 审查第 1 轮（[记录](../reviews/2026-12-14-mcp-integration.md)）：stdin 的 EPIPE 不再让宿主崩溃；server 发来的请求不再当成响应（回应 ping）；启动失败不再重复报告；显式指定的配置文件整个不能用时报错；补了 session 创建失败时关闭 MCP 的测试。
- 审查后补充：`listTools` 处理 `tools/list` 的分页（带上 `nextCursor` 取完所有页，重复的 cursor 报错防止死循环）；`as` 断言不校验 server 返回结构记入 PROGRESS 已知问题。
