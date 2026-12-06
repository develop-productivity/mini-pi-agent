/**
 * Session smoke：持久化（message_end 写 JSONL）、恢复（重开时历史进入上下文）、dispose，
 * 以及 compact()：写 compaction entry、替换 Agent 历史、事件、跳过 / 失败 / 中止、重开后恢复。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockApi, type CompletionRequest, type Message, type StreamEvent } from "@mini-pi/ai";
import type { StreamFn } from "@mini-pi/agent";
import { createBuiltinTools, createSession, type AgentSessionEvent } from "../src/index.ts";
import { createCodingAgentSession } from "../src/runtime/coding-agent-session.ts";
import type { CompactionSettings } from "../src/compaction/index.ts";

const dir = mkdtempSync(join(tmpdir(), "mini-pi-session-"));
// 父目录还不存在：由 SessionStorage 创建
const sessionPath = join(dir, "nested", "s.jsonl");

// 注意：不要传 tools: []。mock 把“没有工具的请求”当成上下文压缩请求，会返回固定摘要。
function recordingStreamFn(requests: CompletionRequest[]): StreamFn {
    const api = createMockApi({ script: [{ text: "first reply" }, { text: "second reply" }] });
    return (request) => {
        requests.push(request);
        return api.stream(request);
    };
}

try {
    {
        const { session } = await createSession({
            model: "mock",
            streamFn: recordingStreamFn([]),
            cwd: dir,
            sessionPath,
        });
        await session.prompt("remember me");
        await session.dispose();

        // 持久化：header + user + assistant
        const lines = readFileSync(sessionPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(lines[0].type, "session");
        const messages = lines.slice(1).filter((entry) => entry.type === "message").map((entry) => entry.message);
        assert.deepEqual(messages.map((m) => m.role), ["user", "assistant"]);
        assert.equal(messages[0].content, "remember me");

        // dispose 之后不能再 prompt
        await assert.rejects(() => session.prompt("again"), /disposed/);
    }

    {
        // 恢复：同一个文件重开，第一次请求就带上之前的历史
        const requests: CompletionRequest[] = [];
        const { session } = await createSession({
            model: "mock",
            streamFn: recordingStreamFn(requests),
            cwd: dir,
            sessionPath,
        });
        await session.prompt("do you remember?");
        const sent = requests[0]?.messages.map((m) => `${m.role}:${m.content}`) ?? [];
        assert.deepEqual(sent, ["user:remember me", "assistant:first reply", "user:do you remember?"]);
        await session.dispose();
    }

    // ---------------- compact() ----------------
    // 直接用包内的 createCodingAgentSession，绕过 SDK 对设置的补全和检查，
    // 把 keepRecentTokens 设得很小（阈值测试里 reserveTokens 设成 0），几轮短对话就能切出可压缩的部分。

    /** 压缩请求（不带 tools）交给 summaryStream；其他请求走 mock，并记下每个请求。 */
    function compactionStreamFn(
        requests: CompletionRequest[],
        summaryStream?: (request: CompletionRequest) => AsyncIterable<StreamEvent>,
    ): StreamFn {
        const api = createMockApi({ script: [] }); // 空脚本：每轮回复 "[mock echo] <用户输入>"
        return (request) => {
            requests.push(request);
            const isSummary = !request.tools || request.tools.length === 0;
            return isSummary && summaryStream ? summaryStream(request) : api.stream(request);
        };
    }

    // 窗口很大：不会触发阈值压缩，只测手动压缩
    const MANUAL_ONLY: CompactionSettings = { contextWindow: 128000, reserveTokens: 16384, keepRecentTokens: 5 };

    async function openCompactingSession(path: string, streamFn: StreamFn, compactionSettings = MANUAL_ONLY) {
        const session = await createCodingAgentSession(
            { streamFn, tools: createBuiltinTools({ cwd: dir }), initialState: { model: "mock" } },
            { sessionPath: path, cwd: dir, compactionSettings },
        );
        const events: AgentSessionEvent[] = [];
        session.subscribe((event) => {
            if (event.type === "compaction_start" || event.type === "compaction_end") events.push(event);
        });
        return { session, events };
    }

    function readEntries(path: string): Array<{ type: string; [key: string]: unknown }> {
        return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    }

    /** 下一次 prompt 真正发给模型的历史（去掉最后那条新的 user 消息）。 */
    function contextOf(request: CompletionRequest | undefined): Message[] {
        assert.ok(request, "应该有一次模型请求");
        return request.messages.slice(0, -1);
    }

    const compactPath = join(dir, "compact.jsonl");
    let contextAfterCompaction: Message[];
    {
        // 成功：三轮之后手动压缩
        const requests: CompletionRequest[] = [];
        const { session, events } = await openCompactingSession(compactPath, compactionStreamFn(requests));
        for (const text of ["turn one", "turn two", "turn three"]) await session.prompt(text);

        const result = await session.compact();
        assert.ok(result, "成功时应返回 CompactionResult，而不是 undefined");
        assert.match(result.summary, /\[mock summary\]/);
        assert.ok(result.tokensBefore > 0 && result.tokensAfter > 0);

        // 事件：start → end（带 result），reason 是 manual
        assert.deepEqual(events.map((e) => e.type), ["compaction_start", "compaction_end"]);
        const end = events[1];
        assert.ok(end?.type === "compaction_end");
        assert.equal(end.reason, "manual");
        assert.deepEqual(end.result, result);
        assert.equal(end.skipped, undefined);
        assert.equal(end.errorMessage, undefined);

        // 摘要请求：不带 tools、要总结的原文在里面
        const summaryRequest = requests.at(-1);
        assert.ok(summaryRequest && !summaryRequest.tools?.length);
        assert.match(summaryRequest.messages.at(-1)?.content ?? "", /turn one/);

        // JSONL：追加了一条 compaction entry，firstKeptEntryId 指向一条 user 消息
        const entries = readEntries(compactPath);
        const compactions = entries.filter((e) => e.type === "compaction");
        assert.equal(compactions.length, 1);
        assert.equal(compactions[0]?.summary, result.summary);
        assert.equal(compactions[0]?.firstKeptEntryId, result.firstKeptEntryId);
        const firstKept = entries.find((e) => e.id === result.firstKeptEntryId) as { message?: Message } | undefined;
        assert.equal(firstKept?.message?.role, "user");

        // 下一轮发给模型的历史：第一条是包了说明的摘要；保留段里没有 usage；最早的原文不在了
        await session.prompt("after compaction");
        contextAfterCompaction = contextOf(requests.at(-1));
        const [summaryMessage, ...kept] = contextAfterCompaction;
        assert.equal(summaryMessage?.role, "user");
        assert.match(summaryMessage?.content ?? "", /<summary>\n\[mock summary\][\s\S]*<\/summary>$/);
        assert.ok(kept.length > 0, "应保留最近的原文");
        assert.ok(kept.every((m) => !("usage" in m)), "保留段里的消息不应带 usage");
        assert.ok(!kept.some((m) => m.content === "turn one"), "被总结的原文不应还在上下文里");
        assert.ok(kept.some((m) => m.content === "turn three"), "最近一轮应保留原文");
        await session.dispose();
    }
    {
        // 重开：同一个文件恢复出和压缩后一样的历史
        const requests: CompletionRequest[] = [];
        const { session } = await openCompactingSession(compactPath, compactionStreamFn(requests));
        await session.prompt("after reopen");
        // 重开后的历史 = 压缩后的历史 + 上一段里那一轮 "after compaction" 的问答
        const reopened = contextOf(requests[0]);
        assert.deepEqual(reopened.slice(0, contextAfterCompaction.length), contextAfterCompaction);
        assert.deepEqual(
            reopened.slice(contextAfterCompaction.length).map((m) => m.content),
            ["after compaction", "[mock echo] after compaction\n"],
        );
        await session.dispose();
    }
    {
        // 跳过：只有一轮，没有可压缩的内容 → undefined + skipped，不调用模型，不写 entry
        const path = join(dir, "skip.jsonl");
        const requests: CompletionRequest[] = [];
        const { session, events } = await openCompactingSession(path, compactionStreamFn(requests));
        await session.prompt("only turn");
        const requestCount = requests.length;

        assert.equal(await session.compact(), undefined);
        assert.equal(requests.length, requestCount, "跳过时不应调用模型");
        const end = events.at(-1);
        assert.ok(end?.type === "compaction_end");
        assert.equal(end.skipped, true);
        assert.equal(end.result, undefined);
        assert.ok(!readEntries(path).some((e) => e.type === "compaction"));
        await session.dispose();
    }
    {
        // 失败：摘要请求返回 error → 手动压缩抛错；阈值压缩返回 undefined；都发带 errorMessage 的 end，不写 entry
        const path = join(dir, "fail.jsonl");
        const failing = async function* (): AsyncIterable<StreamEvent> {
            yield {
                type: "error",
                stopReason: "error",
                message: { role: "assistant", content: "", stopReason: "error", errorMessage: "provider down" },
            };
        };
        const requests: CompletionRequest[] = [];
        const { session, events } = await openCompactingSession(path, compactionStreamFn(requests, failing));
        for (const text of ["turn one", "turn two", "turn three"]) await session.prompt(text);
        // 第三轮的请求里就是压缩前的完整历史（到 "turn three" 为止）
        const historyBefore = requests.at(-1)?.messages ?? [];

        await assert.rejects(() => session.compact(), /provider down/);
        const end = events.at(-1);
        assert.ok(end?.type === "compaction_end");
        assert.match(end.errorMessage ?? "", /provider down/);
        assert.equal(end.skipped, undefined);

        assert.equal(await session.compact("threshold"), undefined);
        const thresholdEnd = events.at(-1);
        assert.ok(thresholdEnd?.type === "compaction_end" && thresholdEnd.reason === "threshold");
        assert.match(thresholdEnd.errorMessage ?? "", /provider down/);

        assert.ok(!readEntries(path).some((e) => e.type === "compaction"));
        // 失败后历史不变：下一轮仍然带着最早的原文
        await session.prompt("still works");
        assert.deepEqual(contextOf(requests.at(-1)).slice(0, historyBefore.length), historyBefore);
        await session.dispose();
    }
    {
        // 中止 + 并发保护：摘要生成中 → 不能 prompt、不能再 compact；abort() 中止压缩，之后能正常 prompt
        const path = join(dir, "abort.jsonl");
        let summaryStarted!: () => void;
        const started = new Promise<void>((resolve) => (summaryStarted = resolve));
        // 摘要流 50ms 后正常返回摘要。中止时 generateSummary 看到 signal.aborted 才会抛错，
        // 所以“压缩失败”只可能来自 abort() 真的中止了压缩
        const slowSummary = async function* (): AsyncIterable<StreamEvent> {
            summaryStarted();
            await new Promise((resolve) => setTimeout(resolve, 50));
            const message = { role: "assistant" as const, content: "slow summary", stopReason: "end_turn" as const };
            yield { type: "done", message, stopReason: "end_turn" };
        };
        const requests: CompletionRequest[] = [];
        const { session, events } = await openCompactingSession(path, compactionStreamFn(requests, slowSummary));
        for (const text of ["turn one", "turn two", "turn three"]) await session.prompt(text);

        const compacting = session.compact();
        await started;
        await assert.rejects(() => session.prompt("too early"), /compacting/);
        await assert.rejects(() => session.compact(), /already compacting/);
        session.abort();
        await assert.rejects(compacting, /中止/);
        const end = events.at(-1);
        assert.ok(end?.type === "compaction_end");
        assert.match(end.errorMessage ?? "", /中止/);
        assert.ok(!readEntries(path).some((e) => e.type === "compaction"));

        // controller 已清掉：可以继续 prompt，再次压缩也能成功
        await session.prompt("after abort");
        const retried = await session.compact();
        assert.equal(retried?.summary, "slow summary");
        await session.dispose();
        await assert.rejects(() => session.compact(), /disposed/);
    }
    {
        // dispose 时正在压缩：中止压缩并等它结束；dispose 返回后不会再写入 compaction entry
        const path = join(dir, "dispose.jsonl");
        let summaryStarted!: () => void;
        const started = new Promise<void>((resolve) => (summaryStarted = resolve));
        const slowSummary = async function* (): AsyncIterable<StreamEvent> {
            summaryStarted();
            await new Promise((resolve) => setTimeout(resolve, 50));
            const message = { role: "assistant" as const, content: "late summary", stopReason: "end_turn" as const };
            yield { type: "done", message, stopReason: "end_turn" };
        };
        const { session, events } = await openCompactingSession(path, compactionStreamFn([], slowSummary));
        for (const text of ["turn one", "turn two", "turn three"]) await session.prompt(text);

        const compacting = session.compact();
        compacting.catch(() => {}); // 先挂上处理，下面 dispose 期间它就会被拒绝
        await started;
        await session.dispose();
        // dispose 等压缩结束后才清监听器：返回时监听器已经收到了带 errorMessage 的 compaction_end
        const end = events.at(-1);
        assert.ok(end?.type === "compaction_end", "dispose 返回前监听器应已收到 compaction_end");
        assert.match(end.errorMessage ?? "", /中止/);
        await assert.rejects(compacting, /中止/);
        await new Promise((resolve) => setTimeout(resolve, 80)); // 摘要流原本 50ms 后才返回
        assert.ok(!readEntries(path).some((e) => e.type === "compaction"), "dispose 之后不应再写入压缩");
    }
    {
        // 阈值触发：每轮结束后超过 contextWindow - reserveTokens 就自动压缩（reason: threshold）
        // 窗口设成 1：每轮都超阈值；第一轮只有一轮可切，跳过；之后每轮都真正压缩
        const path = join(dir, "threshold.jsonl");
        const tiny: CompactionSettings = { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 5 };
        const requests: CompletionRequest[] = [];
        const { session, events } = await openCompactingSession(path, compactionStreamFn(requests), tiny);

        await session.prompt("turn one");
        assert.deepEqual(events.map((e) => e.type), ["compaction_start", "compaction_end"]);
        const skipped = events[1];
        assert.ok(skipped?.type === "compaction_end" && skipped.reason === "threshold" && skipped.skipped);

        await session.prompt("turn two");
        const compacted = events.at(-1);
        assert.ok(compacted?.type === "compaction_end" && compacted.reason === "threshold");
        assert.ok(compacted.result, "第二轮之后应自动压缩成功");
        assert.equal(readEntries(path).filter((e) => e.type === "compaction").length, 1);
        // 下一轮发给模型的历史第一条就是摘要
        await session.prompt("turn three");
        const lastAgentRequest = requests.filter((r) => r.tools?.length).at(-1);
        assert.match(lastAgentRequest?.messages[0]?.content ?? "", /<summary>/);
        await session.dispose();
    }
    {
        // 阈值压缩失败不影响这次 prompt：prompt 正常返回，事件里带 errorMessage，不写 entry
        const path = join(dir, "threshold-fail.jsonl");
        const failing = async function* (): AsyncIterable<StreamEvent> {
            yield {
                type: "error",
                stopReason: "error",
                message: { role: "assistant", content: "", stopReason: "error", errorMessage: "provider down" },
            };
        };
        const tiny: CompactionSettings = { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 5 };
        const { session, events } = await openCompactingSession(path, compactionStreamFn([], failing), tiny);
        await session.prompt("turn one");
        await session.prompt("turn two"); // 不应抛错
        const end = events.at(-1);
        assert.ok(end?.type === "compaction_end" && end.reason === "threshold");
        assert.match(end.errorMessage ?? "", /provider down/);
        assert.ok(!readEntries(path).some((e) => e.type === "compaction"));
        await session.dispose();
    }
    {
        // 被中止的一轮不触发阈值压缩
        const path = join(dir, "threshold-abort.jsonl");
        const api = createMockApi({ script: [], delayMs: 20 });
        const streamFn: StreamFn = (request) => api.stream(request);
        const tiny: CompactionSettings = { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 5 };
        const { session, events } = await openCompactingSession(path, streamFn, tiny);
        await session.prompt("turn one"); // 正常一轮：触发了一次（跳过）
        const before = events.length;
        const prompting = session.prompt("turn two");
        setTimeout(() => session.abort(), 5);
        await prompting;
        assert.equal(events.length, before, "中止的一轮之后不应开始压缩");
        await session.dispose();
    }
    {
        // 工具执行中被中止的一轮也不触发：这时 assistant 消息的 stopReason 是 tool_use，中止只体现在 tool 结果里
        const path = join(dir, "threshold-abort-tool.jsonl");
        const api = createMockApi({
            script: [
                { text: "first" },
                { text: "running a slow command", toolCalls: [{ name: "bash", arguments: { command: "sleep 3" } }] },
            ],
        });
        const tiny: CompactionSettings = { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 1 };
        const { session, events } = await openCompactingSession(path, (request) => api.stream(request), tiny);
        await session.prompt("turn one");
        const before = events.length;
        const prompting = session.prompt("turn two");
        setTimeout(() => session.abort(), 300); // 这时 bash 正在 sleep
        await prompting;
        const lastAssistant = readEntries(path)
            .flatMap((e) => (e.type === "message" ? [e.message as Message] : []))
            .findLast((m) => m.role === "assistant");
        assert.equal(lastAssistant?.stopReason, "tool_use", "前提：工具执行中中止时，assistant 消息上看不出中止");
        assert.equal(events.length, before, "工具执行中中止的一轮之后不应开始压缩");

        // 下一轮正常结束，阈值压缩照常工作（标志每轮重置）
        await session.prompt("turn three");
        assert.ok(events.length > before, "没被中止的一轮之后应照常检查阈值");
        await session.dispose();
    }
    {
        // provider 出错的一轮不触发：再请求同一个出错的 provider 生成摘要多半也失败
        const path = join(dir, "threshold-error.jsonl");
        const api = createMockApi({ script: [] });
        let failNext = false;
        const streamFn: StreamFn = (request) => {
            if (!failNext) return api.stream(request);
            return (async function* (): AsyncIterable<StreamEvent> {
                yield {
                    type: "error",
                    stopReason: "error",
                    message: { role: "assistant", content: "", stopReason: "error", errorMessage: "network down" },
                };
            })();
        };
        const tiny: CompactionSettings = { contextWindow: 1, reserveTokens: 0, keepRecentTokens: 1 };
        const { session, events } = await openCompactingSession(path, streamFn, tiny);
        await session.prompt("turn one");
        const before = events.length;
        failNext = true;
        await session.prompt("turn two");
        assert.equal(events.length, before, "provider 出错的一轮之后不应开始压缩");
        await session.dispose();
    }
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("session smoke ok");
