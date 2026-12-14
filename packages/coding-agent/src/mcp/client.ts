// - spawn 子进程
// - 从 stdout 按 \n 读取,解析 JSON
// - 维护 pendingRequests: Map<number, { resolve, reject }>
// - send() 方法:构造 request,发到 stdin,把 promise 存进 pending,返回 promise
// - 收到 response 时,按 id 找 pending 并 resolve
import { spawn, type ChildProcess } from "child_process";
import type {
    JsonRpcIncomingMessage, 
    JsonRpcResponse, 
    JsonRpcNotification,
    JsonRpcRequest,
    McpToolDef,
    ToolsListResult,
    ToolCallResult,
    McpServerConfig,
    McpClientOptions
} from "./types.ts"

function parseIncoming(text: string): JsonRpcIncomingMessage | null {
    let obj: unknown;
    try { obj = JSON.parse(text); } catch { return null; }
    if (typeof obj !== "object" || obj === null) return null;
    if (!("jsonrpc" in obj) || (obj as any).jsonrpc !== "2.0") return null;
    // 是 response 还是 notification?
    if ("id" in obj) {
        // 简单校验:id 是数字
        if (typeof (obj as any).id !== "number") return null;
        return obj as JsonRpcResponse;
    }
    if ("method" in obj && typeof (obj as any).method === "string") {
        return obj as JsonRpcNotification;
    }
    return null;
}

export class McpClient {
    // 公开字段
    readonly name: string;
    private started = false;
    private child: ChildProcess | null = null;
    private buffer = "";
    private nextId = 1;
    private onDiagnostic?: (message: string) => void
    /** 正在主动关闭：之后子进程退出是预期内的，不报告。 */
    private closing = false;
    private pending = new Map<number, {
        resolve: (v: unknown) => void;
        reject: (e: Error) => void;
    }>();
    private config: McpServerConfig;

    constructor(name: string, config: McpServerConfig, options: McpClientOptions = {}) {
        this.name = name;
        this.config = config;
        this.onDiagnostic = options.onDiagnostic
    }
    // 生命周期
    async start(): Promise<void> {
        this.child = spawn(
            this.config.command, this.config.args ?? [], 
            { 
                stdio: ["pipe", "pipe", "inherit"], 
                env: { ...process.env, ...this.config.env }, // 两个合并，后面的覆盖前面的
                cwd: this.config.cwd //spawn 收到 undefined 时会用当前目录
            }
        )
        if (!this.child.stdin || !this.child.stdout) {
            throw new Error("stdio pipes not created");
        }
        // 2. 子进程退出：未完成的请求全部失败，避免调用方一直等。主动 close() 引起的退出不报告
        this.child.on("exit", (code, signal) => {
            if (this.closing) return;
            const message = `[mcp:${this.name}] server exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`;
            this.onDiagnostic?.(message);
            this.failAll(message);
        });
        // spawn 失败（命令不存在、没有执行权限）不会抛异常，而是发出 error 事件；没人监听时 Node 会直接退出进程
        this.child.on("error", (error) => {
            const message = `[mcp:${this.name}] failed to start "${this.config.command}": ${error.message}`;
            this.onDiagnostic?.(message);
            this.failAll(message);
        });
        // 3. 注册 stdout on("data") handler → 调 this.onData
        // 最常见的坑。规则:方法要作为 callback 传给 event emitter / setTimeout / promise then 时,必须捕获 this——用箭头函数或 bind。
        this.child.stdout!.on("data", (chunk) => this.onData(chunk));
        // 4. 发 initialize request,await 结果
        await this.request("initialize", {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            clientInfo: { name: "demo-client", version: "0.1.0" },
        });
        // 5. 发 notifications/initialized notification
        this.notify("notifications/initialized")
        this.started = true
    }

    /** 结束子进程，等它真正退出再返回（2 秒内不退出就强制结束）。 */
    async close(): Promise<void> {
        if (!this.child) return;
        this.closing = true;
        const child = this.child;
        this.failAll(`[mcp:${this.name}] client closing`);
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const force = setTimeout(() => child.kill("SIGKILL"), 2000);
        await exited;
        clearTimeout(force);
    }
    killSync(): void {
        if (this.child) {
            this.child.kill("SIGTERM");
            this.child = null;
        }
    }
    // 公开 API
    async listTools(): Promise<McpToolDef[]> {
        const result = await this.request("tools/list") as ToolsListResult;
        return result.tools;
    }

    async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
        const result = await this.request("tools/call", {
            name,
            arguments: args,
            },
            signal
        ) as ToolCallResult;
        // 扁平化 content 数组到字符串
        const text = result.content
            .map(c => c.type === "text" ? c.text : `[${c.type}]`)
            .join("\n");
        if(result.isError) throw new Error(text)
        return text
    }

    // 私有辅助
    /** 所有等待中的请求按同一个原因失败，并标记子进程不可用（之后的请求直接失败）。 */
    private failAll(message: string): void {
        for (const p of this.pending.values()) p.reject(new Error(message));
        this.pending.clear();
        this.child = null;
    }

    private request(method: string, params?: unknown, signal?: AbortSignal): Promise<unknown> {
        if(!this.child) {
            return Promise.reject(new Error(`[mcp:${this.name}] not connected`));
        }
        if (signal?.aborted) {
            return Promise.reject(new Error(`[mcp:${this.name}] ${method} aborted`));
        }
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            const timeoutMs = (this.config.timeout ?? 60) * 1000;
            // 三种结局（回应、abort、超时）谁先到谁赢；赢的一方把三处登记一起撤销
            const cleanup = () => {
                this.pending.delete(id);
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error(`[mcp:${this.name}] ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            const onAbort = () => {
                cleanup();
                reject(new Error(`[mcp:${this.name}] ${method} aborted`));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            this.pending.set(id, {
                resolve: (v) => {
                    cleanup();
                    resolve(v);
                },
                reject: (e) => {
                    cleanup();
                    reject(e);
                },
            });
            this.send({ jsonrpc: "2.0", id, method, params });
        });
    }

    private notify(method: string, params?: unknown): void {
        this.send({ jsonrpc: "2.0", method, params });
    }

    private send(msg: JsonRpcRequest | JsonRpcNotification): void {
        // 和 send 一样,写 this.child!.stdin
        const line = JSON.stringify(msg) + "\n";
        this.child!.stdin!.write(line);
        // console.log(">>>", JSON.stringify(msg));
    }
    
    private onData(chunk: Buffer): void {
        this.buffer += chunk.toString();
        let idx: number;
        while ((idx = this.buffer.indexOf("\n")) !== -1) {
            const line = this.buffer.slice(0, idx);
            this.buffer = this.buffer.slice(idx + 1);
            if (line.trim() === "") continue;

            const msg = parseIncoming(line);
            if (!msg) {
                this.onDiagnostic?.(`[mcp:${this.name}] bad msg:  ${line.slice(0, 200)}`);
                continue;
            }
            
            this.handleMessage(msg);
        }
    }

    private handleMessage(msg: JsonRpcIncomingMessage): void {
        // console.log("<<<", JSON.stringify(msg, null, 2));
        if ("id" in msg) {
            const p = this.pending.get(msg.id);
            if (!p) {
                this.onDiagnostic?.(`[mcp:${this.name}] orphan response id=${msg.id}`);
                return;
            }
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result);
        }
        // notification 暂时不处理
    }
}