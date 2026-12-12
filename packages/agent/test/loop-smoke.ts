import assert from "node:assert/strict";
import { Type } from "typebox";
import { createMockApi, type CompletionRequest, type Message, type MockStep, type StreamEvent } from "@mini-pi/ai";
import {
    Agent,
    AgentEventBus,
    createToolRegistry,
    defineTool,
    executeTool,
    type AgentEvent,
    type AfterToolCallHook,
    type BeforeToolCallHook,
    type ToolCallInfo,
} from "../src/index.ts";

let executions = 0;
const echoTool = defineTool({
    name: "echo",
    description: "Echo a string",
    parameters: Type.Object({ text: Type.String() }),
    execute: async ({ text }) => {
        executions += 1;
        return text;
    },
});

const registry = createToolRegistry([echoTool]);

const result = await executeTool(
    registry,
    "echo",
    { text: "hello" },
    { signal: new AbortController().signal },
);
assert.equal(result, "hello");
assert.equal(executions, 1);

const invalid = await executeTool(
    registry,
    "echo",
    {},
    { signal: new AbortController().signal },
);
assert.match(invalid, /^ERROR: Validation failed:/);
assert.equal(executions, 1);

const unknown = await executeTool(
    registry,
    "missing",
    {},
    { signal: new AbortController().signal },
);
assert.match(unknown, /unknown tool/);

// 已经中止的 signal：不执行工具（工具边界审查第 3 条）
const abortedController = new AbortController();
abortedController.abort();
const skippedResult = await executeTool(registry, "echo", { text: "x" }, { signal: abortedController.signal });
assert.equal(skippedResult, "ERROR: Operation aborted");
assert.equal(executions, 1);

const listenerErrors: unknown[] = [];
const bus = new AgentEventBus((error) => listenerErrors.push(error));
bus.subscribe(() => {
    throw new Error("broken observer");
});
let received = 0;
bus.subscribe(() => {
    received += 1;
});
await bus.emit({ type: "turn_start", turn: 1 }, new AbortController().signal);
assert.equal(received, 1);
assert.equal(listenerErrors.length, 1);

// ---- Agent + mock stream：完整跑一次"请求工具 → 执行 → 回填 → 最终回复" ----

function createAgent(script: MockStep[], onEcho?: (agent: Agent) => void) {
    const api = createMockApi({ script });
    const tool = defineTool({
        name: "echo",
        description: "Echo a string",
        parameters: Type.Object({ text: Type.String() }),
        execute: async ({ text }) => {
            onEcho?.(agent);
            return text;
        },
    });
    const agent: Agent = new Agent({
        streamFn: (req) => api.stream(req),
        tools: [tool],
        initialState: { model: "mock" },
    });
    return agent;
}

/** 把连续的 message_update 合并成一个，便于断言事件顺序。 */
function eventTypes(events: AgentEvent[]): string[] {
    const types: string[] = [];
    for (const event of events) {
        if (event.type === "message_update" && types.at(-1) === "message_update") continue;
        types.push(event.type);
    }
    return types;
}

const callEcho: MockStep = { text: "Calling echo.", toolCalls: [{ name: "echo", arguments: { text: "hi" } }] };

{
    const agent = createAgent([callEcho, { text: "Done." }]);
    assert.deepEqual(agent.listTools().map((tool) => tool.name), ["echo"]);

    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
        events.push(event);
    });
    await agent.prompt("hello");

    assert.deepEqual(eventTypes(events), [
        "agent_start",
        "message_start", "message_end",                        // user prompt
        "turn_start",
        "message_start", "message_update", "message_end",      // assistant + toolCalls
        "tool_execution_start", "tool_execution_end",
        "message_start", "message_end",                        // tool result
        "turn_end",
        "turn_start",
        "message_start", "message_update", "message_end",      // final assistant
        "turn_end",
        "agent_end",
    ]);
    assert.deepEqual(agent.state.messages.map((m) => m.role), ["user", "assistant", "tool", "assistant"]);
    assert.equal(agent.state.messages[2]?.content, "hi");
    assert.equal(agent.state.isRunning, false);
    assert.equal(agent.state.pendingToolCalls.size, 0);

    // 第二次 prompt 带着之前的历史：mock 脚本已用完，会回显最后一条 user 消息。
    await agent.prompt("again");
    assert.deepEqual(agent.state.messages.map((m) => m.role), [
        "user", "assistant", "tool", "assistant", "user", "assistant",
    ]);
    assert.match(agent.state.messages[5]?.content ?? "", /again/);
}

{
    // streamFn 抛错：仍然要补齐 message_start/message_end、turn_end、agent_end。
    const agent = new Agent({
        streamFn: async function* () {
            yield { type: "start", message: { role: "assistant", content: "" } };
            yield { type: "text_delta", delta: "partial" };
            throw new Error("stream failed");
        },
        initialState: { model: "mock" },
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
        events.push(event);
    });
    await agent.prompt("hello");

    const last = agent.state.messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(last?.stopReason, "error");
    assert.equal(last?.errorMessage, "stream failed");
    assert.deepEqual(eventTypes(events).slice(-2), ["turn_end", "agent_end"]);
}

{
    // stream 没有 done/error：按 error 收尾。
    const agent = new Agent({
        streamFn: async function* () {
            yield { type: "start", message: { role: "assistant", content: "" } };
            yield { type: "text_delta", delta: "partial" };
        },
        initialState: { model: "mock" },
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
        events.push(event);
    });
    await agent.prompt("hello");

    const last = agent.state.messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(last?.stopReason, "error");
    assert.match(last?.errorMessage ?? "", /without a done or error event/);
    assert.equal(eventTypes(events).at(-1), "agent_end");
}

{
    // 模型流开始后 abort：仍然要有 message_end、turn_end、agent_end。
    const agent = new Agent({
        streamFn: async function* (request) {
            yield { type: "start", message: { role: "assistant", content: "" } };
            if (request.signal?.aborted) throw new Error("aborted");
            yield { type: "text_delta", delta: "should not stream" };
        },
        initialState: { model: "mock" },
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
        events.push(event);
        if (event.type === "message_start" && event.message.role === "assistant") {
            agent.abort();
        }
    });
    await agent.prompt("hello");

    const last = agent.state.messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(last?.stopReason, "aborted");
    assert.deepEqual(eventTypes(events).slice(-2), ["turn_end", "agent_end"]);
}

{
    // steering：工具执行期间插话，注入在 tool result 之后、下一次模型调用之前。
    let steered = false;
    const agent = createAgent([callEcho, { text: "Saw the steer." }], (a) => {
        if (!steered) a.steer("stop and summarize");
        steered = true;
    });
    await agent.prompt("hello");
    assert.deepEqual(
        agent.state.messages.map((m) => `${m.role}:${m.role === "user" ? m.content : ""}`),
        ["user:hello", "assistant:", "tool:", "user:stop and summarize", "assistant:"],
    );
}

{
    // follow-up：只在模型本来要停下时才注入，之后再跑一轮。
    let queued = false;
    const agent = createAgent([callEcho, { text: "First answer." }, { text: "Follow-up answer." }], (a) => {
        if (!queued) a.followUp("one more thing");
        queued = true;
    });
    await agent.prompt("hello");
    assert.deepEqual(
        agent.state.messages.map((m) => `${m.role}:${m.role === "user" ? m.content : ""}`),
        ["user:hello", "assistant:", "tool:", "assistant:", "user:one more thing", "assistant:"],
    );
    assert.equal(agent.state.messages.at(-1)?.content, "Follow-up answer.");
}

{
    // abort：工具执行中先插话再中止。这一轮收尾后 loop 不再取队列，插话留在队列里等上层处理。
    const agent = createAgent([callEcho, { text: "should not be reached" }], (a) => {
        a.steer("stale");
        a.followUp("later");
        a.abort();
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
        events.push(event);
    });
    await agent.prompt("hello");
    assert.deepEqual(agent.state.messages.map((m) => m.role), ["user", "assistant", "tool"]);
    assert.deepEqual(eventTypes(events).slice(-2), ["turn_end", "agent_end"]);
    assert.equal(agent.hasQueuedMessages(), true);

    const cleared = agent.clearAllQueues();
    assert.deepEqual(cleared.steering.map((m) => m.content), ["stale"]);
    assert.deepEqual(cleared.followUp.map((m) => m.content), ["later"]);
    assert.equal(agent.hasQueuedMessages(), false);
}

{
    // 同一时间只能有一个运行。
    const agent = createAgent([{ text: "ok" }]);
    const running = agent.prompt("first");
    await assert.rejects(() => agent.prompt("second"), /already processing/);
    await running;
}

// ---- 流式生命周期审查第 1、2 条：abort / error 之后不能留下没有结果的 tool call ----

/** 每个 assistant 的 tool call，后面都必须有一条同 id 的 tool result。 */
function assertNoDanglingToolCalls(messages: readonly Message[]): void {
    const answered = new Set(messages.flatMap((m) => (m.role === "tool" ? [m.toolCallId] : [])));
    for (const m of messages) {
        if (m.role !== "assistant") continue;
        for (const call of m.toolCalls ?? []) {
            assert.ok(answered.has(call.id), `tool call ${call.id} 没有对应的 tool result`);
        }
    }
}

/** 用自定义的流构造 Agent；stream 拿到 agent，便于在流的中途 abort。 */
function createStreamAgent(stream: (agent: Agent, request: CompletionRequest) => AsyncIterable<StreamEvent>) {
    const agent: Agent = new Agent({
        streamFn: (request) => stream(agent, request),
        tools: [echoTool],
        initialState: { model: "mock" },
    });
    return agent;
}

const echoCall = { id: "call-1", name: "echo", arguments: { text: "hi" } };

{
    // 第 1 条：输出一段文字后 abort，但 provider 不检查 signal，照样继续发增量和带 toolCalls 的 done
    let calls = 0;
    const requests: CompletionRequest[] = [];
    const agent = createStreamAgent(async function* (a, request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
            yield { type: "start", message: { role: "assistant", content: "" } };
            yield { type: "text_delta", delta: "partial" };
            a.abort();
            yield { type: "text_delta", delta: " more" };
            yield {
                type: "done",
                message: { role: "assistant", content: "partial more", toolCalls: [echoCall] },
                stopReason: "tool_use",
            };
            return;
        }
        yield { type: "done", message: { role: "assistant", content: "fresh" }, stopReason: "end_turn" };
    });
    const events: AgentEvent[] = [];
    agent.subscribe((event) => {
        events.push(event);
    });
    const before = executions;
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "aborted");
    assert.equal(last?.content, "partial", "中止后的增量不能再拼进消息");
    assert.equal(last?.role === "assistant" ? last.toolCalls : "n/a", undefined);
    assert.equal(events.filter((e) => e.type === "message_update").length, 1, "中止后不能再发 message_update");
    assert.equal(executions, before, "中止后不能执行工具");
    assert.ok(!events.some((e) => e.type === "tool_execution_start"));
    assertNoDanglingToolCalls(agent.state.messages);

    // 用户决定：失败的回答保留已输出的文字发给模型，只去掉 toolCalls
    await agent.prompt("continue");
    const sent = requests[1]?.messages ?? [];
    assert.deepEqual(sent.map((m) => `${m.role}:${m.content}`), ["user:hello", "assistant:partial", "user:continue"]);
    assert.ok(!sent.some((m) => m.role === "assistant" && m.toolCalls));
}

{
    // 第 2 条 a：流到一半的 tool call 之后 provider 抛错，失败消息不能带 toolCalls
    const agent = createStreamAgent(async function* () {
        yield { type: "start", message: { role: "assistant", content: "" } };
        yield { type: "tool_use_start", index: 0, id: "call-1", name: "echo" };
        yield { type: "tool_use_delta", index: 0, deltaJson: '{"text":' };
        throw new Error("boom");
    });
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.equal(last?.role === "assistant" ? last.errorMessage : undefined, "boom");
    assert.equal(last?.role === "assistant" ? last.toolCalls : "n/a", undefined);
    assertNoDanglingToolCalls(agent.state.messages);
}

{
    // 第 2 条 a（provider 的 error 事件）：带来的消息里有 toolCalls，也要去掉
    const agent = createStreamAgent(async function* () {
        yield {
            type: "error",
            message: { role: "assistant", content: "", toolCalls: [echoCall], errorMessage: "rate limited" },
            stopReason: "error",
        };
    });
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.equal(last?.role === "assistant" ? last.toolCalls : "n/a", undefined);
    assertNoDanglingToolCalls(agent.state.messages);
}

{
    // 第 2 条 b：一轮两个工具，第一个执行时 abort，第二个不执行但必须有结果
    const twoCalls: MockStep = {
        text: "Calling twice.",
        toolCalls: [
            { name: "echo", arguments: { text: "first" } },
            { name: "echo", arguments: { text: "second" } },
        ],
    };
    const agent = createAgent([twoCalls, { text: "should not be reached" }], (a) => a.abort());
    await agent.prompt("hello");
    const messages = agent.state.messages;
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "tool", "tool"]);
    assert.equal(messages[2]?.content, "first");
    const skipped = messages[3];
    assert.equal(skipped?.role === "tool" ? skipped.isError : undefined, true);
    assert.equal(skipped?.content, "ERROR: Operation aborted");
    assertNoDanglingToolCalls(messages);
}

{
    // done 自带失败的 stopReason 且带着 toolCalls：同样去掉 toolCalls，不执行工具
    const before = executions;
    const agent = createStreamAgent(async function* () {
        yield {
            type: "done",
            message: { role: "assistant", content: "oops", toolCalls: [echoCall], stopReason: "error", errorMessage: "bad" },
            stopReason: "error",
        };
    });
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.equal(last?.role === "assistant" ? last.toolCalls : "n/a", undefined);
    assert.equal(executions, before);
    assertNoDanglingToolCalls(agent.state.messages);
}

{
    // tool 参数流到一半时 abort：不再处理后续事件，结果是没有 toolCalls 的 aborted 消息
    const before = executions;
    const agent = createStreamAgent(async function* (a) {
        yield { type: "start", message: { role: "assistant", content: "" } };
        yield { type: "tool_use_start", index: 0, id: "call-1", name: "echo" };
        a.abort();
        yield { type: "tool_use_delta", index: 0, deltaJson: '{"text":"hi"}' };
        yield { type: "tool_use_end", index: 0, id: "call-1", name: "echo", arguments: { text: "hi" } };
        yield { type: "done", message: { role: "assistant", content: "", toolCalls: [echoCall] }, stopReason: "tool_use" };
    });
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "aborted");
    assert.equal(last?.role === "assistant" ? last.toolCalls : "n/a", undefined);
    assert.equal(executions, before);
    assertNoDanglingToolCalls(agent.state.messages);
}

{
    // provider 先报错、随后才 abort：保留真实的错误信息；没有文字的失败消息下一次整条不发
    let calls = 0;
    const requests: CompletionRequest[] = [];
    const agent = createStreamAgent(async function* (a, request) {
        requests.push(request);
        calls += 1;
        if (calls === 1) {
            yield {
                type: "error",
                message: { role: "assistant", content: "", errorMessage: "rate limited" },
                stopReason: "error",
            };
            a.abort();
            return;
        }
        yield { type: "done", message: { role: "assistant", content: "ok" }, stopReason: "end_turn" };
    });
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.equal(last?.role === "assistant" ? last.errorMessage : undefined, "rate limited");
    await agent.prompt("again");
    assert.deepEqual(requests[1]?.messages.map((m) => m.role), ["user", "user"]);
}

{
    // 旧 session：修复前批处理中途 abort 存下的是正常的 assistant(tool_use, [a, b]) + tool(a)，b 没有结果。
    // 恢复后发请求时要给 b 补结果，并且紧跟在 tool(a) 后面；历史本身不改。
    const broken: Message[] = [
        { role: "user", content: "hello" },
        {
            role: "assistant",
            content: "Calling twice.",
            stopReason: "tool_use",
            toolCalls: [
                { id: "a", name: "echo", arguments: { text: "first" } },
                { id: "b", name: "echo", arguments: { text: "second" } },
            ],
        },
        { role: "tool", toolCallId: "a", content: "first" },
        // 再来一个同样悬空、后面直接跟 user 的调用
        { role: "assistant", content: "", stopReason: "tool_use", toolCalls: [{ id: "c", name: "echo", arguments: { text: "x" } }] },
    ];
    const requests: CompletionRequest[] = [];
    const agent: Agent = new Agent({
        streamFn: async function* (request) {
            requests.push(request);
            yield { type: "done", message: { role: "assistant", content: "ok" }, stopReason: "end_turn" };
        },
        tools: [echoTool],
        initialState: { model: "mock", messages: broken },
    });
    await agent.prompt("again");
    const sent = requests[0]?.messages ?? [];
    assert.deepEqual(
        sent.map((m) => (m.role === "tool" ? `tool:${m.toolCallId}:${m.content}` : m.role)),
        ["user", "assistant", "tool:a:first", "tool:b:ERROR: No result provided", "assistant", "tool:c:ERROR: No result provided", "user"],
    );
    assertNoDanglingToolCalls(sent);
    // 历史不改：补的结果只出现在请求里
    assert.equal(agent.state.messages.filter((m) => m.role === "tool").length, 1);
}

// ---- 流式生命周期审查第 3、6 条和第 2 轮的延后项 ----

{
    // 第 3 条：重复的 start 不能把已经累积的文字退回去，message_start 也只发一次
    const agent = createStreamAgent(async function* () {
        yield { type: "start", message: { role: "assistant", content: "" } };
        yield { type: "text_delta", delta: "hello" };
        yield { type: "start", message: { role: "assistant", content: "" } };
        yield { type: "text_delta", delta: " world" };
        yield { type: "done", message: { role: "assistant", content: "hello world" }, stopReason: "end_turn" };
    });
    const updates: string[] = [];
    let assistantStarts = 0;
    agent.subscribe((event) => {
        if (event.type === "message_update") updates.push(event.message.content);
        if (event.type === "message_start" && event.message.role === "assistant") assistantStarts += 1;
    });
    await agent.prompt("hello");
    assert.deepEqual(updates, ["hello", "hello world"]);
    assert.equal(assistantStarts, 1);
}

{
    // 流结束后的 abort 复核：done 已经收到、流还没结束时 abort，结果记为 aborted，不执行工具
    const before = executions;
    const agent = createStreamAgent(async function* (a) {
        yield { type: "done", message: { role: "assistant", content: "", toolCalls: [echoCall] }, stopReason: "tool_use" };
        a.abort();
    });
    await agent.prompt("hello");
    const last = agent.state.messages.at(-1);
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "aborted");
    assert.equal(last?.role === "assistant" ? last.toolCalls : "n/a", undefined);
    assert.equal(executions, before);
    assertNoDanglingToolCalls(agent.state.messages);
}

{
    // 中途 abort 后被跳过的工具：只补结果，不发 tool_execution_* 事件
    const twoCalls: MockStep = {
        text: "Calling twice.",
        toolCalls: [
            { name: "echo", arguments: { text: "first" } },
            { name: "echo", arguments: { text: "second" } },
        ],
    };
    const agent = createAgent([twoCalls, { text: "should not be reached" }], (a) => a.abort());
    const toolEvents: string[] = [];
    agent.subscribe((event) => {
        if (event.type.startsWith("tool_execution_")) toolEvents.push(event.type);
    });
    await agent.prompt("hello");
    assert.deepEqual(toolEvents, ["tool_execution_start", "tool_execution_end"], "只有第一个工具发了执行事件");
}

// ---- 工具调用前后的 hook（设计 2026-12-08-tool-call-hooks） ----

/** 一轮调用 echo、下一轮给出最终回复；记录 hook 看到的调用和工具事件。 */
function createHookAgent(hooks: {
    before?: (call: ToolCallInfo, agent: Agent) => ReturnType<BeforeToolCallHook>;
    after?: AfterToolCallHook;
    args?: Record<string, unknown>;
}) {
    const api = createMockApi({
        script: [{ text: "", toolCalls: [{ name: "echo", arguments: hooks.args ?? { text: "hi" } }] }, { text: "done" }],
    });
    const seen: { before: ToolCallInfo[]; after: Array<ToolCallInfo & { result: string; isError: boolean }> } = {
        before: [],
        after: [],
    };
    const agent: Agent = new Agent({
        streamFn: (request) => api.stream(request),
        tools: [echoTool],
        initialState: { model: "mock" },
        ...(hooks.before
            ? {
                  beforeToolCall: async (call: ToolCallInfo) => {
                      seen.before.push(call);
                      return hooks.before?.(call, agent);
                  },
              }
            : {}),
        afterToolCall: async (call, signal) => {
            seen.after.push(call);
            return hooks.after?.(call, signal);
        },
    });
    const toolEvents: AgentEvent[] = [];
    agent.subscribe((event) => {
        if (event.type === "tool_execution_start" || event.type === "tool_execution_end") toolEvents.push(event);
    });
    const toolResult = () => agent.state.messages.find((m) => m.role === "tool");
    return { agent, seen, toolEvents, toolResult };
}

{
    // 放行：before 返回 undefined，工具照常执行；两个 hook 看到的是同一份校验后的参数
    const before = executions;
    const { agent, seen, toolResult } = createHookAgent({ before: async () => undefined });
    await agent.prompt("hello");
    assert.equal(executions, before + 1);
    assert.equal(toolResult()?.content, "hi");
    assert.deepEqual(seen.before.map((c) => c.args), [{ text: "hi" }]);
    assert.equal(seen.before[0]?.toolName, "echo");
    assert.ok(seen.before[0]?.toolCallId);
    assert.deepEqual(seen.after.map((c) => [c.args, c.result, c.isError]), [[{ text: "hi" }, "hi", false]]);
}

{
    // hook 拿到的是校验、转换后的参数：模型给的数字 5 会被转成字符串 "5"
    const { agent, seen } = createHookAgent({ before: async () => undefined, args: { text: 5 } });
    await agent.prompt("hello");
    assert.deepEqual(seen.before[0]?.args, { text: "5" });
    assert.deepEqual(seen.after[0]?.args, { text: "5" }, "after 和 before 看到的参数一致");
}

{
    // 拦截：不执行；结果带原因；被拦截的调用照常有 start / end 事件；after hook 也看到了这个结果
    const before = executions;
    const { agent, seen, toolEvents, toolResult } = createHookAgent({ before: async () => ({ block: true, reason: "denied by user" }) });
    await agent.prompt("hello");
    assert.equal(executions, before, "被拦截的工具不能执行");
    assert.equal(toolResult()?.content, "ERROR: Blocked: denied by user");
    assert.equal(toolResult()?.role === "tool" ? toolResult()?.isError : undefined, true);
    assert.deepEqual(toolEvents.map((e) => e.type), ["tool_execution_start", "tool_execution_end"]);
    const end = toolEvents[1];
    assert.equal(end?.type === "tool_execution_end" ? end.isError : undefined, true);
    assert.deepEqual(seen.after.map((c) => [c.result, c.isError]), [["ERROR: Blocked: denied by user", true]]);
}

{
    // 拦截但没给原因：用默认说明，不留空
    const { agent, toolResult } = createHookAgent({ before: async () => ({ block: true }) });
    await agent.prompt("hello");
    assert.equal(toolResult()?.content, "ERROR: Blocked: tool call was blocked");
}

{
    // before 抛错：当成拦截（fail closed），不执行
    const before = executions;
    const { agent, toolResult } = createHookAgent({
        before: async () => {
            throw new Error("policy crashed");
        },
    });
    await agent.prompt("hello");
    assert.equal(executions, before);
    assert.equal(toolResult()?.content, "ERROR: beforeToolCall failed: policy crashed");
}

{
    // 等 before hook 的时候被 abort（比如等用户确认时按了 Ctrl+C）：hook 放行了也不执行
    const before = executions;
    const { agent, toolResult } = createHookAgent({
        before: async (_call, a) => {
            a.abort();
            return undefined;
        },
    });
    await agent.prompt("hello");
    assert.equal(executions, before);
    assert.equal(toolResult()?.content, "ERROR: Operation aborted");
}

{
    // 参数校验失败：不调 before（没有合法参数可确认），但调 after，after 看到的是模型给的原始参数
    const { agent, seen, toolResult } = createHookAgent({ before: async () => undefined, args: {} });
    await agent.prompt("hello");
    assert.equal(seen.before.length, 0);
    assert.match(toolResult()?.content ?? "", /^ERROR: Validation failed/);
    assert.deepEqual(seen.after[0]?.args, {});
    assert.equal(seen.after[0]?.isError, true);
}

{
    // after 只返回 result：result 被覆盖，isError 保持原值；事件和消息用的都是覆盖后的结果
    const { agent, toolEvents, toolResult } = createHookAgent({ after: async ({ result }) => ({ result: `[audited] ${result}` }) });
    await agent.prompt("hello");
    assert.equal(toolResult()?.content, "[audited] hi");
    assert.equal(toolResult()?.role === "tool" ? toolResult()?.isError : undefined, false);
    const end = toolEvents[1];
    assert.equal(end?.type === "tool_execution_end" ? end.result : undefined, "[audited] hi");
}

{
    // after 只返回 isError：把成功改成失败
    const { agent, toolResult } = createHookAgent({ after: async () => ({ isError: true }) });
    await agent.prompt("hello");
    assert.equal(toolResult()?.content, "hi");
    assert.equal(toolResult()?.role === "tool" ? toolResult()?.isError : undefined, true);
}

{
    // after 抛错：结果换成错误，不把原结果发出去
    const { agent, toolResult } = createHookAgent({
        after: async () => {
            throw new Error("redaction failed");
        },
    });
    await agent.prompt("hello");
    assert.equal(toolResult()?.content, "ERROR: afterToolCall failed: redaction failed");
    assert.equal(toolResult()?.role === "tool" ? toolResult()?.isError : undefined, true);
}

{
    // 响应 abort 的 before hook：等待时被中止、reject AbortError → 结果和第 5 步一样是 Operation aborted
    const before = executions;
    const { agent, toolResult } = createHookAgent({
        before: (_call, a) =>
            new Promise((_resolve, reject) => {
                setTimeout(() => {
                    a.abort();
                    reject(new DOMException("This operation was aborted", "AbortError"));
                }, 0);
            }),
    });
    await agent.prompt("hello");
    assert.equal(executions, before);
    assert.equal(toolResult()?.content, "ERROR: Operation aborted");
}

{
    // 参数校验本身抛错（schema 里有 JS 不认的正则）：转成 ERROR 结果，事件成对，不打断整轮
    const badTool = defineTool({
        name: "bad",
        description: "Tool with an invalid schema pattern",
        parameters: Type.Object({ text: Type.String({ pattern: "(" }) }),
        execute: async () => "should not run",
    });
    const api = createMockApi({ script: [{ text: "", toolCalls: [{ name: "bad", arguments: { text: "x" } }] }, { text: "done" }] });
    const agent = new Agent({ streamFn: (request) => api.stream(request), tools: [badTool], initialState: { model: "mock" } });
    const types: string[] = [];
    agent.subscribe((event) => {
        if (event.type === "tool_execution_start" || event.type === "tool_execution_end") types.push(event.type);
    });
    await agent.prompt("hello");
    assert.deepEqual(types, ["tool_execution_start", "tool_execution_end"]);
    const tool = agent.state.messages.find((m) => m.role === "tool");
    assert.match(tool?.content ?? "", /^ERROR: .*regular expression/i);
    assert.equal(agent.state.messages.at(-1)?.content, "done", "这一轮照常结束");
    assertNoDanglingToolCalls(agent.state.messages);
    // 直接调 executeTool 也一样
    assert.match(
        await executeTool(createToolRegistry([badTool]), "bad", { text: "x" }, { signal: new AbortController().signal }),
        /^ERROR: /,
    );
}

// ---- replaceMessages：运行中调用抛错；存的是拷贝，和调用方的数组互不影响 ----
{
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const agent: Agent = new Agent({
        streamFn: async function* () {
            await gate;
            yield { type: "done", message: { role: "assistant", content: "ok" }, stopReason: "end_turn" };
        },
        initialState: { model: "mock" },
    });
    const running = agent.prompt("hi");
    assert.throws(() => agent.replaceMessages([]), /replaceMessages\(\) can only be called between runs/);
    release();
    await running;

    const replacement: Message[] = [{ role: "user", content: "summary" }];
    agent.replaceMessages(replacement);
    assert.deepEqual(agent.state.messages, replacement);
    replacement.push({ role: "user", content: "caller pushes later" });
    assert.equal(agent.state.messages.length, 1, "调用方之后改自己的数组，不应影响 Agent 的历史");
    await agent.prompt("next");
    assert.equal(replacement.length, 2, "Agent 追加新消息，不应改到调用方的数组");
}

console.log("agent smoke ok");
