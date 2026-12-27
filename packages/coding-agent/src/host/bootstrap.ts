/**
 * bootstrap：Host 层的入口适配（对应 pi 的 main.ts）。
 * 只负责把命令行参数和环境变量转成显式参数：provider / model / session 文件 → 调用 SDK 的 createSession()。
 * 真正的组装（streamFn、工具、Agent、SessionStorage）在 runtime/sdk.ts。
 */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { apiConfigFromEnv } from "@mini-pi/ai";
import type { StreamFn } from "@mini-pi/agent";
import { createSession } from "../runtime/sdk.ts";
import type { CodingAgentSession } from "../runtime/coding-agent-session.ts";
import type { HostOptions } from "./types.ts";
import type { HostArgs } from "./args.ts";
import { createPermissionGate } from "../permissions/permission-gate.ts";
import { createBuiltinTools } from "../tools/builtin.ts";
import { loadMcpConfig } from "../mcp/loader.ts";
import { connectMcpServers, type McpConnection } from "../mcp/connect.ts";
import { createQuestionTool } from "../extensions/question.ts";
import type { ExtensionTool } from "../extensions/types.ts";

/** 没设 MODEL 时的默认模型。只给能确定模型名的 provider 设默认值，其他的必须显式指定。 */
const DEFAULT_MODELS: Record<string, string> = {
    mock: "mock",
    deepseek: "deepseek-flash",
};

/** 环境变量：session 文件存放目录（对应 pi 的 PI_CODING_AGENT_SESSION_DIR），被 --session-dir 覆盖。 */
export const ENV_SESSION_DIR = "MINI_PI_SESSION_DIR";

/** 环境变量：模型的上下文窗口（token），决定什么时候自动压缩；没设时用 SDK 的默认值（128000）。 */
export const ENV_CONTEXT_WINDOW = "MINI_PI_CONTEXT_WINDOW";

/** 解析上下文窗口：没设返回 undefined；设了就必须是正整数，写错直接报错，不悄悄用默认值。 */
function parseContextWindow(raw: string | undefined): number | undefined {
    if (raw === undefined || raw.trim() === "") return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${ENV_CONTEXT_WINDOW} 必须是正整数（token 数），收到：${raw}`);
    }
    return value;
}

/**
 * 把命令行参数和环境变量解析成一份 HostOptions（对应 pi 的 main.ts 里解析参数、模型的部分）。
 * provider 配置在这里解析一次，之后显示和连接都用 options.api。
 *
 * session 文件的优先级：--session <path> > --session-dir <dir> > $MINI_PI_SESSION_DIR > <cwd>/.sessions
 * MCP 配置：--mcp-config <path> > <home>/.mini-pi/mcp.json（不读项目里的配置，见 MCP 设计的用户决定第 1 条）
 */
export function resolveHostOptions(
    args: HostArgs = {},
    env: NodeJS.ProcessEnv = process.env,
    cwd: string = process.cwd(),
    home: string = homedir(),
): HostOptions {
    const api = apiConfigFromEnv(env);
    const model = env.MODEL || DEFAULT_MODELS[api.provider];
    if (!model) {
        throw new Error(`PROVIDER=${api.provider} 没有默认模型，请设置 MODEL 环境变量`);
    }
    const sessionDir = resolve(cwd, args.sessionDir ?? (env[ENV_SESSION_DIR] || ".sessions"));
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const sessionPath = args.session ? resolve(cwd, args.session) : join(sessionDir, `${stamp}.jsonl`);
    const contextWindow = parseContextWindow(env[ENV_CONTEXT_WINDOW]);
    const mcpConfig = args.mcpConfig
        ? { path: resolve(cwd, args.mcpConfig), required: true }
        : { path: join(home, ".mini-pi", "mcp.json"), required: false };
    // question 工具要弹对话框：只在有 UI 的模式（interactive、rpc、tui）装；不传 --mode 时是 interactive
    const questionTool = (args.mode ?? "interactive") !== "print";
    return {
        cwd, api, model, sessionPath, mcpConfig,
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(args.confirmDangerous ? { confirmDangerous: true } : {}),
        ...(questionTool ? { questionTool: true } : {}),
    };
}

/** Host 装给 session 的 extension 工具（单独成函数，测试不用建 session 就能检查）。 */
export function hostExtensionTools(options: HostOptions): ExtensionTool[] {
    return options.questionTool ? [createQuestionTool()] : [];
}

/** Host 持有的 session 和它启动的资源（MCP server 子进程）；退出时调用 dispose 一起清理。 */
export interface HostSession {
    session: CodingAgentSession;
    /** 先 dispose session，再关闭 MCP client。 */
    dispose(): Promise<void>;
}

export interface CreateHostSessionDeps {
    /** MCP 的诊断信息写到哪；默认 stderr（rpc 模式下 stdout 只能有协议数据）。 */
    onDiagnostic?: (message: string) => void;
    /** 监听器抛错时报告到哪；默认写 stderr。tui 模式写进对话记录（往终端直接写字会打乱画面）。 */
    onListenerError?: (error: unknown, event: { type: string }) => void;
    /** MCP server 的 stderr：默认 inherit；tui 模式 ignore（见 McpClientOptions.stderr）。 */
    mcpStderr?: "inherit" | "ignore";
    /** 测试用：代替 options.api 创建的模型连接（比如带脚本的 mock），检查宿主装了哪些工具、工具怎么被调用。 */
    streamFn?: StreamFn;
}

/**
 * 按配置连接 MCP server。没有配置文件时返回 undefined。
 * 显式指定（--mcp-config）的文件不存在或整个不能用时抛错；默认位置的文件不能用时只报告。
 */
async function connectMcp(options: HostOptions, onDiagnostic: (message: string) => void, stderr?: "inherit" | "ignore"): Promise<McpConnection | undefined> {
    if (!options.mcpConfig) return undefined;
    const { config, error, diagnostics } = await loadMcpConfig(options.mcpConfig.path);
    for (const message of diagnostics) onDiagnostic(message);
    if (config === null) {
        if (options.mcpConfig.required) {
            throw new Error(error ?? `--mcp-config 指定的文件不存在：${options.mcpConfig.path}`);
        }
        if (error) onDiagnostic(error); // 默认位置的文件写坏了：报告，不用 MCP
        return undefined; // 默认位置没有配置：不用 MCP
    }
    if (Object.keys(config.mcpServers).length === 0) return undefined;
    const connection = await connectMcpServers(config, { onDiagnostic, ...(stderr ? { stderr } : {}) });
    for (const message of connection.diagnostics) onDiagnostic(message);
    return connection;
}

export async function createHostSession(options: HostOptions, deps: CreateHostSessionDeps = {}): Promise<HostSession> {
    const onDiagnostic = deps.onDiagnostic ?? ((message: string) => process.stderr.write(`${message}\n`));
    // MCP 不进 SDK 的默认组装（参考 pi）：Host 连接 server，再把工具经 tools 参数交给 SDK
    const mcp = await connectMcp(options, onDiagnostic, deps.mcpStderr);
    let session: CodingAgentSession;
    try {
        ({ session } = await createSession({
            model: options.model,
            // SDK 里 streamFn 优先于 api
            ...(deps.streamFn ? { streamFn: deps.streamFn } : { api: options.api }),
            cwd: options.cwd,
            // 传了 tools 就不再用 SDK 的默认值，所以内置工具要自己带上
            ...(mcp ? { tools: [...createBuiltinTools({ cwd: options.cwd }), ...mcp.tools] } : {}),
            sessionPath: options.sessionPath,
            // 只在设置了时传，没设的字段由 SDK 用默认值
            ...(options.contextWindow !== undefined ? { compaction: { contextWindow: options.contextWindow } } : {}),
            onListenerError: deps.onListenerError ?? ((error, event) => {
                process.stderr.write(`[listener error on ${event.type}] ${String(error)}\n`);
            }),
            // 权限确认默认不装（和 pi 一样）；装上后没有 UI 的模式会直接拦截危险命令
            ...(options.confirmDangerous ? { toolHooks: [createPermissionGate()] } : {}),
            // extension 工具（question）：在 session 里和上面的 tools 合并，调用时读运行模式绑定的 UI
            extensionTools: hostExtensionTools(options),
        }));
    } catch (error) {
        await mcp?.close(); // session 没建起来：已经启动的 MCP 子进程也要关掉
        throw error;
    }
    return {
        session,
        dispose: async () => {
            try {
                await session.dispose();
            } finally {
                await mcp?.close();
            }
        },
    };
}
