/**
 * interactive 模式给 extension 的对话框（ExtensionUI.confirm / select），以及 print 模式没有 UI 时的拦截。
 * 设计见 docs/designs/2026-12-12-permission-gate.md 第 4 节。
 *
 * 做法：用内存流代替终端；装一个 before hook，在工具调用前按当前场景调用 ctx.ui，记下返回值。
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Type } from "typebox";
import { createMockApi } from "@mini-pi/ai";
import { defineTool } from "@mini-pi/agent";
import { createBuiltinTools, createPermissionGate, type AgentSessionEvent, type ToolHookContext } from "../src/index.ts";
import { createCodingAgentSession } from "../src/runtime/coding-agent-session.ts";
import { runInteractiveMode } from "../src/host/modes/interactive.ts";
import { runPrintMode } from "../src/host/modes/print.ts";

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等 promise 完成；ms 内没完成就失败。结束后清掉计时器，不让进程多等。 */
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

/** 轮询直到条件成立；超时就失败，避免测试卡死。 */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 100; i++) {
        if (condition()) return;
        await tick(10);
    }
    assert.fail(`等待超时：${what}`);
}

// ---- interactive：confirm / select ----

{
    const dir = mkdtempSync(join(tmpdir(), "mini-pi-dialog-"));
    try {
        let executions = 0;
        const echo = defineTool({
            name: "echo",
            description: "Echo a string",
            parameters: Type.Object({ text: Type.String() }),
            execute: async ({ text }) => {
                executions += 1;
                return `echo: ${text}`;
            },
        });
        // 每一轮：调用一次 echo，再给最终回复。mock 按已有的 assistant 轮数取步骤，所以重复多份
        const round = [{ text: "", toolCalls: [{ name: "echo", arguments: { text: "hi" } }] }, { text: "done" }];
        const api = createMockApi({ script: Array.from({ length: 30 }, () => round).flat() });

        // 当前场景：hook 被调用时执行它，返回值记进 results
        let scenario: (ctx: ToolHookContext) => Promise<unknown> = async () => undefined;
        const results: unknown[] = [];
        const session = await createCodingAgentSession(
            { streamFn: (request) => api.stream(request), tools: [echo], initialState: { model: "mock" } },
            {
                sessionPath: join(dir, "s.jsonl"),
                cwd: dir,
                toolHooks: [
                    {
                        beforeToolCall: async (_call, ctx) => {
                            results.push(await scenario(ctx));
                            return undefined;
                        },
                    },
                ],
            },
        );

        const input = new PassThrough();
        const output = new PassThrough();
        let printed = "";
        output.on("data", (chunk) => (printed += String(chunk)));
        const done = runInteractiveMode(session, { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath: join(dir, "s.jsonl") }, { input, output });

        let turnsEnded = 0;
        session.subscribe((event: AgentSessionEvent) => {
            if (event.type === "agent_end") turnsEnded += 1;
        });

        /** 发一轮 prompt，等对话框出现（输出里出现 marker），回答 answer，等这一轮结束；返回这一轮里 hook 记下的结果。 */
        async function runDialog(marker: string, answer: string | undefined): Promise<unknown> {
            const before = { results: results.length, turns: turnsEnded, printed: printed.length };
            input.write("go\n");
            await waitFor(() => printed.slice(before.printed).includes(marker), `对话框 ${marker}`);
            if (answer !== undefined) input.write(`${answer}\n`);
            await waitFor(() => turnsEnded > before.turns, "这一轮结束");
            await tick();
            assert.equal(results.length, before.results + 1);
            return results.at(-1);
        }

        const choices = ["Allow once", "Always allow (this session)", "Deny"];
        const ask = (ctx: ToolHookContext, timeout?: number) =>
            ctx.ui!.select("Pick one", choices, { signal: ctx.signal, ...(timeout !== undefined ? { timeout } : {}) });

        // 启动时已经绑定了 UI
        scenario = async (ctx) => "ui" in ctx;
        assert.equal(await runDialog("", undefined), true, "interactive 启动时应 bindExtensions({ ui })");

        // select：问题经输出打印（编号列表），回答编号 → 返回对应的选项字符串
        scenario = (ctx) => ask(ctx);
        assert.equal(await runDialog("输入编号", "2"), "Always allow (this session)");
        assert.match(printed, /Pick one\n1\) Allow once\n2\) Always allow \(this session\)\n3\) Deny\n输入编号，回车取消/);
        // 无效编号、0、小数、超出范围、直接回车 → undefined
        for (const answer of ["abc", "0", "1.5", "4", ""]) {
            assert.equal(await runDialog("输入编号", answer), undefined, `回答 ${JSON.stringify(answer)}`);
        }
        // 编号两边的空格不影响
        assert.equal(await runDialog("输入编号", "  3 "), "Deny");

        // confirm：y / yes（不分大小写）为 true，其余为 false
        scenario = (ctx) => ctx.ui!.confirm("Delete", "file.txt", { signal: ctx.signal });
        assert.equal(await runDialog("[y/N]", "Y"), true);
        assert.equal(await runDialog("[y/N]", "yes"), true);
        assert.equal(await runDialog("[y/N]", "n"), false);
        assert.equal(await runDialog("[y/N]", ""), false);
        assert.match(printed, /Delete: file\.txt \[y\/N\]/);

        // 回答不会被当成 steer 排队；回答之后下一行恢复正常处理
        assert.deepEqual(session.clearQueue(), { steering: [], followUp: [] }, "对话框的回答不能进 steer 队列");

        // 超时：没人回答 → undefined，打印“(已超时)”
        scenario = (ctx) => ask(ctx, 30);
        assert.equal(await runDialog("(已超时)", undefined), undefined);

        // 设了超时但及时回答：计时器要被清掉，之后不能再冒出“(已超时)”
        scenario = (ctx) => ask(ctx, 100);
        const printedBefore = printed.length;
        assert.equal(await runDialog("输入编号", "1"), "Allow once");
        await tick(150);
        assert.ok(!printed.slice(printedBefore).includes("(已超时)"), "回答后计时器应被清掉");

        // abort（Ctrl+C 调的就是 session.abort）：→ undefined，打印“(已取消)”，被拦下的工具不执行
        scenario = (ctx) => ask(ctx);
        {
            const before = { results: results.length, turns: turnsEnded, executions, printed: printed.length };
            input.write("go\n");
            await waitFor(() => printed.slice(before.printed).includes("输入编号"), "对话框出现");
            session.abort();
            await waitFor(() => turnsEnded > before.turns, "中止的这一轮结束");
            await tick();
            assert.equal(results.at(-1), undefined);
            assert.equal(results.length, before.results + 1);
            assert.equal(executions, before.executions, "中止后工具不执行");
            assert.match(printed, /\(已取消\)/);
            // abort 之后的下一行不能被当成对话框的回答（pendingDialog 已清掉）：正常作为新的一轮发出。
            // 中止的那一轮只走了 mock 的一半（工具调用），所以这一轮拿到的是“done”，不会再弹对话框
            const turns = turnsEnded;
            input.write("next\n");
            await waitFor(() => turnsEnded > turns, "abort 之后的新一轮结束");
            await tick();
            assert.equal(results.length, before.results + 1, "这一行不该交给对话框");
        }

        // 输入关闭（stdin 结束）时对话框还在等：按取消返回；同一轮里之后再弹的对话框也直接取消（不 reject、不再打印问题），
        // 模式能正常退出而不是卡住
        scenario = async (ctx) => [await ask(ctx), await ask(ctx, 30)];
        {
            const before = { results: results.length, printed: printed.length };
            input.write("go\n");
            await waitFor(() => printed.slice(before.printed).includes("输入编号"), "对话框出现");
            const printedAtClose = printed.length;
            input.end();
            await within(done, 2000, "输入关闭后 interactive 应该退出");
            assert.equal(results.length, before.results + 1, "ask 不能 reject（否则 hook 抛错，没有结果）");
            assert.deepEqual(results.at(-1), [undefined, undefined]);
            await tick(60);
            assert.ok(!printed.slice(printedAtClose).includes("输入编号"), "输入关闭后不再打印问题");
            assert.ok(!printed.slice(printedAtClose).includes("(已超时)"), "没发出的对话框不能留下计时器");
        }
        await session.dispose();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

// ---- print 模式：不绑定 UI；装了权限确认时危险命令被拦截，真实的 bash 不执行 ----

{
    const dir = mkdtempSync(join(tmpdir(), "mini-pi-print-gate-"));
    try {
        mkdirSync(join(dir, "victim"));
        const api = createMockApi({
            script: [{ text: "", toolCalls: [{ name: "bash", arguments: { command: "rm -rf victim" } }] }, { text: "done" }],
        });
        const session = await createCodingAgentSession(
            { streamFn: (request) => api.stream(request), tools: createBuiltinTools({ cwd: dir }), initialState: { model: "mock" } },
            { sessionPath: join(dir, "s.jsonl"), cwd: dir, toolHooks: [createPermissionGate()] },
        );
        let toolResult: string | undefined;
        session.subscribe((event) => {
            if (event.type === "tool_execution_end") toolResult = event.result;
        });
        // runPrintMode 把最终回复写到 stdout：测试期间先收起来，不污染 smoke 的输出
        const write = process.stdout.write.bind(process.stdout);
        let stdout = "";
        process.stdout.write = ((chunk: string | Uint8Array) => {
            stdout += String(chunk);
            return true;
        }) as typeof process.stdout.write;
        let code: number;
        try {
            code = await runPrintMode(session, { messages: ["clean up"], format: "text" });
        } finally {
            process.stdout.write = write;
        }
        assert.equal(code, 0);
        assert.equal(stdout, "done");
        assert.equal(toolResult, "ERROR: Blocked: dangerous command blocked (no UI to confirm)");
        assert.ok(existsSync(join(dir, "victim")), "被拦截的 rm -rf 不能真的执行");
        await session.dispose();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

console.log("interactive dialog smoke ok");
