import type { TSchema } from "typebox";
import { iterateSse } from "./sse.ts"
import type {
    Api,
    CompletionRequest,
    CompletionResponse,
    Message,
    ToolCall,
    ToolSpec,
    StopReason,
    StreamEvent,
} from "./types.ts";
import { randomUUID } from "node:crypto";

export interface OpenAiConfig {
    name: string;
    baseURL: string;
    apiKey: string;
    headers?: Record<string, string>;
}

interface OpenAiToolCall {
    id: string;
    type: "function" | string;
    function: { name: string; arguments: string };
}

interface OpenAiTool {
    type: "function";
    function: {
        name: string;
        description: string;
        parameters: TSchema;
    };
}

type OpenAiMessage =
    | { role: "system" | "user"; content: string }
    | { role: "tool"; tool_call_id: string; content: string }
    | {
          role: "assistant";
          content: string;
          tool_calls?: Array<{
              id: string;
              type: "function";
              function: { name: string; arguments: string };
          }>;
      };

export interface OpenAiResponse {
    choices: Array<{
        message: {
            role: string;
            content: string | null;
            tool_calls?: OpenAiToolCall[];
            /** 旧版 function calling：只有一个调用，没有 id。 */
            function_call?: { name: string; arguments: string };
        };
        finish_reason: "stop" | "length" | "tool_calls" | "content_filter" | "function_call" |null;
    }>;
    usage?: {
        prompt_tokens: number;
        completion_tokens: number;
    };
}

function toOpenAiMessages(messages: Message[]): OpenAiMessage[] {
    return messages.map((message) => {
        switch (message.role) {
            case "system":
            case "user":
                return { role: message.role, content: message.content };
            case "tool":
                return {
                    role: "tool",
                    tool_call_id: message.toolCallId,
                    content: message.isError ? `[ERROR] ${message.content}` : message.content,
                };
            case "assistant":
                return {
                    role: "assistant",
                    content: message.content,
                    ...(message.toolCalls?.length
                        ? {
                              tool_calls: message.toolCalls.map((toolCall) => ({
                                  id: toolCall.id,
                                  type: "function" as const,
                                  function: {
                                      name: toolCall.name,
                                      arguments: JSON.stringify(toolCall.arguments),
                                  },
                              })),
                          }
                        : {}),
                };
        }
    });
}

function mapStopReason(
    finishReason: OpenAiResponse["choices"][number]["finish_reason"],
): NonNullable<CompletionResponse["stopReason"]> {
    switch (finishReason) {
        case "stop":
            return "end_turn";
        case "length":
            return "max_tokens";
        case "tool_calls":
            return "tool_use";
        case "function_call":
            return "tool_use"
        case "content_filter":
            return "stop_sequence";
        default:
            // 不认识的值（比如服务端资源不足被截断）不能当成正常结束
            throw new Error(`unexpected finish_reason: ${String(finishReason)}`);
    }
}

/** 流式 tool call 的参数在 finish 时才完整；解析失败说明参数被截断或格式错误，不能当成 {} 去执行。 */
function parseToolArguments(name: string, partialJson: string): Record<string, unknown> {
    if (!partialJson) return {};
    try {
        return JSON.parse(partialJson) as Record<string, unknown>;
    } catch {
        throw new Error(`tool call ${name}: arguments are not valid JSON`);
    }
}

function toOpenAiTools(tools: ToolSpec[]): OpenAiTool[] {
    return tools.map((tool) => ({
        type: "function",
        function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
        },
    }));
}

function mapToolCall(toolCall: OpenAiToolCall): ToolCall {
    return {
        id: toolCall.id,
        name: toolCall.function.name,
        arguments: JSON.parse(toolCall.function.arguments) as Record<string, unknown>,
    };
}

/**
 * 旧版 function calling（finish_reason 为 "function_call"）的调用没有 id，但 tool result 要靠 id 对应，
 * 所以由我们生成一个。旧版一次只有一个调用，也不会和 tool_calls 同时出现。
 */
function legacyCallId(): string {
    return `call_${randomUUID()}`;
}

function fromOpenAiResponse(response: OpenAiResponse): CompletionResponse {
    const choice = response.choices[0];
    if (!choice) throw new Error("OpenAI response has no choices");
    const content = choice.message.content ?? ""
    const usage = response.usage ?
            {
                inputTokens: response.usage.prompt_tokens,
                outputTokens: response.usage.completion_tokens,
            } : undefined

    return {
        message: {
            role: "assistant",
            content: content,
            ...(choice.message.tool_calls?.length
                ? { toolCalls: choice.message.tool_calls.map(mapToolCall) }
                : choice.message.function_call
                  ? { toolCalls: [mapToolCall({ id: legacyCallId(), type: "function", function: choice.message.function_call })] }
                  : {}),
            stopReason: mapStopReason(choice.finish_reason),
            ...(usage ? { usage } : {}) 
        },
        stopReason: mapStopReason(choice.finish_reason),
        ...(usage ? { usage } : {})
    };
}

export function createOpenAiApi(config: OpenAiConfig): Api {
    return {
        name: config.name,
        async complete(request: CompletionRequest): Promise<CompletionResponse> {
            const body = {
                model: request.model,
                messages: toOpenAiMessages(request.messages),
                tools: request.tools?.length ? toOpenAiTools(request.tools) : undefined,
                stream: false,
            };
            const baseURL = config.baseURL.replace(/\/$/, "");
            const response = await fetch(`${baseURL}/chat/completions`, {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${config.apiKey}`,
                    "Content-Type": "application/json",
                    ...(config.headers ?? {}),
                },
                body: JSON.stringify(body),
                signal: request.signal,
            });

            if (!response.ok) {
                const errorBody = await response.text();
                throw new Error(
                    `${config.name} ${response.status}: ${errorBody || response.statusText}`,
                );
            }

            return fromOpenAiResponse((await response.json()) as OpenAiResponse);
        },
        async *stream(req: CompletionRequest) : AsyncIterable<StreamEvent> {
            const body = {
                model: req.model,
                messages: toOpenAiMessages(req.messages),
                tools: req.tools?.length? toOpenAiTools(req.tools) : undefined,
                stream: true,
                stream_options: { include_usage: true }

            }
            const res = await fetch(`${config.baseURL}/chat/completions`, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${config.apiKey}`,
                    "Content-Type": "application/json",
                    ...(config.headers || {}),

                },
                body: JSON.stringify(body),
                signal: req.signal
            })
            if (!res.ok) throw new Error(`${config.name} ${res.status}: ${await res.text()}`);
            if (!res.body) throw new Error(`${config.name}: no body`);
            yield {
                type: "start",
                message: { role: "assistant", content: "" },
            };
            // 状态
            let accumulatedText = "";
            const toolCallsByIndex = new Map<number, {
                id: string;
                name: string;
                partialJson: string;
            }>();
            // 没有默认值：只有收到 finish_reason 才算模型正常结束
            let stopReason: StopReason | undefined;
            let usage: CompletionResponse["usage"] | undefined;

            for await (const sse of iterateSse(res.body, req.signal)) {
                if (sse.data === "[DONE]") break;
                const chunk = JSON.parse(sse.data) as any;
                
                if(chunk.error) {
                    let errorMessage: string;
                    if(typeof(chunk.error) === "string") {
                        errorMessage =chunk.error 
                    } else if (typeof(chunk.error.message) === "string"){
                        errorMessage = chunk.error.message   
                    } else {
                        errorMessage = JSON.stringify(chunk.error)
                    }
                    throw new Error(`${config.name}: ${errorMessage}`)
                }
                // usage 事件(choices 为空,usage 字段独立)
                if (chunk.usage && (!chunk.choices || chunk.choices.length === 0)) {
                    usage = {
                        inputTokens: chunk.usage.prompt_tokens ?? 0,
                        outputTokens: chunk.usage.completion_tokens ?? 0
                    }
                    continue
                }
                const choice = chunk.choices?.[0];
                if (!choice) continue
                const delta = choice.delta ?? {}
                // text_delta
                if (typeof delta.content === "string" && delta.content.length > 0) {
                    accumulatedText += delta.content
                    yield {type: "text_delta", delta: delta.content}
                }
                // tool_calls_delta
                if (Array.isArray(delta.tool_calls)) {
                    for (const tcDelta of delta.tool_calls) {
                        const idx = tcDelta.index
                        let exiting = toolCallsByIndex.get(idx);
                        // 第一次见这idx
                        if (!exiting) {
                            exiting = {id: tcDelta.id ?? "", name: tcDelta.function.name, partialJson: ""};
                            toolCallsByIndex.set(idx, exiting);
                            yield {type: "tool_use_start", index:idx, id:exiting.id, name: exiting.name}
                        }
                        // 累计argments
                        const argsFragment = tcDelta.function?.arguments;
                        if (typeof argsFragment === "string" && argsFragment.length > 0 ){
                            exiting.partialJson += argsFragment
                            yield {type: "tool_use_delta", index:idx,  deltaJson: argsFragment}
                        }
                    }
                }
                // 旧版 function_call：没有 index 和 id，name 只在第一块里，arguments 分块到达。
                // 当成 index 0 的 tool call 处理，id 由我们生成
                if (delta.function_call) {
                    const fcDelta = delta.function_call
                    let legacy = toolCallsByIndex.get(0)
                    if (!legacy) {
                        legacy = {id: legacyCallId(), name: fcDelta.name ?? "", partialJson: ""}
                        toolCallsByIndex.set(0, legacy)
                        yield {type: "tool_use_start", index: 0, id: legacy.id, name: legacy.name}
                    }
                    if (typeof fcDelta.arguments === "string" && fcDelta.arguments.length > 0) {
                        legacy.partialJson += fcDelta.arguments
                        yield {type: "tool_use_delta", index: 0, deltaJson: fcDelta.arguments}
                    }
                }
                // finish_reason
                if (choice.finish_reason) {
                    stopReason = mapStopReason(choice.finish_reason);   // ← 翻译一次,存翻译后的
                    // finish 把所有累计的tool calls 收尾，parse json + yield too_use_end
                    for (const [idx, tc] of toolCallsByIndex){
                        const args = parseToolArguments(tc.name, tc.partialJson)
                        yield {type: "tool_use_end", index:idx, id:tc.id, name: tc.name, arguments: args}
                    }
                }
            }
            // 连接中途断开、代理提前关闭时，SSE 也会“正常”读完；没收到 finish_reason 就是不完整的回复。
            // 抛出去由 agent loop 记成 error（abort 时记成 aborted）
            if (stopReason === undefined) {
                throw new Error(`${config.name}: stream ended before finish_reason (response incomplete)`)
            }
            // 拼最终的message
            const toolCalls : ToolCall[] = []
            for (const [, tc] of toolCallsByIndex) {
                toolCalls.push({id: tc.id, name: tc.name, arguments: parseToolArguments(tc.name, tc.partialJson)})
            }
            // yield done
            yield {
                type: "done",
                message: { role: "assistant", content: accumulatedText, ...(toolCalls.length ? { toolCalls } : {}), stopReason , ...(usage ? { usage } : {})},
                stopReason: stopReason,
                ...(usage ? { usage } : {})
            }
        }
    };
}
