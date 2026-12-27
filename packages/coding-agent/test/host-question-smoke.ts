/**
 * 宿主装上 question 工具（docs/designs/2026-12-20-question-tool.md「宿主接入」和「测试」）：
 * 经过 resolveHostOptions + createHostSession，检查发给模型的工具列表；rpc 模式下模型调用 question 时输出 extension_ui_request。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMockApi, type MockOptions } from "@mini-pi/ai";
import type { StreamFn } from "@mini-pi/agent";
import type { HostArgs } from "../src/host/args.ts";
import { createHostSession, resolveHostOptions } from "../src/host/bootstrap.ts";
import { runRpcMode } from "../src/host/modes/rpc/rpc-mode.ts";
import { runInteractiveMode } from "../src/host/modes/interactive.ts";

type Line = { type: string; id?: string; [key: string]: unknown };

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等 promise 完成；ms 内没完成就失败（比如模式没收尾等待中的对话框），报错直接指出卡在哪。 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`超时：${what}`)), ms);
    });
    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

async function waitFor<T>(get: () => T | undefined, what: string): Promise<T> {
    for (let i = 0; i < 200; i++) {
        const value = get();
        if (value !== undefined) return value;
        await tick(10);
    }
    assert.fail(`等待超时：${what}`);
}

const dir = mkdtempSync(join(tmpdir(), "mini-pi-host-question-"));
try {
    /** 带脚本的 mock：记下每次请求带的工具名。home 指向临时目录，不读用户的 ~/.mini-pi/mcp.json。 */
    function mockStream(script: NonNullable<MockOptions["script"]>): { streamFn: StreamFn; toolNames: string[][] } {
        const api = createMockApi({ script });
        const toolNames: string[][] = [];
        return {
            toolNames,
            streamFn: (request) => {
                toolNames.push((request.tools ?? []).map((tool) => tool.name));
                return api.stream(request);
            },
        };
    }
    // 每个 host 用自己的 session 文件：默认文件名是毫秒时间戳，同一毫秒建两个 host 会打开同一个文件、接着上一个的历史，
    // 而 mock 按历史里的 assistant 轮数选脚本步骤，就会跳过工具调用（CI 上偶发失败过）
    let sessionCount = 0;
    const hostOptions = (args: HostArgs) =>
        resolveHostOptions({ ...args, session: join(dir, `s${++sessionCount}.jsonl`) }, { PROVIDER: "mock" }, dir, dir);

    // 工具列表：interactive（默认）和 rpc 发给模型的工具里有 question，print 没有；内置工具都还在
    const cases: [HostArgs, boolean][] = [
        [{}, true],
        [{ mode: "rpc" }, true],
        [{ mode: "print", messages: ["hi"] }, false],
    ];
    for (const [args, expected] of cases) {
        const { streamFn, toolNames } = mockStream([{ text: "done" }]);
        const host = await createHostSession(hostOptions(args), { streamFn });
        try {
            await host.session.prompt("hello");
        } finally {
            await host.dispose();
        }
        const names = toolNames[0] ?? [];
        assert.equal(names.includes("question"), expected, `${JSON.stringify(args)}: ${names.join(",")}`);
        assert.ok(names.includes("bash") && names.includes("read_file"), `内置工具应该都在：${names.join(",")}`);
    }

    // rpc：模型调用 question → 输出 extension_ui_request（select，不带 timeout）→ 回答后模型收到选中的结果
    {
        const { streamFn } = mockStream([
            { text: "", toolCalls: [{ name: "question", arguments: { question: "Which database?", options: ["Postgres", "SQLite"] } }] },
            { text: "done" },
        ]);
        const host = await createHostSession(hostOptions({ mode: "rpc" }), { streamFn });
        const input = new PassThrough();
        const output = new PassThrough();
        const lines: Line[] = [];
        let buffer = "";
        output.on("data", (chunk) => {
            buffer += String(chunk);
            let index: number;
            while ((index = buffer.indexOf("\n")) >= 0) {
                lines.push(JSON.parse(buffer.slice(0, index)) as Line);
                buffer = buffer.slice(index + 1);
            }
        });
        try {
            const done = runRpcMode(host.session, { input, output });
            input.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "go" })}\n`);
            const request = await waitFor(() => lines.find((l) => l.type === "extension_ui_request"), "extension_ui_request");
            assert.deepEqual({ ...request, id: "x" }, {
                type: "extension_ui_request",
                id: "x",
                method: "select",
                title: "Which database?",
                choices: ["Postgres", "SQLite"],
            });
            input.write(`${JSON.stringify({ type: "extension_ui_response", id: request.id, value: "SQLite" })}\n`);
            const end = await waitFor(() => lines.find((l) => l.type === "tool_execution_end"), "tool_execution_end");
            assert.equal(end.toolName, "question");
            assert.equal(end.result, "User selected: SQLite");
            assert.equal(end.isError, false);
            await waitFor(() => lines.find((l) => l.type === "agent_end"), "agent_end");
            input.end();
            await within(done, 5000, "rpc 模式在输入关闭后结束");
        } finally {
            await host.dispose();
        }
    }

    // 输入关闭后（管道读完、调用方关掉 stdin）：解绑 UI，question 按"没有 UI"抛出，不能说成"用户取消"
    const questionCall = [
        { text: "", toolCalls: [{ name: "question", arguments: { question: "Which database?", options: ["Postgres", "SQLite"] } }] },
        { text: "done" },
    ];
    for (const mode of ["rpc", "interactive"] as const) {
        const { streamFn } = mockStream(questionCall);
        const options = hostOptions(mode === "rpc" ? { mode: "rpc" } : {});
        const host = await createHostSession(options, { streamFn });
        const ends: { result: string; isError: boolean }[] = [];
        host.session.subscribe((event) => {
            if (event.type === "tool_execution_end") ends.push({ result: event.result, isError: event.isError });
        });
        const input = new PassThrough();
        const output = new PassThrough();
        output.resume(); // 不检查输出，只是别让它堵住
        try {
            const done = mode === "rpc"
                ? runRpcMode(host.session, { input, output })
                : runInteractiveMode(host.session, options, { input, output });
            // 一行输入后马上关闭：这一轮还在跑，模型调用 question 时已经没人能回答
            input.end(mode === "rpc" ? `${JSON.stringify({ id: "p1", type: "prompt", message: "go" })}\n` : "go\n");
            await within(done, 5000, `${mode} 模式在输入关闭后结束`);
        } finally {
            await host.dispose();
        }
        assert.equal(ends.length, 1, mode);
        assert.equal(ends[0]?.isError, true, mode);
        assert.match(ends[0]?.result ?? "", /^ERROR: No UI available/, mode);
    }

    // 输入关闭后，权限确认插件也按"没有 UI"拦截危险命令（解绑和 gate 用的是同一个 bindings）
    for (const mode of ["rpc", "interactive"] as const) {
        const { streamFn } = mockStream([{ text: "", toolCalls: [{ name: "bash", arguments: { command: "rm -rf build" } }] }, { text: "done" }]);
        const options = hostOptions(mode === "rpc" ? { mode: "rpc", confirmDangerous: true } : { confirmDangerous: true });
        const host = await createHostSession(options, { streamFn });
        const ends: { result: string; isError: boolean }[] = [];
        host.session.subscribe((event) => {
            if (event.type === "tool_execution_end") ends.push({ result: event.result, isError: event.isError });
        });
        const input = new PassThrough();
        const output = new PassThrough();
        output.resume();
        try {
            const done = mode === "rpc"
                ? runRpcMode(host.session, { input, output })
                : runInteractiveMode(host.session, options, { input, output });
            input.end(mode === "rpc" ? `${JSON.stringify({ id: "p1", type: "prompt", message: "go" })}\n` : "go\n");
            await within(done, 5000, `${mode} 模式在输入关闭后结束`);
        } finally {
            await host.dispose();
        }
        assert.equal(ends.length, 1, mode);
        assert.equal(ends[0]?.isError, true, mode);
        assert.match(ends[0]?.result ?? "", /no UI to confirm/, mode);
    }

    // 关闭那一刻正在等的 question 对话框：工具已经拿到 UI，仍按取消返回（设计失败表"输入已关闭"一行的限制）
    {
        const { streamFn } = mockStream(questionCall);
        const host = await createHostSession(hostOptions({ mode: "rpc" }), { streamFn });
        const input = new PassThrough();
        const output = new PassThrough();
        const lines: Line[] = [];
        let buffer = "";
        output.on("data", (chunk) => {
            buffer += String(chunk);
            let index: number;
            while ((index = buffer.indexOf("\n")) >= 0) {
                lines.push(JSON.parse(buffer.slice(0, index)) as Line);
                buffer = buffer.slice(index + 1);
            }
        });
        try {
            const done = runRpcMode(host.session, { input, output });
            input.write(`${JSON.stringify({ id: "p1", type: "prompt", message: "go" })}\n`);
            await waitFor(() => lines.find((l) => l.type === "extension_ui_request"), "extension_ui_request");
            input.end(); // 对话框弹出后、回答之前关闭输入
            await within(done, 5000, "rpc 模式在输入关闭后结束");
            const end = lines.find((l) => l.type === "tool_execution_end");
            assert.equal(end?.result, "User cancelled the selection");
            assert.equal(end?.isError, false);
        } finally {
            await host.dispose();
        }
    }

    // interactive 同样：对话框（编号列表）显示后、回答之前关闭输入 → question 按取消返回
    {
        const { streamFn } = mockStream(questionCall);
        const options = hostOptions({});
        const host = await createHostSession(options, { streamFn });
        const ends: { result: string; isError: boolean }[] = [];
        host.session.subscribe((event) => {
            if (event.type === "tool_execution_end") ends.push({ result: event.result, isError: event.isError });
        });
        const input = new PassThrough();
        const output = new PassThrough();
        let text = "";
        output.on("data", (chunk) => {
            text += String(chunk);
        });
        try {
            const done = runInteractiveMode(host.session, options, { input, output });
            input.write("go\n");
            await waitFor(() => (text.includes("1) Postgres") ? true : undefined), "interactive 显示 question 的选项");
            input.end();
            await within(done, 5000, "interactive 模式在输入关闭后结束");
        } finally {
            await host.dispose();
        }
        assert.deepEqual(ends, [{ result: "User cancelled the selection", isError: false }]);
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("host question smoke ok");
