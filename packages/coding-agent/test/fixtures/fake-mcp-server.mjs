#!/usr/bin/env node
/**
 * 测试用的最小 stdio MCP server：stdin 读一行一个 JSON-RPC 请求，stdout 写一行一个响应。不依赖网络。
 *
 *   node fake-mcp-server.mjs                 正常运行
 *   node fake-mcp-server.mjs --exit-on-start 启动后立刻退出（模拟 server 起不来）
 *   node fake-mcp-server.mjs --hang-on-initialize  不回应 initialize（模拟启动卡住，进程还活着）
 *   node fake-mcp-server.mjs --close-stdin-after-list  回完 tools/list 后关掉自己的 stdin，但进程不退出
 *   node fake-mcp-server.mjs --ping-during-call  收到 tools/call 时先给客户端发一个 ping 请求（id 和这次调用相同），收到回应后再回结果
 *   node fake-mcp-server.mjs --unknown-request-during-call  同上，但发的是客户端不支持的请求（字符串 id），期望收到 -32601
 *   node fake-mcp-server.mjs --ping-on-sigterm   收到 SIGTERM 时先发一个 ping 请求再退出（模拟关闭过程中 server 发来请求）
 *   （--close-stdin-after-list 模式下关掉输入后还会每 50ms 发一个 ping：模拟 stdin 断开后 server 继续发请求）
 *   node fake-mcp-server.mjs --pid-file <path>   启动时把自己的 pid 写进文件（检查子进程有没有被关掉）
 *   node fake-mcp-server.mjs --page-size <n>     tools/list 分页，每页 n 个（cursor 是下一页的起始位置）
 *   node fake-mcp-server.mjs --repeat-cursor     tools/list 永远返回同一个 nextCursor（模拟有问题的 server）
 *
 * 工具：
 *   echo { text }   返回 "echo: <text>"
 *   env  { name }   返回环境变量 name 的值（检查配置的 env 有没有传进来）
 *   cwd  {}         返回当前工作目录（检查配置的 cwd）
 *   fail { text }   返回 isError: true 的结果
 *   hang {}         永远不回应（检查超时和 abort）
 *   crash {}        进程直接退出（检查 server 中途退出）
 */
import { closeSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--exit-on-start")) process.exit(3);
const pidFileIndex = process.argv.indexOf("--pid-file");
if (pidFileIndex !== -1) writeFileSync(process.argv[pidFileIndex + 1], String(process.pid));
/** --ping-during-call / --unknown-request-during-call：发给客户端的请求，等它的回应再回结果。 */
let pendingServerRequest; // { id, check(response) => boolean, resume(ok) }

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

if (process.argv.includes("--ping-on-sigterm")) {
    process.on("SIGTERM", () => {
        send({ jsonrpc: "2.0", id: "bye", method: "ping" });
        setTimeout(() => process.exit(0), 20);
    });
}

createInterface({ input: process.stdin }).on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    // 客户端对我们发的请求的回应（没有 method）
    if (message.method === undefined) {
        const request = pendingServerRequest;
        if (request && message.id === request.id) {
            pendingServerRequest = undefined;
            request.resume(request.check(message));
        }
        return;
    }
    if (message.id === undefined) return; // 通知（notifications/initialized）不回应
    const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
    switch (message.method) {
        case "initialize":
            if (process.argv.includes("--hang-on-initialize")) return;
            return reply({ protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0.0.0" } });
        case "tools/list": {
            const pageSizeIndex = process.argv.indexOf("--page-size");
            if (process.argv.includes("--repeat-cursor")) return reply({ tools: tools.slice(0, 1), nextCursor: "same" });
            if (pageSizeIndex !== -1) {
                const size = Number(process.argv[pageSizeIndex + 1]);
                const start = Number(message.params?.cursor ?? 0);
                const next = start + size;
                return reply({ tools: tools.slice(start, next), ...(next < tools.length ? { nextCursor: String(next) } : {}) });
            }
            reply({ tools });
            if (process.argv.includes("--close-stdin-after-list")) {
                // 关掉输入管道（流和底层的 fd 0 都关）：客户端再写就会 EPIPE
                process.stdin.destroy();
                try {
                    closeSync(0);
                } catch {
                    // destroy 已经关掉了 fd
                }
                // 进程不退出，还继续发请求：客户端连接已断，不能因为回应它而崩溃
                let n = 0;
                setInterval(() => send({ jsonrpc: "2.0", id: `late-${n++}`, method: "ping" }), 50);
            }
            return;
        }
        case "tools/call": {
            const { name, arguments: args = {} } = message.params ?? {};
            const resume = (ok) => reply(ok ? text(`echo: ${args.text}`) : text("unexpected response from client", true));
            if (process.argv.includes("--ping-during-call") && !pendingServerRequest) {
                // 用和这次调用相同的 id 发请求：客户端不能把它当成这次调用的响应；ping 要回 result
                pendingServerRequest = { id: message.id, check: (r) => r.result !== undefined && r.error === undefined, resume };
                return send({ jsonrpc: "2.0", id: message.id, method: "ping" });
            }
            if (process.argv.includes("--unknown-request-during-call") && !pendingServerRequest) {
                // 字符串 id、客户端不支持的方法：要回 -32601
                pendingServerRequest = { id: "srv-1", check: (r) => r.error?.code === -32601, resume };
                return send({ jsonrpc: "2.0", id: "srv-1", method: "roots/list" });
            }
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
