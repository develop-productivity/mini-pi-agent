/**
 * MCP 配置加载（loadMcpConfig）、连接（connectMcpServers），以及经过 Host（createHostSession）的端到端调用。
 * 用本地的 fake server（test/fixtures/fake-mcp-server.mjs），不依赖网络。
 * 设计见 docs/designs/2026-12-13-mcp-integration.md 第 2–4 节。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockApi } from "@mini-pi/ai";
import { connectMcpServers, createSession, loadMcpConfig, mcpToolName, type McpServerConfig } from "../src/index.ts";
import { createHostSession, resolveHostOptions } from "../src/host/bootstrap.ts";

const FAKE_SERVER = fileURLToPath(new URL("./fixtures/fake-mcp-server.mjs", import.meta.url));
const fake = (extra: Partial<McpServerConfig> = {}, args: string[] = []): McpServerConfig => ({
    command: process.execPath,
    args: [FAKE_SERVER, ...args],
    ...extra,
});
const FAKE_TOOLS = ["echo", "env", "cwd", "fail", "hang", "crash"];

const dir = mkdtempSync(join(tmpdir(), "mini-pi-mcp-connect-"));
const writeConfig = (name: string, content: unknown): string => {
    const path = join(dir, name);
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
};

try {
    // ---- loadMcpConfig ----

    // 文件不存在：config 为 null，没有诊断（是不是错误由调用方决定）
    assert.deepEqual(await loadMcpConfig(join(dir, "missing.json")), { config: null, diagnostics: [] });

    // 整个文件不能用（不是 JSON、格式不对、是个目录）：config 为 null，原因在 error；不抛错
    mkdirSync(join(dir, "a-directory"));
    for (const [name, content, pattern] of [
        ["bad.json", "{ not json", /不是合法的 JSON/],
        ["old.json", { servers: { a: { command: "x" } } }, /mcpServers/], // 旧格式
        ["array.json", { mcpServers: [] }, /mcpServers/],
        ["a-directory", null, /无法读取/],
    ] as const) {
        const path = content === null ? join(dir, name) : writeConfig(name, content);
        const result = await loadMcpConfig(path);
        assert.equal(result.config, null, name);
        assert.match(result.error ?? "", pattern, name);
        assert.deepEqual(result.diagnostics, [], name);
    }

    // 合法的保留，不合法的跳过并逐条说明；cwd 按配置文件所在目录解析
    {
        mkdirSync(join(dir, "conf"));
        const path = writeConfig("conf/mcp.json", {
            mcpServers: {
                good: { command: "node", args: ["a.js"], env: { K: "v" }, cwd: "work", timeout: 5 },
                minimal: { command: "node" },
                "bad name": { command: "node" },
                "good-2": { command: "node" },
                good_2: { command: "node" }, // 和 good-2 只差 - / _
                noCommand: { args: [] },
                badArgs: { command: "node", args: [1] },
                badEnv: { command: "node", env: { K: 1 } },
                badTimeout: { command: "node", timeout: 0 },
                notObject: "node",
            },
        });
        const { config, diagnostics } = await loadMcpConfig(path);
        assert.deepEqual(config, {
            mcpServers: {
                good: { command: "node", args: ["a.js"], env: { K: "v" }, cwd: join(dir, "conf", "work"), timeout: 5 },
                minimal: { command: "node" },
                "good-2": { command: "node" },
            },
        });
        assert.equal(diagnostics.length, 7);
        for (const name of ["bad name", "good_2", "noCommand", "badArgs", "badEnv", "badTimeout", "notObject"]) {
            assert.ok(diagnostics.some((d) => d.includes(`"${name}"`)), `应该说明 ${name} 被跳过`);
        }
    }

    // ---- 工具名 ----
    assert.equal(mcpToolName("my-server", "read.file"), "mcp__my_server__read_file");

    // ---- connectMcpServers ----

    // 部分失败：连上的 server 提供工具，失败的跳过并记诊断；工具名清理；重名和超长的跳过
    {
        const live: string[] = [];
        const connection = await connectMcpServers(
            {
                mcpServers: {
                    "fake-1": fake(),
                    missing: { command: "mini-pi-no-such-command-xyz" },
                    dies: fake({}, ["--exit-on-start"]),
                    stuck: fake({ timeout: 0.2 }, ["--hang-on-initialize"]), // 进程活着但连不上：要被关掉，否则测试进程退不出
                    fake_1: fake(), // 清理后和 fake-1 的工具同名
                    ["x".repeat(60)]: fake(), // 工具名超过 64 个字符
                },
            },
            { onDiagnostic: (message) => live.push(message) },
        );
        try {
            assert.deepEqual(connection.tools.map((t) => t.name), FAKE_TOOLS.map((t) => mcpToolName("fake-1", t)));
            const d = connection.diagnostics.join("\n");
            assert.match(d, /"missing" 连接失败.*mini-pi-no-such-command-xyz/);
            assert.match(d, /"dies" 连接失败/);
            assert.match(d, /"stuck" 连接失败.*timed out/);
            assert.equal(connection.diagnostics.filter((m) => m.includes("同名")).length, FAKE_TOOLS.length);
            assert.equal(connection.diagnostics.filter((m) => m.includes("超过 64")).length, FAKE_TOOLS.length);
            // 工具真的能调用；isError 变成抛错
            const echo = connection.tools[0]!;
            const ctx = { signal: new AbortController().signal } as never;
            assert.equal(await echo.execute({ text: "hi" }, ctx), "echo: hi");
            await assert.rejects(connection.tools[3]!.execute({ text: "x" }, ctx), /failed: x/);
        } finally {
            await connection.close();
            await connection.close(); // 可以重复调用
        }
        // 关闭后工具调用失败（子进程已结束），而不是挂住或崩溃
        await assert.rejects(connection.tools[0]!.execute({ text: "after" }, { signal: new AbortController().signal } as never), /not connected/);
        // 主动关闭不算“server 意外退出”
        // 启动失败只在 connection.diagnostics 里出现一次，不经 onDiagnostic 重复报告；连上的 server 被 close 结束时也不报告
        assert.deepEqual(live, [], "onDiagnostic 不该收到启动失败或 close 引起的退出");
    }

    // 空配置：没有工具、没有诊断
    {
        const connection = await connectMcpServers({ mcpServers: {} });
        assert.deepEqual([connection.tools, connection.diagnostics], [[], []]);
        await connection.close();
    }

    // 经过 session：模型调用 MCP 工具，结果回到工具消息；isError 的结果标成失败
    {
        const connection = await connectMcpServers({ mcpServers: { fake: fake() } });
        try {
            const api = createMockApi({
                script: [
                    { text: "", toolCalls: [{ name: "mcp__fake__echo", arguments: { text: "from model" } }, { name: "mcp__fake__fail", arguments: { text: "nope" } }] },
                    { text: "done" },
                ],
            });
            const { session } = await createSession({
                model: "mock",
                streamFn: (request) => api.stream(request),
                tools: connection.tools,
                cwd: dir,
                sessionPath: join(dir, "session.jsonl"),
            });
            const ends: Array<{ result: string; isError: boolean }> = [];
            session.subscribe((event) => {
                if (event.type === "tool_execution_end") ends.push({ result: event.result, isError: event.isError });
            });
            await session.prompt("use the tools");
            await session.dispose();
            assert.deepEqual(ends, [
                { result: "echo: from model", isError: false },
                { result: "ERROR: failed: nope", isError: true },
            ]);
        } finally {
            await connection.close();
        }
    }

    // ---- Host：resolveHostOptions + createHostSession ----

    // 配置位置：--mcp-config（相对 cwd，必须存在）> <home>/.mini-pi/mcp.json（可以不存在）
    {
        const env = { PROVIDER: "mock" };
        assert.deepEqual(resolveHostOptions({}, env, "/work", "/home/u").mcpConfig, { path: join("/home/u", ".mini-pi", "mcp.json"), required: false });
        assert.deepEqual(resolveHostOptions({ mcpConfig: "conf/mcp.json" }, env, "/work", "/home/u").mcpConfig, { path: join("/work", "conf", "mcp.json"), required: true });
    }

    const hostOptions = (mcpConfig: { path: string; required: boolean }) => ({
        cwd: dir,
        api: { provider: "mock" },
        model: "mock",
        sessionPath: join(dir, `host-${Math.random().toString(36).slice(2)}.jsonl`),
        mcpConfig,
    });

    // 显式指定的文件不存在或整个不能用：报错；默认位置不存在：正常创建，没有 MCP；默认位置的文件写坏了：报告后照常创建
    await assert.rejects(createHostSession(hostOptions({ path: join(dir, "nope.json"), required: true })), /--mcp-config 指定的文件不存在/);
    await assert.rejects(createHostSession(hostOptions({ path: join(dir, "bad.json"), required: true })), /不是合法的 JSON/);
    {
        const host = await createHostSession(hostOptions({ path: join(dir, "nope.json"), required: false }));
        await host.dispose();
    }
    {
        const diagnostics: string[] = [];
        const host = await createHostSession(hostOptions({ path: join(dir, "bad.json"), required: false }), { onDiagnostic: (m) => diagnostics.push(m) });
        await host.dispose();
        assert.ok(diagnostics.some((m) => m.includes("不是合法的 JSON")), JSON.stringify(diagnostics));
    }

    // session 创建失败（sessionPath 是个目录）：已经启动的 MCP 子进程要被关掉，不能留下
    {
        const pidFile = join(dir, "server.pid");
        const configPath = writeConfig("pid-mcp.json", { mcpServers: { fake: fake({}, ["--pid-file", pidFile]) } });
        const options = { ...hostOptions({ path: configPath, required: true }), sessionPath: join(dir, "a-directory") };
        await assert.rejects(createHostSession(options, { onDiagnostic: () => {} }));
        const pid = Number(readFileSync(pidFile, "utf8"));
        assert.throws(() => process.kill(pid, 0), /ESRCH/, "MCP 子进程应该已经结束");
    }

    // 端到端：配置文件 → 连接 → 模型（mock 脚本）调用 MCP 工具；诊断交给 onDiagnostic，不写 stdout
    {
        const configPath = writeConfig("host-mcp.json", { mcpServers: { fake: fake(), broken: { command: "mini-pi-no-such-command-xyz" } } });
        const scriptPath = writeConfig("script.json", [
            { text: "", toolCalls: [{ name: "mcp__fake__echo", arguments: { text: "via host" } }, { name: "get_current_time", arguments: {} }] },
            { text: "done" },
        ]);
        const previousScript = process.env.MOCK_SCRIPT;
        process.env.MOCK_SCRIPT = scriptPath;
        const diagnostics: string[] = [];
        try {
            const host = await createHostSession(hostOptions({ path: configPath, required: true }), { onDiagnostic: (m) => diagnostics.push(m) });
            const results: string[] = [];
            host.session.subscribe((event) => {
                if (event.type === "tool_execution_end") results.push(event.result);
            });
            try {
                await host.session.prompt("go");
            } finally {
                await host.dispose();
            }
            assert.equal(results[0], "echo: via host");
            assert.ok(results[1] && !results[1].startsWith("ERROR"), `内置工具还在（传了 tools 之后要自己带上内置工具）：${results[1]}`);
            assert.ok(diagnostics.some((m) => m.includes('"broken" 连接失败')), JSON.stringify(diagnostics));
        } finally {
            if (previousScript === undefined) delete process.env.MOCK_SCRIPT;
            else process.env.MOCK_SCRIPT = previousScript;
        }
    }

    // 没有留下计时器（请求都清理干净了）
    assert.ok(!process.getActiveResourcesInfo().includes("Timeout"), "不能留下计时器");
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("mcp connect smoke ok");
