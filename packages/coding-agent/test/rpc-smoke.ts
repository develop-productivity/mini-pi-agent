/**
 * rpc smoke：用内存流代替 stdin / stdout 跑 rpc 模式。
 * 覆盖：命令和响应的对应、事件转发、compact 命令（成功 / 跳过 / 运行中拒绝），
 * 以及压缩期间（阈值压缩发生在 prompt 结束后）：prompt / compact 被拒绝；steer / follow_up 先缓存、压缩结束后自动发出，
 * 压缩被中止时留着、可以用 clear_queue 取回；get_state 显示 isCompacting。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createMockApi, type CompletionRequest, type StreamEvent } from "@mini-pi/ai";
import type { StreamFn } from "@mini-pi/agent";
import { createBuiltinTools, type CompactionSettings } from "../src/index.ts";
import { createCodingAgentSession } from "../src/runtime/coding-agent-session.ts";
import { runRpcMode } from "../src/host/modes/rpc/rpc-mode.ts";

const dir = mkdtempSync(join(tmpdir(), "mini-pi-rpc-"));

type Line = { type: string; id?: string; command?: string; success?: boolean; error?: string; data?: unknown; [key: string]: unknown };

/** 摘要流：等 gate 放行后返回摘要。 */
function gatedSummary(gate: Promise<void>): () => AsyncIterable<StreamEvent> {
    return async function* () {
        await gate;
        const message = { role: "assistant" as const, content: "summary", stopReason: "end_turn" as const };
        yield { type: "done", message, stopReason: "end_turn" };
    };
}

/**
 * 起一个 rpc 模式：send 写一行命令，waitFor 等某一行输出出现。
 * summaryStream 接管压缩请求（不带 tools 的请求），不给时用 mock 的固定摘要。
 *
 * 时序说明：agent_end / compaction_end 发出时 session.prompt() 还没返回，rpc 的 running 稍后才清掉。
 * 经真实 stdio 时剩下的都是微任务，会在下一次读 stdin 之前完成；这里同一进程用内存流，所以要等一下再发下一条。
 */
async function startRpc(
    name: string,
    settings: CompactionSettings,
    summaryStream?: (request: CompletionRequest) => AsyncIterable<StreamEvent>,
) {
    const api = createMockApi({ script: [] });
    const streamFn: StreamFn = (request) => {
        if (request.tools?.length || !summaryStream) return api.stream(request);
        return summaryStream(request);
    };
    const sessionPath = join(dir, `${name}.jsonl`);
    const session = await createCodingAgentSession(
        { streamFn, tools: createBuiltinTools({ cwd: dir }), initialState: { model: "mock" } },
        { sessionPath, cwd: dir, compactionSettings: settings },
    );
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Line[] = [];
    const waiters: Array<{ match: (line: Line) => boolean; resolve: (line: Line) => void }> = [];
    let buffer = "";
    output.on("data", (chunk) => {
        buffer += String(chunk);
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0) {
            const line = JSON.parse(buffer.slice(0, index)) as Line;
            buffer = buffer.slice(index + 1);
            lines.push(line);
            for (const waiter of waiters.splice(0)) {
                if (waiter.match(line)) waiter.resolve(line);
                else waiters.push(waiter);
            }
        }
    });
    const done = runRpcMode(session, { input, output });
    return {
        session,
        lines,
        done,
        send: (command: object) => input.write(`${JSON.stringify(command)}\n`),
        /** 从现在起等下一条匹配的输出（不看已经收到的）。 */
        waitFor: (match: (line: Line) => boolean) => new Promise<Line>((resolve) => waiters.push({ match, resolve })),
        response: (id: string) => new Promise<Line>((resolve) => {
            const found = lines.find((line) => line.type === "response" && line.id === id);
            if (found) resolve(found);
            else waiters.push({ match: (line) => line.type === "response" && line.id === id, resolve });
        }),
        close: async () => {
            input.end();
            await done;
            await session.dispose();
        },
    };
}

try {
    {
        // compact 命令：几轮之后手动压缩，压缩完成后才回应，data 是结果；事件在响应之前
        const rpc = await startRpc("manual", { contextWindow: 128000, reserveTokens: 16384, keepRecentTokens: 1 });
        for (const [i, text] of ["turn one", "turn two", "turn three"].entries()) {
            const ended = rpc.waitFor((line) => line.type === "agent_end");
            rpc.send({ id: `p${i}`, type: "prompt", message: text });
            await ended;
            // agent_end 发出时 session.prompt() 还没返回（之后还要检查阈值），rpc 的 running 稍后才清掉
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        rpc.send({ id: "c1", type: "compact" });
        const response = await rpc.response("c1");
        assert.equal(response.success, true, JSON.stringify(response));
        const result = response.data as { summary: string; tokensBefore: number; tokensAfter: number } | null;
        assert.ok(result, "有可压缩的内容时 data 应是 CompactionResult");
        assert.match(result.summary, /\[mock summary\]/);
        const types = rpc.lines.map((line) => (line.type === "response" ? `response:${line.id}` : line.type));
        const endIndex = types.lastIndexOf("compaction_end");
        assert.ok(types.lastIndexOf("compaction_start") < endIndex && endIndex < types.indexOf("response:c1"));

        // 刚压缩过：只剩最近一轮，没有可压缩的内容 → data 为 null
        rpc.send({ id: "c2", type: "compact" });
        assert.equal((await rpc.response("c2")).data, null);

        // prompt 运行中发 compact：拒绝
        const ended = rpc.waitFor((line) => line.type === "agent_end");
        rpc.send({ id: "p9", type: "prompt", message: "turn four" });
        rpc.send({ id: "c3", type: "compact" });
        const busy = await rpc.response("c3");
        assert.equal(busy.success, false);
        assert.match(busy.error ?? "", /运行中的 prompt/);
        await ended;
        await rpc.close();
    }
    {
        // 阈值压缩期间：Agent 没在运行，但 prompt / steer / follow_up / compact 都被拒绝，get_state 显示 isCompacting
        let releaseSummary!: () => void;
        const gate = new Promise<void>((resolve) => (releaseSummary = resolve));
        const rpc = await startRpc("threshold", { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 1 }, gatedSummary(gate));

        rpc.send({ id: "s0", type: "get_state" });
        assert.deepEqual(
            { ...(await rpc.response("s0")).data as object, sessionPath: undefined },
            { model: "mock", sessionPath: undefined, isRunning: false, isCompacting: false },
        );

        let ended = rpc.waitFor((line) => line.type === "compaction_end"); // 第一轮：只有一轮，跳过
        rpc.send({ id: "p1", type: "prompt", message: "turn one" });
        await ended;
        await new Promise((resolve) => setTimeout(resolve, 20));

        const started = rpc.waitFor((line) => line.type === "compaction_start");
        rpc.send({ id: "p2", type: "prompt", message: "turn two" });
        await started; // 第二轮结束后开始真正压缩，摘要卡在 gate 上

        rpc.send({ id: "s1", type: "get_state" });
        const state = (await rpc.response("s1")).data as { isRunning: boolean; isCompacting: boolean };
        assert.deepEqual([state.isRunning, state.isCompacting], [false, true]);
        // prompt / compact：拒绝
        for (const [id, type] of [["x1", "prompt"], ["x4", "compact"]] as const) {
            rpc.send(type === "compact" ? { id, type } : { id, type, message: "too early" });
            const rejected = await rpc.response(id);
            assert.equal(rejected.success, false, `${type} 在压缩期间应被拒绝`);
            assert.match(rejected.error ?? "", /正在压缩/);
        }
        // steer / follow_up：接受并缓存，不进 session 的队列（Agent 没在运行，进队列要等下一次 prompt）
        rpc.send({ id: "x2", type: "steer", message: "buffered steer" });
        rpc.send({ id: "x3", type: "follow_up", message: "buffered follow-up" });
        assert.equal((await rpc.response("x2")).success, true);
        assert.equal((await rpc.response("x3")).success, true);
        assert.deepEqual(rpc.session.clearQueue(), { steering: [], followUp: [] }, "缓存的输入不应进 session 的队列");

        // 放行摘要：压缩成功后自动发出缓存——第一条作为 prompt，第二条作为这一轮的 follow_up
        ended = rpc.waitFor((line) => line.type === "compaction_end");
        const autoRunEnded = rpc.waitFor((line) => line.type === "agent_end");
        releaseSummary();
        const end = await ended;
        assert.ok(end.result, "放行后阈值压缩应成功");
        await autoRunEnded;
        const userMessages = rpc.lines
            .filter((line) => line.type === "message_end")
            .map((line) => (line.message as { role: string; content: string }))
            .filter((message) => message.role === "user")
            .map((message) => message.content);
        assert.deepEqual(userMessages.slice(-2), ["buffered steer", "buffered follow-up"]);
        await new Promise((resolve) => setTimeout(resolve, 20));

        // 压缩结束后恢复正常
        rpc.send({ id: "s2", type: "get_state" });
        assert.equal(((await rpc.response("s2")).data as { isCompacting: boolean }).isCompacting, false);
        rpc.send({ id: "p3", type: "prompt", message: "turn three" });
        assert.equal((await rpc.response("p3")).success, true);
        await rpc.waitFor((line) => line.type === "agent_end");
        await rpc.close();
    }
    {
        // compact 失败的两条路：压缩中 abort、摘要出错。都回应 success: false，之后 running 已清掉，能继续 prompt / compact
        const manual: CompactionSettings = { contextWindow: 128000, reserveTokens: 16384, keepRecentTokens: 1 };
        let failSummary = false;
        // 像真实 provider 一样响应 request.signal：中止前一直不返回，中止后结束。
        // 内存流同步投递，abort 可能在摘要流开始之前就到了，所以先查一次 aborted（fetch 对已中止的 signal 也是立刻失败）
        const untilAborted = (request: CompletionRequest) =>
            gatedSummary(
                new Promise<void>((resolve) => {
                    if (request.signal?.aborted) resolve();
                    else request.signal?.addEventListener("abort", () => resolve());
                }),
            )();
        const rpc = await startRpc("compact-fail", manual, (request) =>
            failSummary
                ? (async function* (): AsyncIterable<StreamEvent> {
                      yield {
                          type: "error",
                          stopReason: "error",
                          message: { role: "assistant", content: "", stopReason: "error", errorMessage: "provider down" },
                      };
                  })()
                : untilAborted(request),
        );
        for (const [i, text] of ["turn one", "turn two", "turn three"].entries()) {
            const ended = rpc.waitFor((line) => line.type === "agent_end");
            rpc.send({ id: `p${i}`, type: "prompt", message: text });
            await ended;
            await new Promise((resolve) => setTimeout(resolve, 20));
        }

        // 压缩中 abort：摘要被中止
        const started = rpc.waitFor((line) => line.type === "compaction_start");
        rpc.send({ id: "c1", type: "compact" });
        await started;
        rpc.send({ id: "q1", type: "follow_up", message: "kept after abort" });
        rpc.send({ id: "a1", type: "abort" });
        const aborted = await rpc.response("c1");
        assert.equal(aborted.success, false);
        assert.match(aborted.error ?? "", /中止/);
        // 被中止的压缩：缓存不自动发出，clear_queue 能取回
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.ok(!rpc.lines.slice(rpc.lines.indexOf(aborted)).some((line) => line.type === "agent_start"), "中止后不应自动开始一轮");
        rpc.send({ id: "q2", type: "clear_queue" });
        assert.deepEqual((await rpc.response("q2")).data, { steering: [], followUp: ["kept after abort"] });

        // 摘要出错
        failSummary = true;
        rpc.send({ id: "c2", type: "compact" });
        const failed = await rpc.response("c2");
        assert.equal(failed.success, false);
        assert.match(failed.error ?? "", /provider down/);

        // 失败后 running 已清掉：prompt 能被接受，不会一直回“有运行中的 prompt”
        rpc.send({ id: "p9", type: "prompt", message: "still works" });
        assert.equal((await rpc.response("p9")).success, true);
        await rpc.waitFor((line) => line.type === "agent_end");
        await rpc.close();
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("rpc smoke ok");
