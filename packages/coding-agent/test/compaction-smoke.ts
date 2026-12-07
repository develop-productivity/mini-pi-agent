/**
 * 压缩的纯函数：token 估算、阈值判断、找切点。不调用模型，不读写文件。
 */
import assert from "node:assert/strict";
import { createMockApi, type AssistantMessage, type CompletionRequest, type Message } from "@mini-pi/ai";
import type { StreamFn } from "@mini-pi/agent";
import {
    estimateContextTokens,
    estimateTokens,
    generateSummary,
    prepareCompaction,
    resolveCompactionSettings,
    serializeConversation,
    shouldCompact,
    TOOL_RESULT_MAX_CHARS,
    DEFAULT_COMPACTION_SETTINGS,
    type CompactionSettings,
} from "../src/compaction/index.ts";
import { buildContext } from "../src/session/build.ts";
import type { CompactionEntry, MessageEntry, SessionEntry } from "../src/session/types.ts";

// 16 个字符 → 估算 4 个 token，方便心算
const TEXT = "x".repeat(16);

function msg(id: string, role: "user" | "assistant"): MessageEntry {
    return { type: "message", id, timestamp: "0", message: { role, content: TEXT } };
}
function compaction(id: string, summary: string, firstKeptEntryId: string): CompactionEntry {
    return { type: "compaction", id, timestamp: "0", summary, firstKeptEntryId, tokensBefore: 0 };
}
/** 把结果压成好比较的形状：要总结的消息只看 role 的首字母。 */
function summarize(entries: SessionEntry[], settings: CompactionSettings) {
    const result = prepareCompaction(entries, settings);
    if (!result) return undefined;
    return {
        firstKeptEntryId: result.firstKeptEntryId,
        roles: result.messagesToSummarize.map((m) => m.role[0]).join(""),
        previousSummary: result.previousSummary,
    };
}

// ---- estimateTokens：字符数 / 4，向上取整；toolCalls 的名字和参数也算 ----

assert.equal(estimateTokens({ role: "user", content: TEXT }), 4);
assert.equal(estimateTokens({ role: "user", content: "x" }), 1);
assert.equal(estimateTokens({ role: "user", content: "" }), 0);
assert.equal(
    estimateTokens({
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.ts" } }], // "read" + {"path":"a.ts"} = 4 + 15
    }),
    Math.ceil(19 / 4),
);

// ---- estimateContextTokens：优先用最后一条带 usage 的 assistant，之后的消息再估算 ----

const user: Message = { role: "user", content: TEXT };
const plain: Message = { role: "assistant", content: TEXT };
const withUsage: Message = { role: "assistant", content: TEXT, usage: { inputTokens: 100, outputTokens: 20 } };
const toolResult: Message = { role: "tool", toolCallId: "c1", content: TEXT };

assert.equal(estimateContextTokens([]), 0);
assert.equal(estimateContextTokens([user, plain]), 8, "没有 usage：全部估算");
assert.equal(estimateContextTokens([user, withUsage]), 120, "usage 已经包含它之前的消息，不再重复估算");
assert.equal(estimateContextTokens([user, withUsage, toolResult, user]), 128, "usage 之后的消息要加上估算");
const older: Message = { role: "assistant", content: TEXT, usage: { inputTokens: 5, outputTokens: 1 } };
assert.equal(estimateContextTokens([older, user, withUsage]), 120, "用最后一条 usage，不是第一条");

// ---- shouldCompact：严格大于 contextWindow - reserveTokens ----

const window: CompactionSettings = { contextWindow: 100, reserveTokens: 10, keepRecentTokens: 10 };
assert.equal(shouldCompact(90, window), false, "刚好等于阈值不压缩");
assert.equal(shouldCompact(91, window), true);
assert.equal(shouldCompact(0, window), false);

// ---- prepareCompaction：攒够 keepRecentTokens 后切在最近的 user 消息上 ----

// keepRecentTokens = 10，每条 4 个 token：a3(4) → u3(8，记为切点) → a2(12，够了)
const settings: CompactionSettings = { contextWindow: 100, reserveTokens: 10, keepRecentTokens: 10 };
const round1: SessionEntry[] = [msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant"), msg("u3", "user"), msg("a3", "assistant")];

assert.deepEqual(summarize(round1, settings), { firstKeptEntryId: "u3", roles: "uaua", previousSummary: undefined });

// 只有一轮：切点前面没有可总结的内容
assert.equal(prepareCompaction(round1.slice(0, 2), settings), undefined);
assert.equal(prepareCompaction([], settings), undefined);

// 保留的原文还不够 keepRecentTokens：不压缩
assert.equal(prepareCompaction(round1, { ...settings, keepRecentTokens: 1000 }), undefined);

// 切点只落在 user 上：一轮内有工具调用时，assistant 和 tool 结果跟着它们的 user 一起保留
const withTools: SessionEntry[] = [
    msg("u1", "user"), msg("a1", "assistant"),
    msg("u2", "user"),
    { type: "message", id: "a2", timestamp: "0", message: { role: "assistant", content: TEXT, toolCalls: [{ id: "c1", name: "t", arguments: {} }] } },
    { type: "message", id: "t2", timestamp: "0", message: { role: "tool", toolCallId: "c1", content: TEXT } },
    msg("a2b", "assistant"),
];
const toolCut = prepareCompaction(withTools, settings);
assert.equal(toolCut?.firstKeptEntryId, "u2", "累计够数时停在 tool 结果上，也要往前退到这一轮的 user");
assert.deepEqual(toolCut?.messagesToSummarize.map((m) => m.role), ["user", "assistant"]);

// ---- 已经压缩过：从上一次保留的第一条开始，带上旧摘要 ----

// 上一次的保留段 u3 a3 不在旧摘要里，这次必须一起总结，否则会丢
const round2: SessionEntry[] = [...round1, compaction("C1", "S1", "u3"), msg("u4", "user"), msg("a4", "assistant"), msg("u5", "user"), msg("a5", "assistant")];
const second = prepareCompaction(round2, settings);
assert.equal(second?.firstKeptEntryId, "u5");
assert.equal(second?.previousSummary, "S1");
assert.deepEqual(second?.messagesToSummarize.map((m) => m.role), ["user", "assistant", "user", "assistant"]);

// 连续压缩两次：只看最后一条 compaction
const round3: SessionEntry[] = [...round2, compaction("C2", "S2", "u5"), msg("u6", "user"), msg("a6", "assistant"), msg("u7", "user"), msg("a7", "assistant")];
assert.deepEqual(summarize(round3, settings), { firstKeptEntryId: "u7", roles: "uaua", previousSummary: "S2" });

// 刚压缩完、还没有新消息：没有可总结的内容
assert.equal(prepareCompaction([...round1, compaction("C1", "S1", "u3")], settings), undefined);

// 上一次的 firstKeptEntryId 找不到：从头开始总结（可能重复，但不丢原文）
const lost: SessionEntry[] = [...round1, compaction("C1", "S1", "missing"), msg("u4", "user"), msg("a4", "assistant")];
assert.deepEqual(summarize(lost, settings), { firstKeptEntryId: "u4", roles: "uauaua", previousSummary: "S1" });

// tokensBefore：按当前上下文估算（没有 usage 时 = 全部消息估算）
assert.equal(prepareCompaction(round1, settings)?.tokensBefore, 24);

// ---- serializeConversation：转成带角色标记的文字，工具结果截断，只在出错时标 error ----

const transcript = serializeConversation([
    { role: "system", content: "SYSTEM PROMPT" },
    { role: "user", content: "读一下 a.ts" },
    { role: "assistant", content: "好的", toolCalls: [{ id: "c1", name: "read", arguments: { path: "a.ts" } }] },
    { role: "tool", toolCallId: "c1", content: "y".repeat(TOOL_RESULT_MAX_CHARS + 500) },
    { role: "tool", toolCallId: "c2", content: "boom", isError: true },
]);
assert.ok(!transcript.includes("SYSTEM PROMPT"), "不输出 system 消息");
assert.ok(transcript.includes("[USER]\n读一下 a.ts"));
assert.ok(transcript.includes('<tool_call name="read" id="c1">{"path":"a.ts"}</tool_call>'));
assert.ok(transcript.includes('[TOOL_RESULT id="c1"]\n'), "正常结果不带 error 标记");
assert.ok(transcript.includes("[... 500 more characters truncated]"));
assert.ok(!transcript.includes("y".repeat(TOOL_RESULT_MAX_CHARS + 1)), "超出的部分被截掉");
assert.ok(transcript.includes('[TOOL_RESULT id="c2" error]\nboom'));

// ---- generateSummary：用假的 streamFn，不联网 ----

/** 返回固定最终消息的 streamFn，并记下收到的请求。 */
function fakeStream(final: AssistantMessage, type: "done" | "error" = "done") {
    const requests: CompletionRequest[] = [];
    const streamFn: StreamFn = async function* (request) {
        requests.push(request);
        yield { type: "start", message: { role: "assistant", content: "" } };
        if (type === "done") {
            yield { type: "done", message: final, stopReason: final.stopReason ?? "end_turn" };
        } else {
            yield { type: "error", message: final, stopReason: final.stopReason === "aborted" ? "aborted" : "error" };
        }
    };
    return { streamFn, requests };
}
const toSummarize: Message[] = [{ role: "user", content: "hello" }, { role: "assistant", content: "hi" }];
const base = { model: "m", messages: toSummarize };

// 成功：返回 trim 后的摘要；请求不带 tools；有 system prompt，对话放在 <conversation> 里
const ok = fakeStream({ role: "assistant", content: "  ## Goal\nsay hi  \n", stopReason: "end_turn" });
assert.equal(await generateSummary({ ...base, streamFn: ok.streamFn }), "## Goal\nsay hi");
const okRequest = ok.requests[0];
assert.ok(okRequest);
assert.equal(okRequest.tools, undefined, "摘要请求不带 tools");
assert.equal(okRequest.messages[0]?.role, "system");
assert.match(okRequest.messages[1]?.content ?? "", /<conversation>\n\[USER\]\nhello/);
assert.doesNotMatch(okRequest.messages[1]?.content ?? "", /<previous-summary>/, "没有旧摘要时不加这一段");

// 有旧摘要：放进 <previous-summary>，并要求在它的基础上更新
const update = fakeStream({ role: "assistant", content: "new", stopReason: "end_turn" });
await generateSummary({ ...base, streamFn: update.streamFn, previousSummary: "OLD" });
const updateContent = update.requests[0]?.messages[1]?.content ?? "";
assert.match(updateContent, /<previous-summary>\nOLD\n<\/previous-summary>/);
assert.match(updateContent, /Update the summary/);

// 失败：error 事件，错误信息里带上 provider 的原因
await assert.rejects(
    generateSummary({ ...base, streamFn: fakeStream({ role: "assistant", content: "", stopReason: "error", errorMessage: "rate limited" }, "error").streamFn }),
    /rate limited/,
);
// 失败：done 事件自带失败的 stopReason
await assert.rejects(
    generateSummary({ ...base, streamFn: fakeStream({ role: "assistant", content: "partial", stopReason: "aborted" }).streamFn }),
    /aborted/,
);
// 失败：带了 toolCalls
await assert.rejects(
    generateSummary({ ...base, streamFn: fakeStream({ role: "assistant", content: "x", stopReason: "tool_use", toolCalls: [{ id: "c", name: "t", arguments: {} }] }).streamFn }),
    /不应调用工具/,
);
// 失败：内容只有空白
await assert.rejects(
    generateSummary({ ...base, streamFn: fakeStream({ role: "assistant", content: "  \n ", stopReason: "end_turn" }).streamFn }),
    /摘要为空/,
);
// 失败：流里没有 done / error
const silent: StreamFn = async function* () {
    yield { type: "start", message: { role: "assistant", content: "" } };
};
await assert.rejects(generateSummary({ ...base, streamFn: silent }), /没有返回结果/);
// 失败：已经中止，即使 streamFn 正常给出了 done
const aborted = new AbortController();
aborted.abort();
await assert.rejects(
    generateSummary({ ...base, streamFn: fakeStream({ role: "assistant", content: "ok", stopReason: "end_turn" }).streamFn, signal: aborted.signal }),
    /中止/,
);
// streamFn 自己抛的异常原样传出
const throwing: StreamFn = async function* () {
    throw new Error("fetch failed");
};
await assert.rejects(generateSummary({ ...base, streamFn: throwing }), /fetch failed/);

// 和 mock provider 连起来：mock 把不带 tools 的请求当成压缩请求，返回固定摘要
const mock = createMockApi({ script: [] });
assert.match(await generateSummary({ ...base, streamFn: (request) => mock.stream(request) }), /\[mock summary\]/);

// ---- buildContext：firstKeptEntryId 找不到时不保留旧原文，只用“摘要 + 压缩之后的消息” ----
{
    const entries: SessionEntry[] = [msg("u1", "user"), msg("a1", "assistant"), compaction("c1", "S1", "missing"), msg("u2", "user")];
    const context = buildContext(entries);
    assert.equal(context.length, 2, "不能用 -1 去 slice，把压缩前的原文带回来");
    assert.match(context[0]?.content ?? "", /<summary>\nS1\n<\/summary>/);
    assert.equal(context[1], (entries[3] as MessageEntry).message);
}

// ---- resolveCompactionSettings：补全默认值；窗口小时按比例缩小没给的值；检查取值 ----
assert.deepEqual(resolveCompactionSettings(), DEFAULT_COMPACTION_SETTINGS, "默认窗口下默认值不变");
assert.deepEqual(resolveCompactionSettings({ contextWindow: 4000 }), { contextWindow: 4000, reserveTokens: 1000, keepRecentTokens: 1000 });
{
    // 小窗口：保留的原文要低于阈值，否则每轮都会真正压缩一次
    const small = resolveCompactionSettings({ contextWindow: 32000 });
    assert.ok(small.keepRecentTokens < small.contextWindow - small.reserveTokens);
}
// 显式给的值不缩放；值为 undefined 的键当作没给
assert.equal(resolveCompactionSettings({ contextWindow: 4000, keepRecentTokens: 3000 }).keepRecentTokens, 3000);
assert.deepEqual(resolveCompactionSettings({ contextWindow: undefined }), DEFAULT_COMPACTION_SETTINGS);
for (const bad of [{ contextWindow: 0 }, { contextWindow: -5 }, { contextWindow: 1.5 }, { contextWindow: Number.NaN }, { keepRecentTokens: 0 }]) {
    assert.throws(() => resolveCompactionSettings(bad), /必须是正整数/, JSON.stringify(bad));
}
assert.throws(() => resolveCompactionSettings({ contextWindow: 1000, reserveTokens: 1000 }), /必须小于 contextWindow/);
// 窗口太小，按比例算出 0：也报错，而不是变成“每轮都压缩”
assert.throws(() => resolveCompactionSettings({ contextWindow: 3 }), /必须是正整数/);

console.log("compaction smoke ok");
