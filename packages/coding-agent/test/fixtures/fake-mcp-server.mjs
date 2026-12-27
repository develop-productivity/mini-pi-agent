#!/usr/bin/env node
/**
 * 测试用的最小 stdio MCP server：stdin 读一行一个 JSON-RPC 请求，stdout 写一行一个响应。不依赖网络。
 *
 *   node fake-mcp-server.mjs                 正常运行
 *   node fake-mcp-server.mjs --exit-on-start 启动后立刻退出（模拟 server 起不来）
 *   node fake-mcp-server.mjs --stderr-noise  启动时往 stderr 写一行（检查 stderr: "ignore"）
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
 * 协议版本（默认是只支持 2025-03-26 的旧版 server：不认识 server/discover，回 -32601）：
 *   --supported <v1,v2,...>     server 支持的版本列表，同时支持新旧两版：
 *                               新版请求（params._meta 里带版本）的版本不在列表里 → -32022，data.supported 是这个列表；
 *                               缺少 _meta（或其中的版本、clientCapabilities）的请求 → -32602（完成旧版握手之后除外）；initialize 请求的版本不在列表里 → 回列表里的旧版版本，没有旧版版本 → -32602。
 *                               例：--supported 2026-07-28 只支持新版；--supported 2026-06-01,2025-03-26 新版不匹配、旧版可以
 *   --discover-versions <v,...> server/discover 成功返回，supportedVersions 用这个列表（不管请求的版本；模拟不太规范的 server）
 *   --discover-result <json>    server/discover 成功返回，result 原样用这段 JSON（模拟对未知方法也回成功的不规范旧版 server）
 *   --discover-error-data <json> server/discover 回 -32022，error.data 原样用这段 JSON（"none" 表示不带 data；模拟不规范的新版 server）
 *   --hang-on-discover          不回应 server/discover
 *   --exit-on-discover          收到 server/discover 就退出
 *   --initialize-version <v>    initialize 结果里回版本 v（默认回请求里的版本）
 *   --incomplete <method>       新版请求里，这个方法的结果 resultType 是 "input_required"（模拟 MRTR，客户端不支持）
 *
 * 工具：
 *   echo { text }   返回 "echo: <text>"
 *   env  { name }   返回环境变量 name 的值（检查配置的 env 有没有传进来）
 *   cwd  {}         返回当前工作目录（检查配置的 cwd）
 *   fail { text }   返回 isError: true 的结果
 *   hang {}         永远不回应（检查超时和 abort）
 *   crash {}        进程直接退出（检查 server 中途退出）
 *   client-info {}  不在 tools/list 里：返回请求 _meta 里 clientInfo 的 name，没有就是 "<none>"（clientInfo 是建议带，server 不拒绝缺它的请求）
 */
import { closeSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.argv.includes("--exit-on-start")) process.exit(3);
if (process.argv.includes("--stderr-noise")) process.stderr.write("fake server noise on stderr\n");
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

const flagValue = (name) => {
    const index = process.argv.indexOf(name);
    return index === -1 ? undefined : process.argv[index + 1];
};
const LEGACY_VERSION = "2025-03-26";
/** 旧版协议的版本：initialize 请求的版本不支持时，回列表里支持的第一个旧版版本（规范的做法）。 */
const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
/** --supported：server 支持的版本；undefined 表示默认的旧版 server。 */
const supported = flagValue("--supported")?.split(",");
const discoverVersions = flagValue("--discover-versions")?.split(",");
/** 完成过旧版握手：之后不带 _meta 的请求按旧版处理（同时支持新旧两版的 server 就是这样）。 */
let legacySession = false;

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
    const fail = (code, errorMessage, data) => send({ jsonrpc: "2.0", id: message.id, error: { code, message: errorMessage, ...(data ? { data } : {}) } });
    // 新版请求的结果都带 resultType
    const modern = message.params?._meta?.[META_VERSION] !== undefined;
    const resultType = flagValue("--incomplete") === message.method ? "input_required" : "complete";
    const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result: modern ? { resultType, ...result } : result });

    if (message.method === "server/discover") {
        if (process.argv.includes("--hang-on-discover")) return;
        if (process.argv.includes("--exit-on-discover")) process.exit(4);
        const errorData = flagValue("--discover-error-data");
        if (errorData !== undefined) return fail(-32022, "Unsupported protocol version", errorData === "none" ? undefined : JSON.parse(errorData));
        const raw = flagValue("--discover-result");
        if (raw !== undefined) return send({ jsonrpc: "2.0", id: message.id, result: JSON.parse(raw) });
        if (discoverVersions) {
            return reply({ supportedVersions: discoverVersions, capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake", version: "0.0.0" } } });
        }
    }
    if (supported && message.method !== "initialize" && !(legacySession && !modern)) {
        // 新版请求：每个请求都要带 _meta 和支持的版本
        const version = message.params?._meta?.[META_VERSION];
        if (version === undefined) return fail(-32602, `missing _meta ${META_VERSION}`);
        if (message.params._meta["io.modelcontextprotocol/clientCapabilities"] === undefined) return fail(-32602, "missing _meta io.modelcontextprotocol/clientCapabilities");
        if (LEGACY_VERSIONS.includes(version)) return fail(-32602, `legacy version ${version} in _meta`); // 旧版版本只走 initialize，不该出现在 _meta 里
        if (!supported.includes(version)) return fail(-32022, "Unsupported protocol version", { supported, requested: version });
        if (message.method === "server/discover") {
            return reply({ supportedVersions: supported, capabilities: { tools: {} }, _meta: { "io.modelcontextprotocol/serverInfo": { name: "fake", version: "0.0.0" } } });
        }
    }
    switch (message.method) {
        case "initialize": {
            if (process.argv.includes("--hang-on-initialize")) return;
            const requested = message.params?.protocolVersion;
            // 请求的版本不支持：回自己支持的旧版版本；一个旧版版本都不支持就拒绝
            const answered = !supported || supported.includes(requested) ? requested : supported.find((v) => LEGACY_VERSIONS.includes(v));
            if (answered === undefined) return fail(-32602, `unsupported protocol version ${requested}`); // 不列出支持的版本：测试据此区分是客户端还是 server 报的错
            const version = flagValue("--initialize-version") ?? answered ?? LEGACY_VERSION;
            legacySession = true;
            return reply({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0.0.0" } });
        }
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
            if (name === "client-info") return reply(text(message.params?._meta?.["io.modelcontextprotocol/clientInfo"]?.name ?? "<none>"));
            if (name === "fail") return reply(text(`failed: ${args.text ?? ""}`, true));
            if (name === "hang") return;
            if (name === "crash") process.exit(1);
            return send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${name}` } });
        }
        default:
            return send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } });
    }
});
