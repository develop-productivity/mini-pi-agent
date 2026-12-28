/**
 * tui 模式端到端：假终端 + mock 模型。检查屏幕内容、按键、extension 对话框、中止和退出。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createMockApi, type MockOptions } from "@mini-pi/ai";
import { defineTool } from "@mini-pi/agent";
import { createPermissionGate, createQuestionTool, createSession } from "../src/index.ts";
import { runTuiMode } from "../src/host/modes/tui.ts";
import type { HostOptions } from "../src/host/types.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";
import { DiagnosticRouter } from "../src/host/diagnostics.ts";

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, what: string, vt: VirtualTerminal): Promise<void> {
    for (let i = 0; i < 300; i++) {
        if (check()) return;
        await tick();
    }
    assert.fail(`等待超时：${what}\n屏幕：\n${vt.text()}`);
}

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

const echo = defineTool({
    name: "echo",
    description: "Echo",
    parameters: Type.Object({ text: Type.String() }),
    execute: async ({ text }) => `echo: ${text}`,
});
const hang = defineTool({
    name: "hang",
    description: "Waits until aborted",
    parameters: Type.Object({}),
    execute: (_args, ctx) =>
        new Promise<string>((_, reject) => {
            ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
});

const dir = mkdtempSync(join(tmpdir(), "mini-pi-tui-mode-"));
let sessionCount = 0;

/** 建一个 session 并在假终端上跑 tui 模式。 */
async function start(script: NonNullable<MockOptions["script"]>, extra: { toolHooks?: Parameters<typeof createSession>[0]["toolHooks"] } = {}) {
    const api = createMockApi({ script });
    const sessionPath = join(dir, `s${++sessionCount}.jsonl`);
    const { session } = await createSession({
        model: "mock",
        streamFn: (request) => api.stream(request),
        tools: [echo, hang],
        extensionTools: [createQuestionTool()],
        sessionPath,
        cwd: dir,
        ...extra,
    });
    const options: HostOptions = { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath };
    const vt = new VirtualTerminal(60, 20);
    const done = runTuiMode(session, options, vt);
    await tick();
    return { session, vt, done };
}

try {
    {
        // 一轮对话：输入框打字、回车发送；对话记录显示用户的话、工具调用和结果、模型回复；状态栏随状态变化
        const { session, vt, done } = await start([
            { text: "", toolCalls: [{ name: "echo", arguments: { text: "hi" } }] },
            { text: "All done: 中文也可以" },
        ]);
        assert.ok(vt.text().includes("mini-pi · provider=mock"), "标题");
        assert.ok(vt.text().includes("回车发送"), "空闲时的状态栏");
        assert.equal(vt.cursorVisible, true, "输入框显示光标");

        vt.input("hello");
        await waitFor(() => vt.screen().some((line) => line === "› hello"), "输入框显示输入", vt);
        vt.input("\r");
        await waitFor(() => vt.text().includes("All done: 中文也可以"), "模型回复", vt);
        const text = vt.text();
        assert.ok(text.includes("> hello"), "用户的话");
        assert.ok(text.includes('→ echo {"text":"hi"}'), "工具调用");
        assert.ok(text.includes("✓ echo: hi"), "工具结果");
        await waitFor(() => vt.text().includes("回车发送"), "回到空闲", vt);
        assert.ok(vt.screen().some((line) => line === "›"), "发送后输入框清空");

        // 退出：Ctrl+D（输入框为空）→ 恢复终端
        vt.input("\x04");
        await within(done, 2000, "Ctrl+D 退出");
        assert.equal(vt.stopped, true);
        assert.equal(vt.cursorVisible, true);
        await session.dispose();
    }

    {
        // question 对话框：输入框换成选择列表，↓ 回车选第二项；选完换回输入框
        const { session, vt, done } = await start([
            { text: "", toolCalls: [{ name: "question", arguments: { question: "Which database?", options: ["Postgres", "SQLite"] } }] },
            { text: "ok" },
        ]);
        vt.input("pick one\r");
        await waitFor(() => vt.text().includes("Which database?"), "对话框", vt);
        assert.ok(vt.text().includes("❯ Postgres"));
        assert.ok(vt.text().includes("↑↓ 选择"));
        assert.ok(!vt.screen().some((line) => line.startsWith("›")), "对话框打开时不显示输入框");
        vt.input("\r"); // 刚打开的对话框不认 Enter（防止打字时的回车直接选中默认项）
        vt.input("\x1b[B");
        await waitFor(() => vt.text().includes("❯ SQLite"), "↓ 移动选择", vt);
        assert.ok(vt.text().includes("Which database?"), "刚才的 Enter 没有关掉对话框");
        await tick(350); // 过了防误触的时间
        vt.input("\r");
        await waitFor(() => vt.text().includes("✓ User selected: SQLite"), "选择结果交回模型", vt);
        await waitFor(() => vt.screen().some((line) => line.startsWith("›")), "换回输入框", vt);
        assert.ok(!vt.screen().some((line) => line.includes("❯")), "选择列表已关闭");
        await waitFor(() => vt.text().includes("回车发送"), "这一轮结束（运行中 Ctrl+C 是中止）", vt);
        vt.input("\x03"); // Ctrl+C：空闲且输入框为空 → 退出
        await within(done, 2000, "Ctrl+C 退出");
        await session.dispose();
    }

    {
        // 权限确认的 confirm 对话框：Yes / No 两项；Esc 取消 → 拦截
        const { session, vt, done } = await start(
            [{ text: "", toolCalls: [{ name: "echo", arguments: { text: "rm -rf build" } }] }, { text: "ok" }],
            {
                toolHooks: [
                    {
                        // echo 的参数当作 bash 命令交给 gate（只为了在测试里触发 confirm）
                        beforeToolCall: (call, ctx) =>
                            createPermissionGate({ patterns: [/rm -rf/] }).beforeToolCall!({ ...call, toolName: "bash", args: { command: call.args.text } }, ctx),
                    },
                ],
            },
        );
        vt.input("go\r");
        await waitFor(() => vt.text().includes("Allow once"), "权限确认对话框", vt);
        vt.input("\x1b"); // Esc：取消（单独的 ESC 等一小会儿才判定为 Esc 键）
        await waitFor(() => vt.text().includes("✗"), "被拦截", vt);
        assert.ok(vt.text().includes("Blocked"), vt.text());
        await waitFor(() => vt.text().includes("回车发送"), "这一轮结束（运行中 Ctrl+D 不退出）", vt);
        vt.input("\x04");
        await within(done, 2000, "退出#1");
        await session.dispose();
    }

    {
        // 运行中：回车作为 steer；Esc 中止，排队的输入放回输入框
        const { session, vt, done } = await start([{ text: "", toolCalls: [{ name: "hang", arguments: {} }] }, { text: "never" }]);
        vt.input("start\r");
        await waitFor(() => vt.text().includes("→ hang"), "工具开始执行", vt);
        assert.ok(vt.text().includes("Esc 中止"), "运行中的状态栏");
        vt.input("later\r");
        await waitFor(() => vt.text().includes("(已排队"), "steer", vt);
        vt.input("\x1b");
        await waitFor(() => vt.text().includes("(已中止)"), "中止", vt);
        vt.input("\x1b"); // 再按一次 Esc：不重复中止、不重复提示
        await waitFor(() => vt.text().includes("回车发送"), "回到空闲", vt);
        assert.equal(vt.text().split("(已中止)").length - 1, 1, "只提示一次");
        assert.ok(vt.screen().some((line) => line === "› later"), `排队的输入放回输入框：\n${vt.text()}`);
        vt.input("\x03"); // 输入框有内容：Ctrl+C 只清空
        await waitFor(() => vt.screen().some((line) => line === "›"), "Ctrl+C 清空输入框", vt);
        assert.equal(vt.stopped, false);
        vt.input("/exit\r");
        await within(done, 2000, "/exit 退出");
        await session.dispose();
    }

    {
        // confirm 对话框默认选中 No：误按回车不会同意
        const { session, vt, done } = await start([{ text: "", toolCalls: [{ name: "echo", arguments: { text: "x" } }] }, { text: "ok" }], {
            toolHooks: [
                {
                    beforeToolCall: async (_call, ctx) => {
                        const ok = await ctx.ui!.confirm("Run?", "echo x", { signal: ctx.signal });
                        return ok ? undefined : { block: true, reason: "not confirmed" };
                    },
                },
            ],
        });
        vt.input("go\r");
        await waitFor(() => vt.text().includes("Run?: echo x"), "confirm 对话框", vt);
        assert.ok(vt.text().includes("❯ No"), vt.text());
        await tick(350);
        vt.input("\r");
        await waitFor(() => vt.text().includes("not confirmed"), "默认 No → 拦截", vt);
        await waitFor(() => vt.text().includes("回车发送"), "这一轮结束", vt);
        vt.input("\x04");
        await within(done, 2000, "退出#2");
        await session.dispose();
    }

    {
        // 运行中输入 /exit：先中止再退出，不会一直等长时间运行的工具
        const { session, vt, done } = await start([{ text: "", toolCalls: [{ name: "hang", arguments: {} }] }, { text: "never" }]);
        vt.input("go\r");
        await waitFor(() => vt.text().includes("→ hang"), "工具开始执行", vt);
        vt.input("/exit\r");
        await within(done, 2000, "运行中 /exit 退出");
        assert.ok(vt.text().includes("(已中止)"), vt.text());
        assert.equal(vt.stopped, true);
        await session.dispose();
    }

    {
        // 流式回复中途中止：提示另起一行，不接在半截回复后面
        const sessionPath = join(dir, `s${++sessionCount}.jsonl`);
        const { session } = await createSession({
            model: "mock",
            // 吐出一段文字后一直不结束，直到被中止（中止后不给 done：loop 会把这条消息记成 aborted）
            streamFn: async function* (request) {
                yield { type: "start", message: { role: "assistant", content: "" } };
                yield { type: "text_delta", delta: "partial" };
                await new Promise<void>((resolve) => request.signal?.addEventListener("abort", () => resolve(), { once: true }));
            },
            tools: [echo],
            sessionPath,
            cwd: dir,
        });
        const vt = new VirtualTerminal(60, 20);
        const streamDiagnostics = new DiagnosticRouter();
        const done = runTuiMode(session, { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath }, vt, streamDiagnostics);
        vt.input("hi\r");
        await waitFor(() => vt.screen().some((line) => line.startsWith("partial")), "流式输出", vt);
        // 回复输出到一半时来了一条诊断：单独一行，不接在半截回复后面
        streamDiagnostics.write("[mcp:x] server exited");
        await waitFor(() => vt.screen().some((line) => line === "[mcp:x] server exited"), "诊断单独一行", vt);
        vt.input("\x1b");
        await waitFor(() => vt.text().includes("(已中止)"), "中止", vt);
        assert.ok(vt.screen().some((line) => line === "(已中止)"), `提示单独一行：\n${vt.text()}`);
        await waitFor(() => vt.text().includes("回车发送"), "回到空闲", vt);
        vt.input("\x04");
        await within(done, 2000, "退出#3");
        await session.dispose();
    }

    {
        // 输入关闭（stdin 结束）：对话框按取消关闭，等这一轮结束后退出
        const { session, vt, done } = await start([
            { text: "", toolCalls: [{ name: "question", arguments: { question: "Q?", options: ["A", "B"] } }] },
            { text: "after" },
        ]);
        vt.input("go\r");
        await waitFor(() => vt.text().includes("Q?"), "对话框", vt);
        vt.end();
        await within(done, 2000, "输入关闭后退出");
        assert.ok(vt.text().includes("User cancelled the selection"), vt.text());
        assert.equal(vt.stopped, true);
        await session.dispose();
    }

    {
        // 宿主诊断：TUI 运行期间写进对话记录（不直接写终端，否则打乱画面）；退出后改回原来的去向
        const api = createMockApi({ script: [{ text: "x" }] });
        const sessionPath = join(dir, `s${++sessionCount}.jsonl`);
        const { session } = await createSession({ model: "mock", streamFn: (request) => api.stream(request), tools: [echo], sessionPath, cwd: dir });
        const diagnostics = new DiagnosticRouter();
        const outside: string[] = [];
        diagnostics.route((message) => outside.push(message)); // 代替 stderr
        const vt = new VirtualTerminal(60, 20);
        const done = runTuiMode(session, { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath }, vt, diagnostics);
        diagnostics.write("[mcp:amap] server exited unexpectedly (code 1)");
        await waitFor(() => vt.text().includes("[mcp:amap] server exited unexpectedly"), "诊断出现在对话记录里", vt);
        assert.ok(vt.screen().some((line) => line.startsWith("[mcp:amap]")), "诊断单独一行");
        assert.deepEqual(outside, []);
        vt.input("\x04");
        await within(done, 2000, "退出");
        diagnostics.write("after exit");
        assert.deepEqual(outside, ["after exit"], "退出后改回原来的去向");
        await session.dispose();
    }

    {
        // 粘贴被拆成两块、中间隔 100ms（比 ESC 的 30ms 长）：仍是一次粘贴，换行不会变成回车
        const { session, vt, done } = await start([{ text: "ok" }]);
        vt.input("\x1b[200~line1\nli");
        await tick(100);
        vt.input("ne2\x1b[201~");
        await waitFor(() => vt.screen().some((line) => line === "› line1 line2"), "粘贴进输入框", vt);
        assert.ok(!vt.text().includes("> line1"), "没有作为 prompt 发出");
        vt.input("\x15\x04"); // Ctrl+U 清空，Ctrl+D 退出
        await within(done, 2000, "退出");
        await session.dispose();
    }

    {
        // 对话框在用户打字时弹出：打的字存进输入框，回车要先按 ↑↓ 才算（权限确认的第一项就是允许）
        const { session, vt, done } = await start(
            [{ text: "", toolCalls: [{ name: "echo", arguments: { text: "rm -rf build" } }] }, { text: "ok" }],
            {
                toolHooks: [
                    {
                        beforeToolCall: (call, ctx) =>
                            createPermissionGate({ patterns: [/rm -rf/] }).beforeToolCall!({ ...call, toolName: "bash", args: { command: call.args.text } }, ctx),
                    },
                ],
            },
        );
        vt.input("go\r");
        await waitFor(() => vt.text().includes("Allow once"), "权限确认对话框", vt);
        await tick(350);
        vt.input("also chekc"); // 用户没注意到对话框，继续打插话
        vt.input("\x17check x\r"); // Ctrl+W 删掉打错的词（编辑键也交给输入框），再回车
        await tick(50);
        assert.ok(vt.text().includes("Allow once"), "回车没有选中 Allow once");
        assert.ok(vt.text().includes("先按 ↑↓"), "提示先按方向键");
        vt.input("\x1b[B\x1b[B\r"); // 选到 Deny
        await waitFor(() => vt.text().includes("✗"), "被拦截", vt);
        await waitFor(() => vt.text().includes("回车发送"), "这一轮结束", vt);
        assert.ok(vt.screen().some((line) => line === "› also check x"), `打的字还在输入框里：\n${vt.text()}`);
        vt.input("\x15\x04");
        await within(done, 2000, "退出");
        await session.dispose();
    }

    {
        // assistant 的回复按 Markdown 渲染：不出现 ** 和 ```，代码块有语言标签
        const { session, vt, done } = await start([{ text: "**Done**: run `npm test`\n\n```bash\nnpm test\n```\n\n- one\n- two" }]);
        vt.input("go\r");
        await waitFor(() => vt.text().includes("• two"), "Markdown 回复", vt);
        const screen = vt.screen();
        assert.ok(screen.includes("Done: run npm test"), vt.text());
        assert.ok(screen.some((line) => line.startsWith("─ bash ─")));
        assert.ok(screen.includes("  npm test"));
        assert.ok(screen.includes("• one"));
        assert.ok(!vt.text().includes("**") && !vt.text().includes("```"));
        await waitFor(() => vt.text().includes("回车发送"), "这一轮结束", vt);
        vt.input("\x04");
        await within(done, 2000, "退出");
        await session.dispose();
    }

    {
        // 流式：回复分多段到达（代码块的 ``` 被拆开），中途显示"代码还在输出"，最后完整渲染
        const sessionPath = join(dir, `s${++sessionCount}.jsonl`);
        const chunks = ["Here is **co", "de**:\n\n``", "`ts\nconst a = 1;\n", "const b = 2;\n``", "`\n\nDone."];
        let release!: () => void;
        const { session } = await createSession({
            model: "mock",
            streamFn: async function* () {
                yield { type: "start", message: { role: "assistant", content: "" } };
                for (const [i, delta] of chunks.entries()) {
                    yield { type: "text_delta", delta };
                    if (i === 2) await new Promise<void>((resolve) => (release = resolve)); // 停在代码块中间
                }
                yield { type: "done", message: { role: "assistant", content: chunks.join("") }, stopReason: "end_turn" };
            },
            tools: [echo],
            sessionPath,
            cwd: dir,
        });
        const vt = new VirtualTerminal(60, 30);
        const done = runTuiMode(session, { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath }, vt);
        vt.input("go\r");
        await waitFor(() => vt.screen().includes("  const a = 1;"), "代码块写到一半", vt);
        assert.ok(vt.screen().includes("Here is code:") && vt.screen().some((line) => line.startsWith("─ ts ─")));
        release();
        await waitFor(() => vt.screen().includes("Done."), "回复写完", vt);
        assert.ok(vt.screen().includes("  const b = 2;"));
        assert.ok(!vt.text().includes("```") && !vt.text().includes("**"));
        await waitFor(() => vt.text().includes("回车发送"), "这一轮结束", vt);
        vt.input("\x04");
        await within(done, 2000, "退出");
        await session.dispose();
    }

    {
        // 回复以没闭合的代码块结束（模型忘了写结束的 ```）：回复结束后那块代码照常上色
        const vtColors = new VirtualTerminal(60, 20);
        const sessionPath = join(dir, `s${++sessionCount}.jsonl`);
        const api = createMockApi({ script: [{ text: "Code:\n\n```\ndef f(x):\n    return x" }] });
        const { session } = await createSession({ model: "mock", streamFn: (request) => api.stream(request), tools: [echo], sessionPath, cwd: dir });
        const done = runTuiMode(session, { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath }, vtColors);
        vtColors.input("go\r");
        await waitFor(() => vtColors.text().includes("回车发送") && vtColors.text().includes("return x"), "回复结束", vtColors);
        await tick(100);
        // 假终端只记文字；看最后写出的内容里 "def" 前面有没有颜色码
        const written = vtColors.writes.join("");
        assert.match(written, /\x1b\[[0-9;]*m\s*def\b|\x1b\[[0-9;]*mdef\b/, "没闭合的代码块在回复结束后上色");
        vtColors.input("\x04");
        await within(done, 2000, "退出");
        await session.dispose();
    }

    {
        // 窄终端：长回复按宽度折行，内容不丢
        const api = createMockApi({ script: [{ text: "abcdefghijklmnopqrstuvwxyz0123456789" }] });
        const sessionPath = join(dir, `s${++sessionCount}.jsonl`);
        const { session } = await createSession({ model: "mock", streamFn: (request) => api.stream(request), tools: [echo], sessionPath, cwd: dir });
        const vt = new VirtualTerminal(12, 30);
        const done = runTuiMode(session, { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath }, vt);
        vt.input("hi\r");
        await waitFor(() => vt.text().includes("yz012345678"), "折行后的回复", vt);
        assert.ok(vt.screen().every((line) => line.length <= 12));
        vt.input("\x04");
        await within(done, 2000, "退出#4");
        await session.dispose();
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("tui mode smoke ok");
