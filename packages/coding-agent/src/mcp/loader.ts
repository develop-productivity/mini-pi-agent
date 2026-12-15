/**
 * 读取 MCP 配置文件（格式参考 pi：{ "mcpServers": { "<name>": { command, args, env, cwd, timeout } } }）。
 * 不打印、不抛错：问题放进 diagnostics，由调用方决定怎么显示（rpc 模式下 stdout 只能有协议数据）。
 * 设计见 docs/designs/2026-12-13-mcp-integration.md 第 2 节。
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { McpConfig, McpServerConfig } from "./types.ts";

/** server 名只能包含字母、数字、_、-（和 pi 一致）。 */
const SERVER_NAME = /^[A-Za-z0-9_-]+$/;

export interface LoadMcpConfigResult {
    /**
     * null：文件不存在，或者整个文件不能用（见 error）。
     * 是不是错误由调用方决定：显式指定的文件不存在或不能用是错误；默认位置不存在是正常情况。
     */
    config: McpConfig | null;
    /** 整个文件不能用的原因（读不了、不是 JSON、没有 mcpServers）；文件不存在时没有。 */
    error?: string;
    /** 单个 server 的问题：跳过了哪些、为什么。 */
    diagnostics: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** 检查一个 server 的配置：合法就返回整理好的配置，不合法返回原因。 */
function parseServerConfig(value: unknown, baseDir: string): McpServerConfig | string {
    if (!isRecord(value)) return "配置必须是对象";
    const { command, args, env, cwd, timeout } = value;
    if (typeof command !== "string" || command.trim() === "") return "command 必须是非空字符串";
    if (args !== undefined && !isStringArray(args)) return "args 必须是字符串数组";
    if (env !== undefined && !(isRecord(env) && Object.values(env).every((v) => typeof v === "string"))) {
        return "env 必须是值为字符串的对象";
    }
    if (cwd !== undefined && typeof cwd !== "string") return "cwd 必须是字符串";
    if (timeout !== undefined && !(typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0)) {
        return "timeout 必须是正数（秒）";
    }
    return {
        command,
        ...(args !== undefined ? { args } : {}),
        ...(env !== undefined ? { env: env as Record<string, string> } : {}),
        // 相对路径按配置文件所在目录解析，而不是按启动时的当前目录：同一份配置在哪里启动都指向同一个地方
        ...(cwd !== undefined ? { cwd: resolve(baseDir, cwd) } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
    };
}

export async function loadMcpConfig(path: string): Promise<LoadMcpConfigResult> {
    let text: string;
    try {
        text = await readFile(path, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: null, diagnostics: [] };
        return { config: null, error: `[mcp] 无法读取 ${path}：${error instanceof Error ? error.message : String(error)}`, diagnostics: [] };
    }

    let data: unknown;
    try {
        data = JSON.parse(text);
    } catch (error) {
        return { config: null, error: `[mcp] ${path} 不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`, diagnostics: [] };
    }
    if (!isRecord(data) || !isRecord(data.mcpServers)) {
        return { config: null, error: `[mcp] ${path}：应为 { "mcpServers": { ... } }`, diagnostics: [] };
    }

    const diagnostics: string[] = [];
    const mcpServers: Record<string, McpServerConfig> = {};
    /** 只差 - 和 _ 的名字算同一个：工具名里 - 会换成 _，两个 server 的工具会撞名。 */
    const seen = new Map<string, string>();
    const baseDir = dirname(resolve(path));
    for (const [name, value] of Object.entries(data.mcpServers)) {
        if (!SERVER_NAME.test(name)) {
            diagnostics.push(`[mcp] ${path}：server 名 "${name}" 只能包含字母、数字、_、-，已跳过`);
            continue;
        }
        const key = name.replace(/-/g, "_");
        const previous = seen.get(key);
        if (previous !== undefined) {
            diagnostics.push(`[mcp] ${path}：server 名 "${name}" 和 "${previous}" 只差 - / _，算同一个，已跳过`);
            continue;
        }
        const parsed = parseServerConfig(value, baseDir);
        if (typeof parsed === "string") {
            diagnostics.push(`[mcp] ${path}：server "${name}" 的配置无效（${parsed}），已跳过`);
            continue;
        }
        seen.set(key, name);
        mcpServers[name] = parsed;
    }
    return { config: { mcpServers }, diagnostics };
}
