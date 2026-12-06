/**
 * interactive smoke：用内存流代替终端跑 interactive 模式，检查阈值压缩期间的输入处理。
 * 阈值压缩发生在 session.prompt() 里面，interactive 只能从压缩事件知道“正在压缩”：
 * 这时输入的行不能当 steer 发出去（Agent 没在运行，会排到下一次 prompt 才插入），而是保留下来，
 * 压缩结束后放回输入行，用户回车后作为新的一轮发出。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMockApi, type CompletionRequest, type StreamEvent } from "@mini-pi/ai";
import type { StreamFn } from "@mini-pi/agent";
import { createBuiltinTools, type AgentSessionEvent } from "../src/index.ts";
import { createCodingAgentSession } from "../src/runtime/coding-agent-session.ts";
import { runInteractiveMode } from "../src/host/modes/interactive.ts";

const dir = mkdtempSync(join(tmpdir(), "mini-pi-interactive-"));
const sessionPath = join(dir, "s.jsonl");

try {
    // 摘要请求（不带 tools）卡在 gate 上，直到测试放行：这段时间就是“压缩中”
    let releaseSummary!: () => void;
    const gate = new Promise<void>((resolve) => (releaseSummary = resolve));
    const api = createMockApi({ script: [] });
    const agentRequests: CompletionRequest[] = [];
    const streamFn: StreamFn = (request) => {
        if (request.tools?.length) {
            agentRequests.push(request);
            return api.stream(request);
        }
        return (async function* (): AsyncIterable<StreamEvent> {
            await gate;
            const message = { role: "assistant" as const, content: "summary", stopReason: "end_turn" as const };
            yield { type: "done", message, stopReason: "end_turn" };
        })();
    };
    const session = await createCodingAgentSession(
        { streamFn, tools: createBuiltinTools({ cwd: dir }), initialState: { model: "mock" } },
        // 窗口设成 1：每轮结束都超阈值；第二轮之后才有可压缩的内容
        { sessionPath, cwd: dir, compactionSettings: { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 1 } },
    );

    const input = new PassThrough();
    const output = new PassThrough();
    let printed = "";
    output.on("data", (chunk) => (printed += String(chunk)));
    const done = runInteractiveMode(
        session,
        { cwd: dir, api: { provider: "mock" }, model: "mock", sessionPath },
        { input, output },
    );

    // 在 interactive 自己的监听器之后订阅：收到事件时 interactive 已经更新了“压缩中”标志
    const events: AgentSessionEvent[] = [];
    const waiters: Array<{ match: (e: AgentSessionEvent) => boolean; resolve: () => void }> = [];
    session.subscribe((event) => {
        events.push(event);
        for (const waiter of waiters.splice(0)) {
            if (waiter.match(event)) waiter.resolve();
            else waiters.push(waiter);
        }
    });
    const next = (match: (e: AgentSessionEvent) => boolean) =>
        new Promise<void>((resolve) => waiters.push({ match, resolve }));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

    // 第一轮：只有一轮，阈值压缩跳过
    let ended = next((e) => e.type === "compaction_end");
    input.write("turn one\n");
    await ended;
    await tick(); // compaction_end 发出时 session.prompt() 还没返回，等这一轮在 interactive 里结束

    // 第二轮：结束后开始真正压缩，摘要卡在 gate 上
    const started = next((e) => e.type === "compaction_start");
    input.write("turn two\n");
    await started;

    // 压缩中输入一行：提示已保留，不进 steer 队列
    input.write("typed during compaction\n");
    await tick();
    assert.match(printed, /压缩中：这行已保留/);
    const queued = session.clearQueue();
    assert.deepEqual(queued, { steering: [], followUp: [] }, "压缩中的输入不应当成 steer 排队");

    // 放行摘要：压缩完成，保留的那行放回输入行；用户回车后作为新的一轮发出
    ended = next((e) => e.type === "compaction_end");
    releaseSummary();
    await ended;
    await tick();
    assert.match(printed, /已自动压缩/);
    const requestsBefore = agentRequests.length;
    const nextTurnEnded = next((e) => e.type === "agent_end");
    input.write("\n");
    await nextTurnEnded;
    assert.equal(agentRequests.length, requestsBefore + 1);
    assert.equal(agentRequests.at(-1)?.messages.at(-1)?.content, "typed during compaction");

    await tick();
    input.write("/exit\n");
    await done;
    await session.dispose();
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("interactive smoke ok");
