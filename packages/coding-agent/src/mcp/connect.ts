/**
 * 按配置连接所有 MCP server，把它们的工具变成 AgentTool。
 * 某个 server 连不上、工具名有问题时跳过并记诊断，不影响其他 server（和 pi 一致）。
 * 设计见 docs/designs/2026-12-13-mcp-integration.md 第 3 节。
 */
import type { AgentTool } from "@mini-pi/agent";
import { McpClient } from "./client.ts";
import { mcpTool } from "./adapter.ts";
import type { McpConfig } from "./types.ts";

/** 常见 provider（如 OpenAI）要求工具名不超过 64 个字符；超长的工具会让每次请求都失败，所以跳过。 */
const MAX_TOOL_NAME_LENGTH = 64;

export interface McpConnection {
    /** 所有连上的 server 的工具，按配置顺序。 */
    tools: AgentTool[];
    /** 连接失败、工具被跳过等情况（连接之后 server 退出等由 onDiagnostic 实时报告）。 */
    diagnostics: string[];
    /** 关闭所有连上的 client（结束子进程）。可以重复调用。 */
    close(): Promise<void>;
}

export interface ConnectMcpOptions {
    /** 交给每个 client：连接之后发生的情况（server 中途退出、看不懂的消息）。 */
    onDiagnostic?: (message: string) => void;
    /** 交给每个 client：server 的 stderr 去哪（见 McpClientOptions.stderr）。 */
    stderr?: "inherit" | "ignore";
}

export async function connectMcpServers(config: McpConfig, options: ConnectMcpOptions = {}): Promise<McpConnection> {
    const clientOptions = {
        ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
        ...(options.stderr ? { stderr: options.stderr } : {}),
    };
    const entries = Object.entries(config.mcpServers);

    // 并行连接：一个慢的 server 不拖慢其他的。超时由每个请求自己的 timeout 负责（initialize / tools/list 都是请求）
    const results = await Promise.all(
        entries.map(async ([name, serverConfig]) => {
            const client = new McpClient(name, serverConfig, clientOptions);
            try {
                await client.start();
                const defs = await client.listTools();
                return { ok: true as const, name, client, defs };
            } catch (error) {
                await client.close(); // 没连上也要结束子进程
                return { ok: false as const, name, error: error instanceof Error ? error.message : String(error) };
            }
        }),
    );

    const tools: AgentTool[] = [];
    const diagnostics: string[] = [];
    const clients: McpClient[] = [];
    const names = new Set<string>();
    for (const result of results) {
        if (!result.ok) {
            diagnostics.push(`[mcp] server "${result.name}" 连接失败，已跳过：${result.error}`);
            continue;
        }
        clients.push(result.client);
        for (const def of result.defs) {
            const tool = mcpTool(result.client, def);
            if (tool.name.length > MAX_TOOL_NAME_LENGTH) {
                diagnostics.push(`[mcp] 工具 ${tool.name} 的名字超过 ${MAX_TOOL_NAME_LENGTH} 个字符，已跳过`);
                continue;
            }
            if (names.has(tool.name)) {
                // 清理后同名（如 a.b 和 a_b）：先到的保留（pi 是加哈希后缀，这里先简单处理）
                diagnostics.push(`[mcp] 工具 ${tool.name}（server "${result.name}" 的 ${def.name}）和已有工具同名，已跳过`);
                continue;
            }
            names.add(tool.name);
            tools.push(tool);
        }
    }

    return {
        tools,
        diagnostics,
        close: async () => {
            await Promise.all(clients.map((client) => client.close()));
        },
    };
}
