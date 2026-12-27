// JSON-RPC 消息
// JSON-RPC 2.0 规范:一个 response 里 result 和 error 互斥——必须恰好有一个:
export interface JsonRpcRequest { jsonrpc: "2.0"; id: number; method: string; params?: unknown; }
export interface JsonRpcResponse { jsonrpc: "2.0"; id: number; result?: unknown; error?: { code: number; message: string; data?: unknown}; }
export interface JsonRpcNotification { jsonrpc: "2.0"; method: string; params?: unknown; }
/** server 发给我们的请求（如 ping）：有 method 也有 id，要回应；id 可以是数字或字符串。 */
export interface JsonRpcServerRequest { jsonrpc: "2.0"; id: number | string; method: string; params?: unknown; }
/** server 回给我们的响应（没有 method）。 */
export interface JsonRpcOutgoingResponse { jsonrpc: "2.0"; id: number | string; result?: unknown; error?: { code: number; message: string } }

export type JsonRpcIncomingMessage = JsonRpcResponse | JsonRpcNotification | JsonRpcServerRequest;

// MCP tool 描述(server 返回的)
export interface McpToolDef {
    name: string;
    description?: string;
    inputSchema: unknown;   // JSON Schema 对象
}

// tools/list 的 result 形状
export interface ToolsListResult {
    resultType?: string,
    tools: McpToolDef[];
    /** 分页：还有下一页时带上它再请求一次（params.cursor），没有就是最后一页。 */
    nextCursor?: string;
}
export interface ToolCallResult {
    resultType?: string,
    content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
    isError?: boolean;
}

// 配置文件类型（格式和 pi 一致：{ "mcpServers": { "<name>": { ... } } }）
export interface McpServerConfig {
    command: string;
    args?: string[];
    /** 合并到当前环境变量之上传给子进程。 */
    env?: Record<string, string>;
    /** 子进程的工作目录；配置文件里的相对路径按配置文件所在目录解析。 */
    cwd?: string;
    /** 每个请求的超时（秒），默认 60。 */
    timeout?: number;
}
export interface McpConfig {
    mcpServers: Record<string, McpServerConfig>;
}

export interface McpClientOptions {
    /** 需要报告的情况（server 退出、收到看不懂的消息）；不传就不报告。不能直接打印：rpc 模式下 stdout 只能有协议数据。 */
    onDiagnostic?: (message: string) => void;
    /**
     * server 进程的 stderr 去哪：默认 "inherit"（直接显示在终端里）；
     * tui 模式用 "ignore"：server 往终端写字会打乱差分渲染的画面。
     */
    stderr?: "inherit" | "ignore";
}

export interface DiscoverResult {
    supportedVersions: string[]
}

export interface InitializeResult {
    protocolVersion: string
}