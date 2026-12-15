/**
 * MCP 客户端（McpClient + mcpTool）：用本地的 fake server（test/fixtures/fake-mcp-server.mjs），不依赖网络。
 * 设计见 docs/designs/2026-12-13-mcp-integration.md 第 1 节。
 * 连真实 server 的手动测试见 test/mcp-smoke.ts（npm run smoke:mcp）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpClient, mcpTool, type McpServerConfig } from "../src/index.ts";

const FAKE_SERVER = fileURLToPath(new URL("./fixtures/fake-mcp-server.mjs", import.meta.url));
const server = (extra: Partial<McpServerConfig> = {}, args: string[] = []): McpServerConfig => ({
    command: process.execPath, // 当前的 node，不依赖 PATH
    args: [FAKE_SERVER, ...args],
    ...extra,
});

// 客户端不能往 stdout 写东西（rpc 模式下 stdout 只能有协议数据）：整个测试期间收集 stdout
const stdoutWrite = process.stdout.write.bind(process.stdout);
let stdoutDuringTest = "";
process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutDuringTest += String(chunk);
    return true;
}) as typeof process.stdout.write;

/** 启动一个 client，跑 body，最后一定 close。 */
async function withClient(config: McpServerConfig, body: (client: McpClient, diagnostics: string[]) => Promise<void>): Promise<void> {
    const diagnostics: string[] = [];
    const client = new McpClient("fake", config, { onDiagnostic: (message) => diagnostics.push(message) });
    try {
        await client.start();
        await body(client, diagnostics);
    } finally {
        await client.close();
    }
}

try {
    // 命令不存在：start() reject，报出命令名；进程不崩溃（以前子进程的 error 事件没人监听，Node 直接退出）
    {
        const client = new McpClient("missing", { command: "mini-pi-no-such-command-xyz" });
        await assert.rejects(client.start(), /mini-pi-no-such-command-xyz/);
        await client.close(); // 没启动成功也能安全 close
    }

    // server 启动后立刻退出：start() reject，不会一直等 initialize 的回应
    {
        const client = new McpClient("dies", server({}, ["--exit-on-start"]));
        await assert.rejects(client.start());
        await client.close();
    }

    // 正常流程：listTools、callTool；mcpTool 的名字是 mcp__<server>__<tool>
    await withClient(server(), async (client) => {
        const tools = await client.listTools();
        assert.deepEqual(tools.map((t) => t.name), ["echo", "env", "cwd", "fail", "hang", "crash"]);
        assert.equal(await client.callTool("echo", { text: "hi" }), "echo: hi");
        const echoTool = mcpTool(client, tools[0]!);
        assert.equal(echoTool.name, "mcp__fake__echo");
        assert.equal(await echoTool.execute({ text: "via tool" }, { signal: new AbortController().signal } as never), "echo: via tool");
    });

    // tools/list 分页：每页 4 个，要带上 nextCursor 取完所有页；server 反复返回同一个 cursor 时报错而不是死循环
    await withClient(server({}, ["--page-size", "4"]), async (client) => {
        assert.deepEqual((await client.listTools()).map((t) => t.name), ["echo", "env", "cwd", "fail", "hang", "crash"]);
    });
    await withClient(server({}, ["--repeat-cursor"]), async (client) => {
        await assert.rejects(client.listTools(), /repeated cursor/);
    });

    // 配置的 env 传给子进程，并且保留原来的环境（PATH 等）；cwd 生效
    {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), "mini-pi-mcp-cwd-")));
        try {
            await withClient(server({ env: { MINI_PI_MCP_TEST: "42" }, cwd: dir }), async (client) => {
                assert.equal(await client.callTool("env", { name: "MINI_PI_MCP_TEST" }), "42");
                assert.notEqual(await client.callTool("env", { name: "PATH" }), "<unset>", "不能丢掉原来的环境变量");
                assert.equal(await client.callTool("cwd", {}), dir);
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    // 结果带 isError：callTool 抛错（错误信息是结果文本），executor 会把它变成失败的工具结果
    await withClient(server(), async (client) => {
        await assert.rejects(client.callTool("fail", { text: "boom" }), /failed: boom/);
    });

    // 超时（config.timeout，秒）：server 不回应 → reject；之后的请求不受影响
    await withClient(server({ timeout: 0.2 }), async (client) => {
        const started = Date.now();
        await assert.rejects(client.callTool("hang", {}), /timed? ?out|超时/i);
        assert.ok(Date.now() - started < 2000, "应该在超时后很快返回");
        assert.equal(await client.callTool("echo", { text: "after" }), "echo: after");
    });

    // abort：等待中的请求 reject；之后的请求不受影响
    await withClient(server(), async (client) => {
        const controller = new AbortController();
        const pending = client.callTool("hang", {}, controller.signal);
        controller.abort();
        await assert.rejects(pending);
        assert.equal(await client.callTool("echo", { text: "after abort" }), "echo: after abort");
    });

    // server 中途退出：等待中的请求 reject；通过 onDiagnostic 报告，不直接打印；之后再调用也是 reject 而不是崩溃
    await withClient(server(), async (client, diagnostics) => {
        await assert.rejects(client.callTool("crash", {}));
        assert.ok(diagnostics.some((d) => /exit/i.test(d)), `应该报告 server 退出，实际：${JSON.stringify(diagnostics)}`);
        await assert.rejects(client.callTool("echo", { text: "dead" }));
    });

    // server 关掉了自己的 stdin（进程还活着）：再写入会 EPIPE。调用 reject，宿主不崩溃；报告一次，子进程被结束
    await withClient(server({}, ["--close-stdin-after-list"]), async (client, diagnostics) => {
        await client.listTools();
        await new Promise((resolve) => setTimeout(resolve, 200)); // 等 server 真正关掉输入（否则这次写入可能先进了管道缓冲区）
        // 断开可能由这次调用发现（EPIPE），也可能已经由回应 server 的 ping 发现：两种都必须是“连接断开”，不是“server 退出”
        await assert.rejects(client.callTool("echo", { text: "x" }), /connection to server lost|not connected/);
        await assert.rejects(client.callTool("echo", { text: "again" }), /not connected/);
        assert.equal(diagnostics.filter((d) => d.includes("connection to server lost")).length, 1, JSON.stringify(diagnostics));
        // 断开之后 server 还在发 ping（每 50ms 一个）：不回应、不崩溃
        await new Promise((resolve) => setTimeout(resolve, 200));
    });

    // server 刚崩溃、exit 事件还没处理时紧接着再调用：同样不能因为 EPIPE 崩溃
    for (const delay of [0, 30, 100]) {
        await withClient(server(), async (client) => {
            await assert.rejects(client.callTool("crash", {}));
            await new Promise((resolve) => setTimeout(resolve, delay));
            await assert.rejects(client.callTool("echo", { text: "dead" }));
        });
    }

    // server 在调用期间发来请求（ping），id 恰好和这次调用相同：要回应 ping，不能当成这次调用的结果
    // timeout 设短：回应缺失时 fake server 不给结果，2 秒就失败，不用等默认的 60 秒
    await withClient(server({ timeout: 2 }, ["--ping-during-call"]), async (client, diagnostics) => {
        assert.equal(await client.callTool("echo", { text: "after ping" }), "echo: after ping");
        assert.deepEqual(diagnostics, [], "不该出现 orphan response");
    });

    // server 发来客户端不支持的请求（字符串 id）：回 -32601，fake server 确认后才给结果
    await withClient(server({ timeout: 2 }, ["--unknown-request-during-call"]), async (client) => {
        assert.equal(await client.callTool("echo", { text: "after unknown" }), "echo: after unknown");
    });

    // 关闭过程中 server 发来请求（收到 SIGTERM 时先发 ping 再退出）：连接已断，不回应、不崩溃
    for (let i = 0; i < 3; i++) {
        const client = new McpClient("fake", server({}, ["--ping-on-sigterm"]));
        await client.start();
        await client.close();
    }

    // 启动失败只通过 start() 的 reject 报告，不再经 onDiagnostic 重复报告
    {
        const diagnostics: string[] = [];
        const client = new McpClient("missing", { command: "mini-pi-no-such-command-xyz" }, { onDiagnostic: (m) => diagnostics.push(m) });
        await assert.rejects(client.start());
        await client.close();
        assert.deepEqual(diagnostics, []);
    }

    // close 之后再调用：reject，不崩溃
    {
        const client = new McpClient("fake", server());
        await client.start();
        await client.close();
        await assert.rejects(client.callTool("echo", { text: "closed" }));
    }

    // 请求结束（收到回应 / 超时 / abort）后计时器要被清掉：留下的计时器会让进程在超时到点前退不出去
    assert.ok(!process.getActiveResourcesInfo().includes("Timeout"), "请求结束后不能留下计时器");
    assert.equal(stdoutDuringTest, "", "客户端不能往 stdout 写东西");
} finally {
    process.stdout.write = stdoutWrite;
}

console.log("mcp client smoke ok");
