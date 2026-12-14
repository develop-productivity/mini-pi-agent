/**
 * MCP 工具 → AgentTool（适配器）：agent 层只看到普通工具，不知道 MCP 的存在。
 * 工具名 mcp__<server>__<tool>（和 pi 一致），名字里字母、数字、_ 以外的字符换成 _。
 */
import type { McpClient } from "./client.ts";
import type { McpToolDef } from "./types.ts";
import type { TSchema } from "typebox";
import { defineTool, type AgentTool } from "@mini-pi/agent";

/** 工具名里只保留字母、数字、_（provider 对工具名有字符限制）。 */
export function sanitizeToolNamePart(part: string): string {
    return part.replace(/[^A-Za-z0-9_]/g, "_");
}

export function mcpToolName(server: string, tool: string): string {
    return `mcp__${sanitizeToolNamePart(server)}__${sanitizeToolNamePart(tool)}`;
}

export function mcpTool(client: McpClient, def: McpToolDef): AgentTool<TSchema> {
    return defineTool({
        name: mcpToolName(client.name, def.name),
        description: def.description ?? `MCP tool from ${client.name}`,
        // server 给的是普通 JSON Schema，直接交给 executor 校验（校验抛错时 prepareToolCall 会转成错误结果）
        parameters: def.inputSchema as TSchema,
        // 调用时用 server 自己的工具名，不是清理后的名字；isError 由 callTool 抛错，executor 转成失败结果
        execute: async (args, ctx) => {
            return await client.callTool(def.name, args as Record<string, unknown>, ctx.signal);
        },
    });
}
