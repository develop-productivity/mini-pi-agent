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
import { spawnSync } from "node:child_process";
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

    // ---- 协议版本：先发 server/discover，失败再退回 2025-03-26 的 initialize（设计见 docs/designs/2026-12-16-mcp-protocol-2026-07-28.md）----

    // 只支持新版的 server：不握手；每个请求都要带 _meta，缺了 server 会回 -32602，所以能调用成功就说明带上了
    await withClient(server({}, ["--supported", "2026-07-28"]), async (client) => {
        assert.equal((await client.listTools()).length, 6);
        assert.equal(await client.callTool("echo", { text: "modern" }), "echo: modern");
        // clientInfo 是建议带的键（server 不拒绝缺它的请求），所以单独检查它确实带上了
        assert.equal(await client.callTool("client-info", {}), "mini-pi");
    });

    // 失败表第 4 行：旧版 server 不认识 server/discover（回 -32601）→ 退回旧版。前面所有用默认 fake server 的测试走的都是这条路

    // 第 2 行：-32022，supported 里有 2025-03-26 → 退回旧版。
    // 退回后请求不能再带 _meta：这个 server 收到带 2026-07-28 的 _meta 会回 -32022，所以调用成功就说明没带。
    // 注意：第 2 行和第 4 行结果相同，这个用例分不出 -32022 分支；能区分的是下面第 3 行的用例
    await withClient(server({}, ["--supported", "2026-06-01,2025-03-26"]), async (client) => {
        assert.equal(await client.callTool("echo", { text: "fallback" }), "echo: fallback");
    });
    // supported 里只有别的旧版版本（规范的例子是 2025-11-25）也退回旧版：initialize 请求 2025-03-26，server 回 2025-11-25，按它通信
    await withClient(server({}, ["--supported", "2026-06-01,2025-11-25"]), async (client) => {
        assert.equal(await client.callTool("echo", { text: "other legacy" }), "echo: other legacy");
    });

    // 第 3 行：-32022，supported 里没有认识的版本 → start() reject，信息里列出 server 支持的版本
    {
        const client = new McpClient("fake", server({}, ["--supported", "2026-06-01"]));
        await assert.rejects(client.start(), /2026-06-01/);
        await client.close();
    }

    // 第 3 行的变体：-32022 的 data.supported 不是数组或缺失 → 仍然 reject（不退回旧版），信息带 server 名
    for (const data of ['{"supported":"2025-03-26"}', "{}", "none"]) {
        const client = new McpClient("fake", server({}, ["--discover-error-data", data]));
        await assert.rejects(client.start(), /\[mcp:fake\].*supported=none/);
        await client.close();
    }

    // 第 1 行：discover 成功但没有 2026-07-28：有我们接受的旧版版本就退回旧版，都没有就 reject
    for (const version of ["2025-03-26", "2025-11-25"]) {
        await withClient(server({}, ["--discover-versions", version]), async (client) => {
            assert.equal(await client.callTool("echo", { text: "listed legacy" }), "echo: listed legacy");
        });
    }
    {
        const client = new McpClient("fake", server({}, ["--discover-versions", "2024-01-01"]));
        await assert.rejects(client.start(), /2024-01-01/);
        await client.close();
    }

    // 回的不是 DiscoverResult（不规范的旧版 server 对未知方法也回成功）→ 当作旧版
    for (const raw of ["{}", "null"]) {
        await withClient(server({}, ["--discover-result", raw]), async (client) => {
            assert.equal(await client.callTool("echo", { text: "odd discover" }), "echo: odd discover");
        });
    }

    // 第 5 行：discover 不回应 → 超时后当作旧版。探测超时是 min(5 秒, config.timeout)：timeout 设 1 秒，约 1 秒后就退回
    {
        const started = Date.now();
        await withClient(server({ timeout: 1 }, ["--hang-on-discover"]), async (client) => {
            assert.equal(await client.callTool("echo", { text: "after hang" }), "echo: after hang");
        });
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 900 && elapsed < 3000, `探测超时应该约 1 秒，实际 ${elapsed}ms`);
    }
    // config.timeout 比 5 秒长时，探测只等 5 秒（默认 60 秒：不回应 discover 的旧 server 不能让启动白等 60 秒）
    {
        const started = Date.now();
        await withClient(server({ timeout: 10 }, ["--hang-on-discover"]), async (client) => {
            assert.equal(await client.callTool("echo", { text: "after 5s" }), "echo: after 5s");
        });
        const elapsed = Date.now() - started;
        assert.ok(elapsed >= 4900 && elapsed < 8000, `探测超时应该约 5 秒，实际 ${elapsed}ms`);
    }

    // 第 6 行：discover 期间 server 退出 → reject，报的是退出原因；不能再去发 initialize（会被当成"旧版握手失败"）
    {
        const client = new McpClient("fake", server({}, ["--exit-on-discover"]));
        await assert.rejects(client.start(), /exited/);
        await client.close();
    }

    // 第 8 行：initialize 回的版本不在接受列表里 → reject，信息里写出 server 回的版本
    {
        const client = new McpClient("fake", server({}, ["--initialize-version", "2023-01-01"]));
        await assert.rejects(client.start(), /2023-01-01/);
        await client.close();
    }
    // 第 7 行：退回旧版后 initialize 也超时 → reject，信息里写出是 initialize
    {
        const client = new McpClient("fake", server({ timeout: 1 }, ["--hang-on-initialize"]));
        await assert.rejects(client.start(), /initialize timed out/);
        await client.close();
    }

    // 用老 SDK 的 server 回 2024-11-05：在接受列表里，能连上
    await withClient(server({}, ["--initialize-version", "2024-11-05"]), async (client) => {
        assert.equal(await client.callTool("echo", { text: "old sdk" }), "echo: old sdk");
    });

    // resultType 不是 complete（如 MRTR 的 input_required）→ 报错；旧版结果没有 resultType，当作 complete（前面的旧版测试）
    await withClient(server({}, ["--supported", "2026-07-28", "--incomplete", "tools/list"]), async (client) => {
        await assert.rejects(client.listTools(), /tools\/list/);
    });
    await withClient(server({}, ["--supported", "2026-07-28", "--incomplete", "tools/call"]), async (client) => {
        await assert.rejects(client.callTool("echo", { text: "x" }), /tools\/call/);
    });

    // 请求结束（收到回应 / 超时 / abort）后计时器要被清掉：留下的计时器会让进程在超时到点前退不出去
    assert.ok(!process.getActiveResourcesInfo().includes("Timeout"), "请求结束后不能留下计时器");
    assert.equal(stdoutDuringTest, "", "客户端不能往 stdout 写东西");
} finally {
    process.stdout.write = stdoutWrite;
}

// stderr 选项：默认 inherit（server 的 stderr 直接出现在终端）；ignore（tui 模式）时丢掉。用子进程收集它的 stderr 来检查
{
    const child = fileURLToPath(new URL("./fixtures/mcp-stderr-child.ts", import.meta.url));
    const run = (mode: string) => spawnSync(process.execPath, ["--import", "tsx", child, mode], { encoding: "utf8", timeout: 30_000 });
    const inherit = run("inherit");
    assert.equal(inherit.status, 0, inherit.stderr);
    assert.ok(inherit.stderr.includes("fake server noise on stderr"), "inherit：server 的 stderr 照常显示");
    const ignore = run("ignore");
    assert.equal(ignore.status, 0, ignore.stderr);
    assert.ok(!ignore.stderr.includes("fake server noise"), `ignore：server 的 stderr 被丢掉，实际：${ignore.stderr}`);
}

console.log("mcp client smoke ok");
