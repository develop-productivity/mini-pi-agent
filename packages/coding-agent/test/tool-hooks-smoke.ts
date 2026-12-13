/**
 * 工具 hook 的组合（composeToolHooks）和 session 接入。
 * 规则见 docs/designs/2026-12-08-tool-call-hooks.md 第 4 节：
 * before 按顺序、第一个拦截的生效；after 链式改写；hook 的错误不在这里捕获。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createMockApi } from "@mini-pi/ai";
import { defineTool, type ToolCallInfo } from "@mini-pi/agent";
import {
    composeToolHooks,
    createPermissionGate,
    createSession,
    type ExtensionUI,
    type ToolHookContext,
    type ToolHooks,
} from "../src/index.ts";

const signal = new AbortController().signal;
const call: ToolCallInfo = { toolCallId: "c1", toolName: "echo", args: { text: "hi" } };
const done = { ...call, result: "original", isError: false };

// ---- composeToolHooks：纯函数，直接调用 ----

{
    // 空数组：before 放行，after 原样返回（和不传 hook 的行为一致）
    const composed = composeToolHooks([]);
    assert.equal(await composed.beforeToolCall(call, signal), undefined);
    assert.deepEqual(await composed.afterToolCall(done, signal), { result: "original", isError: false });
    assert.deepEqual(await composed.afterToolCall({ ...done, isError: true }, signal), { result: "original", isError: true });
}

{
    // before：按顺序调用；第一个拦截的生效，后面的不再调用；没有 beforeToolCall 的项跳过；ctx 里是 agent 给的 signal
    const order: string[] = [];
    const contexts: ToolHookContext[] = [];
    const hooks: ToolHooks[] = [
        { afterToolCall: async () => undefined },
        {
            beforeToolCall: async (_call, ctx) => {
                order.push("allow");
                contexts.push(ctx);
                return undefined;
            },
        },
        {
            beforeToolCall: async () => {
                order.push("block");
                return { block: true, reason: "no" };
            },
        },
        {
            beforeToolCall: async () => {
                order.push("never");
                return undefined;
            },
        },
    ];
    assert.deepEqual(await composeToolHooks(hooks).beforeToolCall(call, signal), { block: true, reason: "no" });
    assert.deepEqual(order, ["allow", "block"]);
    assert.equal(contexts[0]?.signal, signal);
}

{
    // before：全部放行 → undefined
    const allow: ToolHooks = { beforeToolCall: async () => undefined };
    assert.equal(await composeToolHooks([allow, allow]).beforeToolCall(call, signal), undefined);
}

{
    // before 抛错：不在这里捕获，由 loop 当成拦截
    const composed = composeToolHooks([
        {
            beforeToolCall: async () => {
                throw new Error("policy crashed");
            },
        },
    ]);
    await assert.rejects(composed.beforeToolCall(call, signal), /policy crashed/);
}

{
    // after：链式。后一个看到前一个改过的结果；返回 undefined 的保持当前值；只返回 isError 的只改 isError
    const seen: Array<{ result: string; isError: boolean }> = [];
    const hooks: ToolHooks[] = [
        { afterToolCall: async ({ result }) => ({ result: result.slice(0, 4) }) },
        {
            afterToolCall: async ({ result, isError }) => {
                seen.push({ result, isError });
                return undefined;
            },
        },
        { beforeToolCall: async () => undefined },
        { afterToolCall: async () => ({ isError: true }) },
        {
            afterToolCall: async ({ result, isError, toolCallId, args }, ctx) => {
                seen.push({ result, isError });
                assert.equal(toolCallId, "c1", "其余字段原样传下去");
                assert.deepEqual(args, { text: "hi" });
                assert.equal(ctx.signal, signal);
                return { result: `[tool] ${result}` };
            },
        },
    ];
    assert.deepEqual(await composeToolHooks(hooks).afterToolCall(done, signal), { result: "[tool] orig", isError: true });
    assert.deepEqual(seen, [
        { result: "orig", isError: false },
        { result: "orig", isError: true },
    ]);
}

{
    // after 抛错：不在这里捕获，由 loop 把结果换成错误
    const composed = composeToolHooks([
        {
            afterToolCall: async () => {
                throw new Error("redaction failed");
            },
        },
    ]);
    await assert.rejects(composed.afterToolCall(done, signal), /redaction failed/);
}

{
    // getUI：每次调用时读当前的 UI；没有 UI 时 ctx 里没有 ui 这个键
    const seen: ToolHookContext[] = [];
    const record: ToolHooks = {
        beforeToolCall: async (_call, ctx) => {
            seen.push(ctx);
            return undefined;
        },
        afterToolCall: async (_call, ctx) => {
            seen.push(ctx);
            return undefined;
        },
    };
    const ui: ExtensionUI = { confirm: async () => true, select: async () => undefined };
    let current: ExtensionUI | undefined;
    const composed = composeToolHooks([record], () => current);
    await composed.beforeToolCall(call, signal);
    current = ui;
    await composed.beforeToolCall(call, signal);
    await composed.afterToolCall(done, signal);
    current = undefined;
    await composed.afterToolCall(done, signal);
    assert.deepEqual(seen.map((ctx) => "ui" in ctx), [false, true, true, false]);
    assert.equal(seen[1]?.ui, ui);
    // 不传 getUI：和以前一样只有 signal
    await composeToolHooks([record]).beforeToolCall(call, signal);
    assert.deepEqual(Object.keys(seen.at(-1) ?? {}), ["signal"]);
}

// ---- 经过 createSession：hook 真的接到了 Agent 上 ----

let executions = 0;
const echoTool = defineTool({
    name: "echo",
    description: "Echo a string",
    parameters: Type.Object({ text: Type.String() }),
    execute: async ({ text }) => {
        executions += 1;
        return `echo: ${text}`;
    },
});

/** 跑一轮“调用 echo → 最终回复”，返回 tool_execution_end 的结果。 */
async function runOnce(
    toolHooks?: ToolHooks[],
    setup?: (session: Awaited<ReturnType<typeof createSession>>["session"]) => void,
): Promise<{ result: string; isError: boolean }> {
    const dir = mkdtempSync(join(tmpdir(), "mini-pi-tool-hooks-"));
    try {
        const api = createMockApi({
            script: [{ text: "", toolCalls: [{ name: "echo", arguments: { text: "hi" } }] }, { text: "done" }],
        });
        const { session } = await createSession({
            model: "mock",
            streamFn: (request) => api.stream(request),
            tools: [echoTool],
            sessionPath: join(dir, "s.jsonl"),
            cwd: dir,
            ...(toolHooks ? { toolHooks } : {}),
        });
        setup?.(session);
        let end: { result: string; isError: boolean } | undefined;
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
    // 不传 hook：工具结果原样保留（session 总会装上组合后的 hook，空数组时不能改动结果）
    assert.deepEqual(await runOnce(), { result: "echo: hi", isError: false });
    assert.deepEqual(await runOnce([]), { result: "echo: hi", isError: false });
}

{
    // 传了 hook：before 拦截时不执行；after 改写结果
    const before = executions;
    const blocked = await runOnce([{ beforeToolCall: async () => ({ block: true, reason: "denied" }) }]);
    assert.equal(executions, before, "被拦截的工具不能执行");
    assert.deepEqual(blocked, { result: "ERROR: Blocked: denied", isError: true });

    const rewritten = await runOnce([{ afterToolCall: async ({ result }) => ({ result: result.toUpperCase() }) }]);
    assert.deepEqual(rewritten, { result: "ECHO: HI", isError: false });
}

{
    // session.bindExtensions：permission gate 经过 session 拿到绑定的 UI；解绑后回到“没有 UI”
    const dangerous = createPermissionGate({ patterns: [/^hi$/] }); // 让 echo 的参数 "hi" 算作危险
    const asBash: ToolHooks = {
        // echo 不是 bash：包一层，把调用伪装成 bash 交给 gate
        beforeToolCall: (c, ctx) => dangerous.beforeToolCall!({ ...c, toolName: "bash", args: { command: c.args.text } }, ctx),
    };
    const prompts: string[] = [];
    const yes: ExtensionUI = {
        confirm: async () => true,
        select: async (title, choices) => {
            prompts.push(title);
            return choices[0]; // 第一项是 Allow once
        },
    };
    const before = executions;
    // 没绑定 UI：拦截
    assert.deepEqual(await runOnce([asBash]), { result: "ERROR: Blocked: dangerous command blocked (no UI to confirm)", isError: true });
    // 绑定了同意的 UI：执行
    assert.deepEqual(await runOnce([asBash], (s) => s.bindExtensions({ ui: yes })), { result: "echo: hi", isError: false });
    assert.deepEqual(prompts, ["Dangerous command: hi"]);
    // 绑定后再解绑：回到拦截
    assert.deepEqual(
        await runOnce([asBash], (s) => {
            s.bindExtensions({ ui: yes });
            s.bindExtensions({ ui: undefined });
        }),
        { result: "ERROR: Blocked: dangerous command blocked (no UI to confirm)", isError: true },
    );
    // 只传别的字段（空对象）不会清掉已绑定的 UI
    assert.deepEqual(
        await runOnce([asBash], (s) => {
            s.bindExtensions({ ui: yes });
            s.bindExtensions({});
        }),
        { result: "echo: hi", isError: false },
    );
    assert.equal(executions, before + 2);
}

console.log("tool hooks smoke ok");
