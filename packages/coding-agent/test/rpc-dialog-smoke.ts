/**
 * rpc 模式给 extension 的对话框：extension_ui_request / extension_ui_response。
 * 设计见 docs/designs/2026-12-12-permission-gate.md 第 4 节。
 *
 * 做法：用内存流代替 stdin / stdout；装一个 before hook，在工具调用前按当前场景调用 ctx.ui，记下返回值。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { Type } from "typebox";
import { createMockApi } from "@mini-pi/ai";
import { defineTool } from "@mini-pi/agent";
import type { ToolHookContext } from "../src/index.ts";
import { createCodingAgentSession } from "../src/runtime/coding-agent-session.ts";
import { runRpcMode } from "../src/host/modes/rpc/rpc-mode.ts";

type Line = { type: string; id?: string; [key: string]: unknown };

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
async function waitFor<T>(get: () => T | undefined, what: string): Promise<T> {
    for (let i = 0; i < 100; i++) {
        const value = get();
        if (value !== undefined) return value;
        await tick(10);
    }
    assert.fail(`等待超时：${what}`);
}

const dir = mkdtempSync(join(tmpdir(), "mini-pi-rpc-dialog-"));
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

    let scenario: (ctx: ToolHookContext) => Promise<unknown> = async () => undefined;
    const results: unknown[] = [];
    const sessionPath = join(dir, "s.jsonl");
    const session = await createCodingAgentSession(
        { streamFn: (request) => api.stream(request), tools: [echo], initialState: { model: "mock" } },
        {
            sessionPath,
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
    const lines: Line[] = [];
    let buffer = "";
    output.on("data", (chunk) => {
        buffer += String(chunk);
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
            lines.push(JSON.parse(buffer.slice(0, index)) as Line); // 每一行都必须是 JSON：stdout 只能有协议数据
            buffer = buffer.slice(index + 1);
        }
    });
    const done = runRpcMode(session, { input, output });
    const send = (value: object) => input.write(`${JSON.stringify(value)}\n`);

    let promptId = 0;
    /** 发一轮 prompt，等对话框请求出现，返回请求和“等这一轮结束、取 hook 结果”的函数。 */
    async function startDialog(): Promise<{ request: Line; finished: () => Promise<unknown> }> {
        const from = lines.length;
        const before = results.length;
        const id = `p${++promptId}`;
        send({ id, type: "prompt", message: "go" });
        const request = await waitFor(() => lines.slice(from).find((l) => l.type === "extension_ui_request"), "extension_ui_request");
        return {
            request,
            finished: async () => {
                await waitFor(() => lines.slice(from).find((l) => l.type === "agent_end"), "agent_end");
                await tick(); // agent_end 时 prompt 还没返回：等 rpc 清掉 running，再发下一轮
                assert.equal(results.length, before + 1);
                return results.at(-1);
            },
        };
    }

    const choices = ["Allow once", "Always allow (this session)", "Deny"];
    const select = (ctx: ToolHookContext, timeout?: number) =>
        ctx.ui!.select("Pick one", choices, { signal: ctx.signal, ...(timeout !== undefined ? { timeout } : {}) });
    const confirm = (ctx: ToolHookContext) => ctx.ui!.confirm("Delete", "file.txt", { signal: ctx.signal });

    // select：请求格式；回 value → 返回它
    scenario = (ctx) => select(ctx);
    {
        const { request, finished } = await startDialog();
        assert.equal(typeof request.id, "string");
        assert.deepEqual({ ...request, id: "x" }, { type: "extension_ui_request", id: "x", method: "select", title: "Pick one", choices });
        assert.ok(!("timeout" in request), "没设超时时不带 timeout");
        send({ type: "extension_ui_response", id: request.id, value: "Deny" });
        assert.equal(await finished(), "Deny");
        // 回答不是命令：不产生 response
        assert.ok(!lines.some((l) => l.type === "response" && l.command === "extension_ui_response"));
    }

    // select：value 不在 choices 里、cancelled、回了 confirmed、cancelled 和合法 value 同时出现 → 都按取消
    for (const answer of [{ value: "rm everything" }, { cancelled: true }, { confirmed: true }, { cancelled: true, value: "Deny" }]) {
        const { request, finished } = await startDialog();
        send({ type: "extension_ui_response", id: request.id, ...answer });
        assert.equal(await finished(), undefined, JSON.stringify(answer));
    }

    // confirm：请求格式；confirmed true / false；cancelled → false
    scenario = (ctx) => confirm(ctx);
    for (const [answer, expected] of [[{ confirmed: true }, true], [{ confirmed: false }, false], [{ cancelled: true }, false], [{ value: "yes" }, false], [{ cancelled: true, confirmed: true }, false]] as const) {
        const { request, finished } = await startDialog();
        assert.equal(request.method, "confirm");
        assert.equal(request.message, "file.txt");
        send({ type: "extension_ui_response", id: request.id, ...answer });
        assert.equal(await finished(), expected, JSON.stringify(answer));
    }

    // 未知 id 被忽略（不回响应、不影响等待中的对话框）；同一个 id 回两次，只有第一次生效
    scenario = (ctx) => select(ctx);
    {
        const from = lines.length;
        const { request, finished } = await startDialog();
        send({ type: "extension_ui_response", id: "no-such-id", value: "Deny" });
        await tick();
        assert.ok(!lines.slice(from).some((l) => l.type === "response" && l.success === false), "未知 id 不回失败响应");
        send({ type: "extension_ui_response", id: request.id, value: "Allow once" });
        send({ type: "extension_ui_response", id: request.id, value: "Deny" });
        assert.equal(await finished(), "Allow once");
    }

    // 超时：请求里带 timeout；没人回答 → undefined；之后晚到的回答被忽略
    scenario = (ctx) => select(ctx, 30);
    {
        const { request, finished } = await startDialog();
        assert.equal(request.timeout, 30);
        assert.equal(await finished(), undefined);
        send({ type: "extension_ui_response", id: request.id, value: "Deny" });
        await tick();
    }

    // 设了超时但及时回答：用回答的值（到点的计时器找不到 id，什么也不做）
    scenario = (ctx) => select(ctx, 200);
    {
        const { request, finished } = await startDialog();
        send({ type: "extension_ui_response", id: request.id, value: "Allow once" });
        assert.equal(await finished(), "Allow once");
    }

    // abort：对话框按取消返回，工具不执行；之后晚到的回答被忽略
    scenario = (ctx) => select(ctx);
    {
        const before = executions;
        const { request, finished } = await startDialog();
        send({ id: "a1", type: "abort" });
        assert.equal(await finished(), undefined);
        assert.equal(executions, before, "中止后工具不执行");
        send({ type: "extension_ui_response", id: request.id, value: "Allow once" });
        await tick();
        // 中止的那一轮只走了 mock 的一半（工具调用）：再发一轮拿到“done”，把 mock 的步骤对齐
        const from = lines.length;
        send({ id: "realign", type: "prompt", message: "next" });
        await waitFor(() => lines.slice(from).find((l) => l.type === "agent_end"), "对齐的一轮结束");
        await tick();
    }

    // stdin 关闭时对话框还在等：按取消返回；同一轮里之后再弹的对话框也直接取消、不再发请求（像模型被拦后换个写法再试），
    // rpc 模式能正常结束
    scenario = async (ctx) => [await select(ctx), await select(ctx)];
    {
        const before = results.length;
        await startDialog();
        const requestsBefore = lines.filter((l) => l.type === "extension_ui_request").length;
        input.end();
        await within(done, 2000, "stdin 关闭后 rpc 应该结束");
        assert.equal(results.length, before + 1);
        assert.deepEqual(results.at(-1), [undefined, undefined]);
        assert.equal(lines.filter((l) => l.type === "extension_ui_request").length, requestsBefore, "输入关闭后不再发对话框请求");
    }

    // 所有输出都是协议数据：响应、对话框请求或 session 事件（都带 type）
    assert.ok(lines.every((l) => typeof l.type === "string"));
    await session.dispose();
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("rpc dialog smoke ok");
