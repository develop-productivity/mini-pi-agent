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
