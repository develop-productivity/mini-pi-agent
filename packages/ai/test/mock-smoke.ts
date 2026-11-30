import assert from "node:assert/strict";
import { Type } from "typebox";
import {
    apiConfigFromEnv,
    createApi,
    createMockApi,
    type Message,
    type StreamEvent,
    type ToolSpec,
} from "../src/index.ts";

const api = createMockApi({
    script: [
        {
            text: "Checking the time.\n",
            toolCalls: [{ name: "get_current_time", arguments: {} }],
        },
        { text: "The tool result arrived.\n" },
    ],
});
const tools: ToolSpec[] = [
    {
        name: "get_current_time",
        description: "Get the current time",
        parameters: Type.Object({}),
    },
];
const messages: Message[] = [{ role: "user", content: "现在几点？" }];

const first = await api.complete({ model: "mock", messages, tools });
assert.equal(first.stopReason, "tool_use");
const call = first.message.toolCalls?.[0];
assert.ok(call);
assert.equal(call.name, "get_current_time");

messages.push(first.message, {
    role: "tool",
    toolCallId: call.id,
    content: "2026-11-01",
});
const second = await api.complete({ model: "mock", messages, tools });
assert.equal(second.stopReason, "end_turn");
assert.match(second.message.content, /tool result arrived/i);

const streamed: string[] = [];
for await (const event of api.stream({ model: "mock", messages: [{ role: "user", content: "hello" }], tools })) {
    streamed.push(event.type);
}
assert.equal(streamed[0], "start");
assert.equal(streamed.at(-1), "done");
assert.ok(streamed.includes("text_delta"));

// ---- usage 跟着最终的 assistant 消息走（压缩靠它算上下文大小）----

// mock：complete 和 stream 的最终消息都带 usage，和 response 上的是同一份数字
assert.ok(first.message.usage, "mock complete 的消息应带 usage");
assert.deepEqual(first.message.usage, first.usage);
let mockDone: StreamEvent | undefined;
for await (const event of api.stream({ model: "mock", messages: [{ role: "user", content: "hello" }], tools })) {
    if (event.type === "done") mockDone = event;
}
assert.ok(mockDone?.type === "done");
assert.ok(mockDone.message.usage, "mock stream 的 done 消息应带 usage");

/** 用替身 fetch 返回固定的响应体，不联网。 */
async function withFakeFetch<T>(body: string, run: () => Promise<T>): Promise<T> {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(body)) as typeof fetch;
    try {
        return await run();
    } finally {
        globalThis.fetch = realFetch;
    }
}
const openai = createApi({ provider: "openai", apiKey: "k" });
const hi = { model: "m", messages: [{ role: "user", content: "hi" }] satisfies Message[] };

// OpenAI complete：provider 返回了 usage → response 和 message 上都有，而且是包在 usage 字段里
const completed = await withFakeFetch(
    JSON.stringify({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 3 },
    }),
    () => openai.complete(hi),
);
assert.deepEqual(completed.usage, { inputTokens: 12, outputTokens: 3 });
assert.deepEqual(completed.message.usage, { inputTokens: 12, outputTokens: 3 });
assert.ok(!("inputTokens" in completed), "usage 的字段不能被展开到 response 最外层");

// OpenAI complete：provider 没返回 usage → 不编造（不能是 0），也不留 usage 这个键
const noUsage = await withFakeFetch(
    JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
    () => openai.complete(hi),
);
assert.ok(!("usage" in noUsage), "没有 usage 时 response 不应有 usage 键");
assert.ok(!("usage" in noUsage.message), "没有 usage 时 message 不应有 usage 键");

// OpenAI stream：usage 单独在最后一块（choices 为空），done 消息要带上它
function sse(...chunks: unknown[]): string {
    return [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
}
async function streamDone(body: string): Promise<Extract<StreamEvent, { type: "done" }>> {
    return withFakeFetch(body, async () => {
        let done: StreamEvent | undefined;
        for await (const event of openai.stream(hi)) {
            if (event.type === "done") done = event;
        }
        assert.ok(done?.type === "done");
        return done;
    });
}
const textChunk = { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] };
const streamedWithUsage = await streamDone(sse(textChunk, { choices: [], usage: { prompt_tokens: 7, completion_tokens: 1 } }));
assert.equal(streamedWithUsage.message.content, "ok");
assert.deepEqual(streamedWithUsage.message.usage, { inputTokens: 7, outputTokens: 1 });
const streamedNoUsage = await streamDone(sse(textChunk));
assert.ok(!("usage" in streamedNoUsage.message), "stream 没有 usage 时 done 消息不应有 usage 键");

// ---- provider 配置：只有 apiConfigFromEnv 读环境变量，测试注入假 env，不碰 process.env ----

assert.deepEqual(apiConfigFromEnv({}), { provider: "openai", baseURL: "https://api.openai.com/v1" });
assert.deepEqual(apiConfigFromEnv({ PROVIDER: "mock" }), { provider: "mock" });
assert.deepEqual(apiConfigFromEnv({ PROVIDER: "deepseek", DEEPSEEK_API_KEY: "k" }), {
    provider: "deepseek",
    baseURL: "https://api.deepseek.com",
    apiKey: "k",
});
assert.equal(
    apiConfigFromEnv({ PROVIDER: "deepseek", DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "http://proxy" }).baseURL,
    "http://proxy",
);
// 表里没有的 provider：按 OpenAI 兼容处理，读 OPENAI_*
assert.deepEqual(apiConfigFromEnv({ PROVIDER: "groq", OPENAI_API_KEY: "x" }), {
    provider: "groq",
    baseURL: "https://api.openai.com/v1",
    apiKey: "x",
});
const openrouter = apiConfigFromEnv({ PROVIDER: "openrouter", OPENROUTER_API_KEY: "r" });
assert.equal(openrouter.baseURL, "https://openrouter.ai/api/v1");
assert.equal(openrouter.headers, undefined); // 默认头在 provider 表里，不在配置里
assert.deepEqual(
    apiConfigFromEnv({ PROVIDER: "openrouter", OPENROUTER_API_KEY: "r", OPENROUTER_APP_TITLE: "my-app" }).headers,
    { "X-Title": "my-app" },
);

// createApi 不读环境变量：显式配置缺 key 直接报错，报错里带变量名
assert.throws(() => createApi({ provider: "deepseek" }), /DEEPSEEK_API_KEY/);
assert.throws(() => createApi({ provider: "groq" }), /OPENAI_API_KEY/);
assert.equal(createApi({ provider: "deepseek", apiKey: "k" }).name, "deepseek");
assert.equal(createApi({ provider: "mock" }).name, "mock");

// 请求头：用替身 fetch 截获请求，不联网。显式配置 openrouter 也要带上拆分前的默认头
async function capturedHeaders(config: Parameters<typeof createApi>[0]): Promise<Record<string, string>> {
    const realFetch = globalThis.fetch;
    let headers: Record<string, string> = {};
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        headers = Object.fromEntries(new Headers(init?.headers).entries());
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    }) as typeof fetch;
    try {
        await createApi(config).complete({ model: "m", messages: [{ role: "user", content: "hi" }] });
    } finally {
        globalThis.fetch = realFetch;
    }
    return headers;
}
const explicitHeaders = await capturedHeaders({ provider: "openrouter", apiKey: "r" });
assert.equal(explicitHeaders["http-referer"], "http://localhost:3000");
assert.equal(explicitHeaders["x-title"], "mini-pi-agent");
const overridden = await capturedHeaders({ provider: "openrouter", apiKey: "r", headers: { "X-Title": "my-app" } });
assert.equal(overridden["x-title"], "my-app");
assert.equal(overridden["http-referer"], "http://localhost:3000");
assert.equal((await capturedHeaders({ provider: "deepseek", apiKey: "k" }))["x-title"], undefined);

console.log("ai smoke ok");
