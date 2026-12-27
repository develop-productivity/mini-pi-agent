/**
 * extension 工具：toAgentTools 的包装，以及经过 createSession 的接入。
 * 设计见 docs/designs/2026-12-20-question-tool.md「方案 C 的具体形状」。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { createMockApi } from "@mini-pi/ai";
import { defineTool, type ToolContext } from "@mini-pi/agent";
import { createSession, type ExtensionTool, type ExtensionToolContext, type ExtensionUI } from "../src/index.ts";
import { toAgentTools } from "../src/extensions/extension-tools.ts";

const ui: ExtensionUI = { confirm: async () => true, select: async (_title, choices) => choices[0] };

/** 记下每次调用拿到的 ctx 的 extension 工具。 */
function recordingTool(name = "ask"): { tool: ExtensionTool; seen: ExtensionToolContext[] } {
    const seen: ExtensionToolContext[] = [];
    const tool: ExtensionTool = {
        name,
        description: "Records its ctx",
        parameters: Type.Object({ text: Type.String() }),
        execute: async (args, ctx) => {
            seen.push(ctx);
            return `ask: ${(args as { text: string }).text}`;
        },
    };
    return { tool, seen };
}

// ---- toAgentTools：直接调用 ----

{
    // name、description、parameters 原样带过去；execute 换成包装后的
    const { tool } = recordingTool();
    const [wrapped] = toAgentTools([tool], () => undefined);
    assert.ok(wrapped);
    assert.equal(wrapped.name, "ask");
    assert.equal(wrapped.description, "Records its ctx");
    assert.equal(wrapped.parameters, tool.parameters);
    assert.notEqual(wrapped.execute, tool.execute);
    assert.deepEqual(toAgentTools([], () => ui), []);
}

{
    // 每次调用时才读 UI：包装之后再绑定、解绑，工具都能看到最新的状态；没有 UI 时 ctx 里没有 ui 这个键
    const { tool, seen } = recordingTool();
    let current: ExtensionUI | undefined;
    const [wrapped] = toAgentTools([tool], () => current);
    const signal = new AbortController().signal;
    const onProgress = () => {};
    const ctx: ToolContext = { signal, onProgress };

    assert.equal(await wrapped!.execute({ text: "a" }, ctx), "ask: a"); // 返回值原样传回
    current = ui;
    await wrapped!.execute({ text: "b" }, ctx);
    current = undefined;
    await wrapped!.execute({ text: "c" }, ctx);

    assert.deepEqual(seen.map((c) => "ui" in c), [false, true, false]);
    assert.equal(seen[1]?.ui, ui);
    // agent 给的 signal 和 onProgress 原样传过去
    for (const c of seen) {
        assert.equal(c.signal, signal);
        assert.equal(c.onProgress, onProgress);
    }
    // 不改动 agent 给的 ctx 对象
    assert.equal("ui" in ctx, false);
}

{
    // extension 工具抛错：不在包装里捕获，交给 executor 转成错误结果
    const failing: ExtensionTool = {
        name: "boom",
        description: "Always throws",
        parameters: Type.Object({}),
        execute: async () => {
            throw new Error("boom");
        },
    };
    const [wrapped] = toAgentTools([failing], () => ui);
    await assert.rejects(wrapped!.execute({}, { signal: new AbortController().signal }), /boom/);
}

// ---- 经过 createSession：extension 工具和普通工具一起交给 Agent ----

let echoCalls = 0;
const echoTool = defineTool({
    name: "echo",
    description: "Echo a string",
    parameters: Type.Object({ text: Type.String() }),
    execute: async ({ text }) => {
        echoCalls += 1;
        return `echo: ${text}`;
    },
});

type Session = Awaited<ReturnType<typeof createSession>>["session"];

/** 跑一轮"同时调用 echo 和 ask → 最终回复"，返回各工具的 tool_execution_end 结果。 */
async function runOnce(extensionTools: ExtensionTool[], setup?: (session: Session) => void): Promise<Map<string, { result: string; isError: boolean }>> {
    const dir = mkdtempSync(join(tmpdir(), "mini-pi-extension-tools-"));
    try {
        const api = createMockApi({
            script: [
                { text: "", toolCalls: [{ name: "echo", arguments: { text: "hi" } }, { name: "ask", arguments: { text: "pick" } }] },
                { text: "done" },
            ],
        });
        const { session } = await createSession({
            model: "mock",
            streamFn: (request) => api.stream(request),
            tools: [echoTool],
            extensionTools,
            sessionPath: join(dir, "s.jsonl"),
            cwd: dir,
        });
        setup?.(session);
        const results = new Map<string, { result: string; isError: boolean }>();
        session.subscribe((event) => {
            if (event.type === "tool_execution_end") results.set(event.toolName, { result: event.result, isError: event.isError });
        });
        await session.prompt("hello");
        await session.dispose();
        return results;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

{
    // 没有绑定 UI（如 print 模式）：extension 工具照样能调用，ctx 里没有 ui；普通工具不受影响
    const { tool, seen } = recordingTool();
    const before = echoCalls;
    const results = await runOnce([tool]);
    assert.deepEqual(results.get("echo"), { result: "echo: hi", isError: false });
    assert.deepEqual(results.get("ask"), { result: "ask: pick", isError: false });
    assert.equal(echoCalls, before + 1);
    assert.equal(seen.length, 1);
    assert.equal("ui" in seen[0]!, false);
}

{
    // session.bindExtensions 之后：extension 工具拿到绑定的 UI（session 创建时还没有 UI，必须调用时再读）
    const { tool, seen } = recordingTool();
    const results = await runOnce([tool], (session) => session.bindExtensions({ ui }));
    assert.deepEqual(results.get("ask"), { result: "ask: pick", isError: false });
    assert.equal(seen[0]?.ui, ui);
}

{
    // 不传 extensionTools：和以前一样，只有普通工具（ask 不存在，调用它得到错误结果）
    const results = await runOnce([]);
    assert.deepEqual(results.get("echo"), { result: "echo: hi", isError: false });
    assert.equal(results.get("ask")?.isError, true);
}

{
    // 和普通工具重名：createSession reject（交给 ToolRegistry 检查，不悄悄覆盖内置工具）
    const dir = mkdtempSync(join(tmpdir(), "mini-pi-extension-tools-"));
    try {
        const { tool } = recordingTool("echo");
        await assert.rejects(
            createSession({
                model: "mock",
                api: { provider: "mock" },
                tools: [echoTool],
                extensionTools: [tool],
                sessionPath: join(dir, "dup.jsonl"),
                cwd: dir,
            }),
            /Tool already registered: echo/,
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

console.log("extension tools smoke ok");
