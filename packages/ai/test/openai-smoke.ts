/**
 * OpenAI 流式 translator 的异常路径：用假的 fetch 喂一段 SSE，不联网。
 * 重点是“不完整的回复不能被当成成功”：缺 finish_reason、tool 参数 JSON 被截断、不认识的 finish_reason 都要报错；
 * chunk 带 error 时要报出其中的真实错误信息。
 */
import assert from "node:assert/strict";
import { createOpenAiApi, type StreamEvent } from "../src/index.ts";

/** 把若干个 data 行拼成 SSE 文本；每个事件之间空一行。 */
function sse(...data: Array<object | string>): string {
    return data.map((d) => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`).join("");
}

const textChunk = (content: string) => ({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const finishChunk = (reason: string) => ({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
const toolChunk = (args: string, first = false) => ({
    choices: [{
        index: 0,
        delta: {
            tool_calls: [{
                index: 0,
                ...(first ? { id: "call-1" } : {}),
                function: { ...(first ? { name: "echo" } : {}), arguments: args },
            }],
        },
        finish_reason: null,
    }],
});

/** 流中出错的最后一个 chunk（OpenRouter 的形状）：finish_reason 是 "error"，真实信息在顶层的 error 对象里。 */
const errorChunk = (message: string) => ({
    choices: [{ index: 0, delta: {}, finish_reason: "error" }],
    error: { message },
});
/** 只有 error、没有 choices 的 chunk：有些服务出错时这样发。 */
const errorOnlyChunk = (message: string) => ({ error: { message } });

const realFetch = globalThis.fetch;

/** 用给定的 SSE 文本跑一次 stream()，收集事件；抛错时返回错误。 */
async function run(body: string): Promise<{ events: StreamEvent[]; error?: Error }> {
    globalThis.fetch = (async () => new Response(body, { status: 200 })) as typeof fetch;
    const api = createOpenAiApi({ name: "fake", baseURL: "http://localhost", apiKey: "k" });
    const events: StreamEvent[] = [];
    try {
        for await (const event of api.stream({ model: "m", messages: [{ role: "user", content: "hi" }] })) {
            events.push(event);
        }
        return { events };
    } catch (error) {
        return { events, error: error as Error };
    } finally {
        globalThis.fetch = realFetch;
    }
}

{
    // 正常：文字 + finish_reason stop + [DONE]
    const { events, error } = await run(sse(textChunk("hel"), textChunk("lo"), finishChunk("stop"), "[DONE]"));
    assert.equal(error, undefined);
    const done = events.at(-1);
    assert.equal(done?.type, "done");
    if (done?.type === "done") {
        assert.equal(done.stopReason, "end_turn");
        assert.equal(done.message.content, "hello");
    }
}

{
    // 正常：tool call 参数分两段到达
    const { events, error } = await run(
        sse(toolChunk('{"text":', true), toolChunk('"hi"}'), finishChunk("tool_calls"), "[DONE]"),
    );
    assert.equal(error, undefined);
    const done = events.at(-1);
    assert.equal(done?.type === "done" ? done.stopReason : undefined, "tool_use");
    assert.deepEqual(done?.type === "done" ? done.message.toolCalls : undefined, [
        { id: "call-1", name: "echo", arguments: { text: "hi" } },
    ]);
}

{
    // 连接中途断开：没有 finish_reason 也没有 [DONE]，不能当成 end_turn
    const { events, error } = await run(sse(textChunk("half an ans")));
    assert.match(error?.message ?? "", /stream ended before finish_reason/);
    assert.ok(!events.some((e) => e.type === "done"));
}

{
    // 收到 [DONE] 但从没给过 finish_reason：同样是不完整的回复
    const { error } = await run(sse(textChunk("text"), "[DONE]"));
    assert.match(error?.message ?? "", /stream ended before finish_reason/);
}

{
    // tool 参数 JSON 被截断：报错，不能变成 {} 去执行
    const { events, error } = await run(sse(toolChunk('{"text":', true), finishChunk("tool_calls"), "[DONE]"));
    assert.match(error?.message ?? "", /tool call echo: arguments are not valid JSON/);
    assert.ok(!events.some((e) => e.type === "tool_use_end" || e.type === "done"));
}

{
    // 不认识的 finish_reason（比如服务端资源不足被截断）：报错，不当成正常结束
    const { error } = await run(sse(textChunk("text"), finishChunk("insufficient_system_resource"), "[DONE]"));
    assert.match(error?.message ?? "", /unexpected finish_reason: insufficient_system_resource/);
}

{
    // chunk 顶层带 error 对象，同时 finish_reason 是 "error"（OpenRouter 流中出错）：报出真实的错误信息
    const { events, error } = await run(sse(textChunk("half"), errorChunk("Provider disconnected"), "[DONE]"));
    assert.match(error?.message ?? "", /fake: Provider disconnected/);
    assert.ok(!events.some((e) => e.type === "done"), "出错时不能发 done");
}

{
    // 只有 error、没有 choices：不能被“没有 choice 就跳过”吞掉，否则只会报 stream ended before finish_reason
    const { events, error } = await run(sse(textChunk("half"), errorOnlyChunk("rate limited"), "[DONE]"));
    assert.match(error?.message ?? "", /fake: rate limited/);
    assert.ok(!events.some((e) => e.type === "done"), "出错时不能发 done");
}

{
    // error 本身是字符串
    const { error } = await run(sse(textChunk("half"), { error: "quota exceeded" }, "[DONE]"));
    assert.match(error?.message ?? "", /fake: quota exceeded/);
}

{
    // error 既不是字符串、也没有字符串 message：把整个 error 对象输出，至少能看到原始内容
    const { error } = await run(sse(textChunk("half"), { error: { code: 502 } }, "[DONE]"));
    assert.match(error?.message ?? "", /fake: \{"code":502\}/);
}

{
    // 旧版 function calling 的真实格式：delta.function_call（没有 id 和 index），finish_reason 为 "function_call"。
    // 要解析成一个 tool call，不能变成“正常结束、空回复”
    const legacyChunk = (fc: { name?: string; arguments: string }, finish: string | null = null) => ({
        choices: [{ index: 0, delta: { function_call: fc }, finish_reason: finish }],
    });
    const { events, error } = await run(
        sse(legacyChunk({ name: "echo", arguments: '{"text":' }), legacyChunk({ arguments: '"hi"}' }), finishChunk("function_call"), "[DONE]"),
    );
    assert.equal(error, undefined);
    const done = events.at(-1);
    assert.equal(done?.type === "done" ? done.stopReason : undefined, "tool_use");
    const calls = done?.type === "done" ? done.message.toolCalls : undefined;
    assert.equal(calls?.length, 1);
    assert.equal(calls?.[0]?.name, "echo");
    assert.deepEqual(calls?.[0]?.arguments, { text: "hi" });
    assert.ok(calls?.[0]?.id, "旧版调用没有 id，要生成一个，tool result 才能对应上");
    assert.deepEqual(
        events.filter((e) => e.type.startsWith("tool_use_")).map((e) => e.type),
        ["tool_use_start", "tool_use_delta", "tool_use_delta", "tool_use_end"],
    );
}

{
    // 非流式 complete()：message.function_call 同样解析成 tool call
    globalThis.fetch = (async () =>
        Response.json({
            choices: [{
                message: { role: "assistant", content: null, function_call: { name: "echo", arguments: '{"text":"hi"}' } },
                finish_reason: "function_call",
            }],
        })) as typeof fetch;
    try {
        const api = createOpenAiApi({ name: "fake", baseURL: "http://localhost", apiKey: "k" });
        const response = await api.complete({ model: "m", messages: [{ role: "user", content: "hi" }] });
        assert.equal(response.stopReason, "tool_use");
        assert.equal(response.message.toolCalls?.[0]?.name, "echo");
        assert.deepEqual(response.message.toolCalls?.[0]?.arguments, { text: "hi" });
        assert.ok(response.message.toolCalls?.[0]?.id);
    } finally {
        globalThis.fetch = realFetch;
    }
}

console.log("openai smoke ok");
