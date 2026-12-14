#!/usr/bin/env node
/**
 * 测试用的最小 stdio MCP server：stdin 读一行一个 JSON-RPC 请求，stdout 写一行一个响应。不依赖网络。
 *
 *   node fake-mcp-server.mjs                 正常运行
 *   node fake-mcp-server.mjs --exit-on-start 启动后立刻退出（模拟 server 起不来）
 *   node fake-mcp-server.mjs --hang-on-initialize  不回应 initialize（模拟启动卡住，进程还活着）
 *
 * 工具：
 *   echo { text }   返回 "echo: <text>"
 *   env  { name }   返回环境变量 name 的值（检查配置的 env 有没有传进来）
 *   cwd  {}         返回当前工作目录（检查配置的 cwd）
 *   fail { text }   返回 isError: true 的结果
 *   hang {}         永远不回应（检查超时和 abort）
 *   crash {}        进程直接退出（检查 server 中途退出）
 */
import { createInterface } from "node:readline";

if (process.argv.includes("--exit-on-start")) process.exit(3);

const tools = [
    { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    { name: "env", description: "Read an env var", inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
    { name: "cwd", description: "Working directory", inputSchema: { type: "object", properties: {} } },
    { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
    { name: "hang", description: "Never answers", inputSchema: { type: "object", properties: {} } },
    { name: "crash", description: "Exits the server", inputSchema: { type: "object", properties: {} } },
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const text = (value, isError = false) => ({ content: [{ type: "text", text: String(value) }], ...(isError ? { isError: true } : {}) });

createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.id === undefined) return; // 通知（notifications/initialized）不回应
    const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
        case "initialize":
            if (process.argv.includes("--hang-on-initialize")) return;
            return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0.0.0" } });
        case "tools/list":
            return reply({ tools });
        case "tools/call": {
            const { name, arguments: args = {} } = message.params ?? {};
            if (name === "echo") return reply(text(`echo: ${args.text}`));
            if (name === "env") return reply(text(process.env[args.name] ?? "<unset>"));
            if (name === "cwd") return reply(text(process.cwd()));
            if (name === "fail") return reply(text(`failed: ${args.text ?? ""}`, true));
            if (name === "hang") return;
            if (name === "crash") process.exit(1);
            return send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${name}` } });
        }
        default:
            return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
    }
});
