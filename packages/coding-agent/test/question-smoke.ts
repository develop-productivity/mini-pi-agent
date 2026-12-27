/**
 * question 工具：失败表的每一行（docs/designs/2026-12-20-question-tool.md）。
 * 用假的 ExtensionUI，不需要真人。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockApi } from "@mini-pi/ai";
import { createQuestionTool, createSession, type DialogOptions, type ExtensionUI } from "../src/index.ts";

const args = { question: "Which database?", options: ["Postgres", "SQLite"] };

/** 假 UI：记下 select 收到的参数，返回 answer() 的结果。 */
function fakeUI(answer: (signal: AbortSignal) => string | undefined) {
    const calls: { title: string; choices: readonly string[]; options: DialogOptions }[] = [];
    const ui: ExtensionUI = {
        confirm: async () => true,
        select: async (title, choices, options) => {
            calls.push({ title, choices, options });
            return answer(options.signal);
        },
    };
    return { ui, calls };
}

const tool = createQuestionTool();

// ---- 直接调用 execute ----

{
    // 工具的样子：名字、参数里有 question 和 options
    assert.equal(tool.name, "question");
    assert.deepEqual(Object.keys((tool.parameters as { properties: object }).properties), ["question", "options"]);
}

{
    // 用户选中一项：返回选中的结果；select 收到模型给的问题、选项和 signal，不传 timeout
    const { ui, calls } = fakeUI(() => "SQLite");
    const signal = new AbortController().signal;
    assert.equal(await tool.execute(args, { signal, ui }), "User selected: SQLite");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.title, "Which database?");
    assert.deepEqual(calls[0]?.choices, ["Postgres", "SQLite"]);
    assert.equal(calls[0]?.options.signal, signal);
    assert.equal("timeout" in calls[0]!.options, false);
}

{
    // 用户取消（select 返回 undefined，signal 没有 abort）：返回普通内容，不算错误
    const { ui } = fakeUI(() => undefined);
    assert.equal(await tool.execute(args, { signal: new AbortController().signal, ui }), "User cancelled the selection");
}

{
    // 没有 UI（print 模式）：抛出，告诉模型改在回复里问
    await assert.rejects(tool.execute(args, { signal: new AbortController().signal }), /No UI available.*ask the user in your reply/);
}

{
    // abort：对话框等待中被中止，select 返回 undefined → 抛出 Operation aborted（不能当成"用户取消"）
    const controller = new AbortController();
    const { ui } = fakeUI(() => {
        controller.abort();
        return undefined;
    });
    await assert.rejects(tool.execute(args, { signal: controller.signal, ui }), /^Error: Operation aborted$/);
}

// ---- 经过 createSession：参数校验和 executor 的转换 ----

type ToolEnd = { result: string; isError: boolean };

/** 模型调用一次 question（参数 toolArgs），返回 tool_execution_end 的结果。 */
type Session = Awaited<ReturnType<typeof createSession>>["session"];

/** ui 可以是函数：拿到 session 再造 UI（比如在对话框里 abort 这一轮）。 */
async function runOnce(toolArgs: Record<string, unknown>, ui?: ExtensionUI | ((session: Session) => ExtensionUI)): Promise<ToolEnd> {
    const dir = mkdtempSync(join(tmpdir(), "mini-pi-question-"));
    try {
        const api = createMockApi({
            script: [{ text: "", toolCalls: [{ name: "question", arguments: toolArgs }] }, { text: "done" }],
        });
        const { session } = await createSession({
            model: "mock",
            streamFn: (request) => api.stream(request),
            tools: [],
            extensionTools: [createQuestionTool()],
            sessionPath: join(dir, "s.jsonl"),
            cwd: dir,
        });
        if (ui) session.bindExtensions({ ui: typeof ui === "function" ? ui(session) : ui });
        let end: ToolEnd | undefined;
        session.subscribe((event) => {
            if (event.type === "tool_execution_end") end = { result: event.result, isError: event.isError };
        });
        await session.prompt("hello");
        await session.dispose();
        assert.ok(end, "应该有 tool_execution_end");
        return end;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

{
    // 完整流程：绑定 UI 后模型调用 question，结果交回模型
    const { ui } = fakeUI(() => "Postgres");
    assert.deepEqual(await runOnce(args, ui), { result: "User selected: Postgres", isError: false });
}

{
    // 没有绑定 UI：工具失败（executor 加上 ERROR: 前缀，isError）
    const end = await runOnce(args);
    assert.equal(end.isError, true);
    assert.match(end.result, /^ERROR: No UI available/);
}

{
    // 选项是空数组：参数校验拒绝，select 不会被调用
    const { ui, calls } = fakeUI(() => "x");
    const end = await runOnce({ question: "Pick?", options: [] }, ui);
    assert.equal(end.isError, true);
    assert.equal(calls.length, 0);
}

{
    // abort 经过 session：对话框等待中用户按 Ctrl+C（session.abort）→ 结果是 ERROR: Operation aborted，isError
    const end = await runOnce(args, (session) => ({
        confirm: async () => false,
        select: async () => {
            session.abort();
            return undefined;
        },
    }));
    assert.deepEqual(end, { result: "ERROR: Operation aborted", isError: true });
}

console.log("question smoke ok");
