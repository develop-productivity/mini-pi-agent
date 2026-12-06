import { type Message, type CompletionRequest, type AssistantMessage } from "@mini-pi/ai"
import type { SessionEntry,MessageEntry,CompactionEntry } from "../session/types.ts"
import { buildContext } from "../session/build.ts";
import { type StreamFn } from "@mini-pi/agent"

/**
 * 上下文压缩的纯函数（设计见 docs/designs/2026-11-30-context-compaction.md）。
 *
 * 这里只做计算，不读写文件、不改 Agent：
 *   token 计算   estimateTokens / estimateContextTokens / shouldCompact  → 要不要压缩
 *   切点和准备   prepareCompaction                                       → 压哪些、留哪些
 *   摘要         serializeConversation / generateSummary                 → 调模型生成摘要
 * 把它们串起来（追加 compaction entry、替换 Agent 历史、发事件）是 CodingAgentSession 的事。
 */

// ---- token 计算 ----

/**
 * 估算一条消息占多少 token。
 *
 * 原理：英文平均约 4 个字符 = 1 个 token，所以用“字符数 / 4，向上取整”粗略估算。
 * 中文一个字通常就接近 1 个 token，会被低估，但这里只用来判断“大概有多大”，够用。
 * 除了 content，assistant 的 toolCalls（工具名 + JSON 参数）也会发给模型，一起算进去。
 */
export function estimateTokens(message: Message): number {
    let total = 0
    if (typeof message.content === "string") total += message.content.length
    if (message.role === "assistant" && message.toolCalls) {
        for (const tc of message.toolCalls) {
            total += tc.name.length;
            total += JSON.stringify(tc.arguments).length;
        }
    }
    return Math.ceil(total / 4);
}

/**
 * 估算整段上下文（下一次请求要发给模型的全部消息）有多少 token。
 *
 * 原理：provider 返回的 usage 是准确值，能用就用。
 *   - usage.inputTokens  = 发出那次请求时，它之前的整段历史一共多少 token（provider 已经数好了）
 *   - usage.outputTokens = 这条回复本身多少 token
 * 所以找到最后一条带 usage 的 assistant 消息后，它之前的消息不用再估；
 * 只有它之后追加的消息（工具结果、新的 user 消息）provider 还没数过，才用 estimateTokens 补上。
 * 整段都没有 usage（旧 session、mock 之外的 provider 没返回）时，全部估算。
 *
 * 注意：压缩后保留下来的旧消息带着压缩前的 usage，数值偏大；buildContext 负责去掉它们（第 4 步）。
 */
export function estimateContextTokens(messages: Message[]): number {
    // 倒着找，找到的第一条就是“最后一条”带 usage 的 assistant 消息
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        // 三重收窄：m 不是 undefined、是 assistant、usage 存在 → 下面读 m.usage 不需要 ?. 或 !
        if (m && m.role === "assistant" && m.usage) {
            const estimatedAfterUsage = messages
                .slice(i + 1)
                .reduce((sum, m) => sum + estimateTokens(m), 0);

            return m.usage.inputTokens
                + m.usage.outputTokens
                + estimatedAfterUsage;
        }
    }
    // 一条 usage 都没有：全部估算
    return messages.reduce((sum, x) => sum + estimateTokens(x), 0)
}

// ---- 摘要 ----

/** 每条工具结果最多保留多少字符（参考 pi 的 TOOL_RESULT_MAX_CHARS）。 */
export const TOOL_RESULT_MAX_CHARS = 2000;

/**
 * 把要总结的消息转成一段纯文本，放进摘要请求里给模型读。
 *
 * 原理：如果把原始消息列表直接发给模型，它会以为这是自己的对话并接着往下聊；
 * 转成带角色标记的文字记录，模型才会把它当成“要阅读的材料”。
 * 转成文字后也不再受“tool 结果必须紧跟它的 tool call”这类消息格式约束。
 *
 * - 工具结果截断到 TOOL_RESULT_MAX_CHARS：要总结的消息往往很大（读过的整个文件），
 *   不截断的话，摘要请求本身就可能超出上下文窗口。
 * - 不输出 system：agent 的历史里没有 system 消息，system prompt 是每次请求单独加的。
 */
export function serializeConversation(messages: Message[]): string {
    const lines: string[] = [];
    for (const m of messages) {
        switch (m.role) {
            case "user":
                lines.push(`[USER]\n${m.content}`);
                break;
            case "assistant": {
                const parts: string[] = [];
                if (m.content) parts.push(m.content);
                for (const tc of m.toolCalls ?? []) {
                    parts.push(`<tool_call name="${tc.name}" id="${tc.id}">${JSON.stringify(tc.arguments)}</tool_call>`);
                }
                lines.push(`[ASSISTANT]\n${parts.join("\n")}`);
                break;
            }
            case "tool":
                // 只在出错时加标记，正常结果不带多余的字
                lines.push(`[TOOL_RESULT id="${m.toolCallId}"${m.isError ? " error" : ""}]\n${truncate(m.content, TOOL_RESULT_MAX_CHARS)}`);
                break;
        }
    }
    return lines.join("\n\n");
}

/** 保留开头 maxChars 个字符，并注明截掉了多少，让模型知道这里不完整。 */
function truncate(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/**
 * 摘要请求的 system prompt：要求模型只输出结构化摘要，不要接着对话（结构参考 pi）。
 * 写成数组再 join：模板字符串会保留每行前面的缩进，这些空格会原样发给模型。
 */
const SUMMARY_SYSTEM_PROMPT = [
    "You are a context summarization assistant. Read the conversation inside <conversation> tags and produce a structured summary that another LLM will use to continue the work.",
    "Do NOT continue the conversation. Do NOT answer any questions in it. Only output the summary.",
    "",
    "Use this format:",
    "",
    "## Goal",
    "[What is the user trying to accomplish?]",
    "",
    "## Constraints & Preferences",
    "- [Constraints, preferences or requirements the user mentioned, or \"(none)\"]",
    "",
    "## Progress",
    "- [x] [Completed]",
    "- [ ] [In progress]",
    "- Blocked: [Issues preventing progress, if any]",
    "",
    "## Key Decisions",
    "- [Decision]: [Rationale]",
    "",
    "## Next Steps",
    "1. [What should happen next]",
    "",
    "## Critical Context",
    "- [File paths, function names, error messages worth preserving, or \"(none)\"]",
    "",
    "Keep it concise. Preserve exact file paths, function names and error messages.",
].join("\n");

/** 没有旧摘要：总结这段对话。 */
const SUMMARIZE_INSTRUCTION = "Summarize the conversation above using the format from the system prompt.";
/** 有旧摘要：在旧摘要的基础上更新，而不是只总结新内容（否则旧摘要里的信息会丢）。 */
const UPDATE_INSTRUCTION =
    "Update the summary in <previous-summary> with the new conversation above. "
    + "Keep information that is still relevant, move finished items to Done, drop what is outdated, "
    + "and output the complete updated summary using the format from the system prompt.";

/**
 * generateSummary 的参数。用一个对象而不是一串位置参数：可选项可以随意增减，调用时不用拿 undefined 占位。
 * 传 streamFn 而不是 Api：调用方给什么模型就用什么（依赖注入），测试时传一个假的 streamFn 即可。
 */
export interface SummaryOptions {
    streamFn: StreamFn;
    model: string;
    messages: Message[];
    previousSummary?: string;
    signal?: AbortSignal;
}

/**
 * 调模型，把 messages（以及旧摘要）总结成一段新摘要。
 *
 * 步骤：
 *   1. 拼 prompt：<conversation>…</conversation>，有旧摘要时再加 <previous-summary>…</previous-summary>
 *   2. 不带 tools 调用 streamFn（模型不该调工具；mock 也靠“没有 tools”识别压缩请求），读到 done / error 为止
 *   3. 检查最终消息：没有结果、stopReason 失败、带了 toolCalls、内容为空 → 抛错；否则返回 trim 后的内容
 *
 * 失败用抛错表达，而不是像 agent loop 那样编码成消息：压缩失败不进对话历史，
 * 调用方（session.compact）据此决定写不写 compaction entry、compaction_end 里带什么。
 * streamFn 自己抛的异常（比如网络错误）不处理，直接传给调用方。
 */
export async function generateSummary(options: SummaryOptions): Promise<string> {
    const { streamFn, model, messages, previousSummary, signal } = options;

    let content = `<conversation>\n${serializeConversation(messages)}\n</conversation>\n\n`;
    if (previousSummary) {
        content += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
    }
    content += previousSummary ? UPDATE_INSTRUCTION : SUMMARIZE_INSTRUCTION;

    // 不传 tools
    const request: CompletionRequest = {
        model,
        messages: [
            { role: "system", content: SUMMARY_SYSTEM_PROMPT },
            { role: "user", content },
        ],
        ...(signal ? { signal } : {}),
    };

    let final: AssistantMessage | undefined;
    for await (const event of streamFn(request)) {
        switch (event.type) {
            // done 也可能自带失败的 stopReason，所以两种事件一样处理：先记下，循环结束后统一检查
            case "done":
            case "error":
                final = event.message;
                break;
        }
    }

    // 中止后 streamFn 不一定抛错（有的实现会正常结束），同 agent loop：读完再查一次 signal
    if (signal?.aborted) throw new Error("摘要已中止");
    if (!final) throw new Error("摘要请求没有返回结果");
    if (final.stopReason === "error" || final.stopReason === "aborted") {
        throw new Error(`摘要失败（${final.stopReason}）：${final.errorMessage ?? "未知原因"}`);
    }
    if (final.toolCalls?.length) throw new Error("摘要请求不应调用工具");
    const summary = final.content.trim();
    if (!summary) throw new Error("摘要为空");
    return summary;
}

// ---- 设置和阈值 ----

/**
 * 压缩的三个参数（单位都是 token）：
 *   contextWindow    模型一次请求最多能读多少（模型本身的上限）
 *   reserveTokens    给“这次回复 + 下一个工具结果”留的空间；历史不能把窗口装满
 *   keepRecentTokens 压缩后保留多少最近的原文，更早的变成摘要
 * 前两个决定“什么时候压”，第三个决定“压完留多少”。
 */
export interface CompactionSettings {
    contextWindow: number;
    reserveTokens: number;
    keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
    contextWindow: 128000,
    reserveTokens: 16384,
    keepRecentTokens: 20000,
};

/** 窗口较小时，没指定的 reserveTokens / keepRecentTokens 最多各占窗口的这个比例。 */
const DEFAULT_SHARE_OF_WINDOW = 0.25;

/**
 * 把调用方给的部分设置补全成完整设置，并检查取值。
 *
 * - 值为 undefined 的键当作没给（不会盖掉默认值）。
 * - 没给的 reserveTokens / keepRecentTokens 取 min(默认值, 窗口 × 25%)：窗口小时按比例缩小。
 *   否则保留的原文（默认 20000）本身就超过阈值（窗口 - 16384），每轮都会真正调用模型压缩一次。
 *   默认窗口 128000 时，25% 是 32000，两个默认值都不变。
 * - 显式给出的值原样使用，不缩放。
 * - 取值不合法（不是正整数、reserveTokens 不小于窗口）直接抛错。
 */
export function resolveCompactionSettings(partial: Partial<CompactionSettings> = {}): CompactionSettings {
    const contextWindow = partial.contextWindow ?? DEFAULT_COMPACTION_SETTINGS.contextWindow;
    const share = Math.floor(contextWindow * DEFAULT_SHARE_OF_WINDOW);
    const settings: CompactionSettings = {
        contextWindow,
        reserveTokens: partial.reserveTokens ?? Math.min(DEFAULT_COMPACTION_SETTINGS.reserveTokens, share),
        keepRecentTokens: partial.keepRecentTokens ?? Math.min(DEFAULT_COMPACTION_SETTINGS.keepRecentTokens, share),
    };
    for (const [key, value] of Object.entries(settings)) {
        if (!Number.isInteger(value) || value <= 0) {
            throw new Error(`压缩设置 ${key} 必须是正整数，收到：${value}`);
        }
    }
    if (settings.reserveTokens >= settings.contextWindow) {
        throw new Error(`压缩设置 reserveTokens（${settings.reserveTokens}）必须小于 contextWindow（${settings.contextWindow}）`);
    }
    return settings;
}

/**
 * 上下文是否已经超过阈值（contextWindow − reserveTokens）。
 * 用严格大于：刚好等于阈值时还不压。
 */
export function shouldCompact(contextTokens:number, settings: CompactionSettings): boolean {
    return contextTokens > settings.contextWindow - settings.reserveTokens
}

// ---- 切点和准备 ----

/** prepareCompaction 的结果：交给 generateSummary 和 session，用来生成摘要、写 compaction entry。 */
export interface CompactionPreparation {
    /** 保留原文的第一条 entry；它和它之后的消息原样留在上下文里。 */
    firstKeptEntryId: string;
    /** 要被摘要替代的消息（不含 compaction entry 本身）。 */
    messagesToSummarize: Message[];
    /** 上一次压缩的摘要；有的话让模型在它的基础上更新，而不是只总结新内容。 */
    previousSummary?: string;
    /** 压缩前的上下文大小，记进 compaction entry，方便显示“before → after”。 */
    tokensBefore: number;
}

/**
 * 决定这次压缩“总结哪些、保留哪些”。没有可压缩的内容时返回 undefined。
 *
 * 原理（参考 pi 的 findCutPoint，但不拆开一轮）：
 *   ① 找最后一次压缩。session 文件是 append-only 的，旧消息都还在，只看最新的 compaction entry。
 *   ② 起点 = 上一次保留的第一条（firstKeptEntryId），不是 compaction entry 自己的位置：
 *      上一次的保留段不在旧摘要里，这次必须一起总结，否则压完就丢了。
 *   ③ 从最新的消息往前累加估算 token，攒够 keepRecentTokens 后，在最近的一条 user 消息处切。
 *      只在 user 处切 → 保留段总是从一轮的开头开始，tool call 和它的结果不会被拆开。
 *   ④ [起点, 切点) 之间的消息交给模型总结，切点及之后的保留原文。
 *
 * 返回 undefined 的情况：只有一轮、刚压缩完还没有新消息、保留段还不够 keepRecentTokens。
 * 这也防止了“保留段本身就超过阈值”时每次都空调一次模型。
 */
export function prepareCompaction(
    entries: SessionEntry[],
    compactSettings: CompactionSettings
) : CompactionPreparation | undefined {
    // ① 找上一次压缩：从后往前，第一个 type === "compaction" 的 entry
    let prevCompaction: CompactionEntry | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e?.type === "compaction") { prevCompaction = e; break; }
    }

    // ② 起点：上一次保留的第一条；没压缩过就从 0 开始。
    //    firstKeptEntryId 找不到（findIndex 返回 -1）时也从 0 开始：可能和旧摘要重复，但不会丢原文
    let start = 0;
    if (prevCompaction) {
        const idx = entries.findIndex((e) => e.id === prevCompaction.firstKeptEntryId);
        start =  idx === -1 ? 0 : idx;
    }

    // ③ 找切点：从后往前累加，走到 start 为止。cutIndex 是下标，记的是“目前为止最靠前的 user 消息”
    let accumulated = 0;
    let cutIndex = -1;
    for (let i = entries.length - 1; i >= start; i--) {
        const e = entries[i];
        if (!e || e.type !== "message") continue;   // compaction 等非消息 entry 不占上下文
        accumulated += estimateTokens(e.message);
        if (e.message.role === "user") cutIndex = i;
        // 攒够了还要已经遇到过 user 才停：停在 tool 结果或 assistant 上时，继续往前退到这一轮的 user
        if (accumulated >= compactSettings.keepRecentTokens && cutIndex !== -1) break;
    }
    // 没有 user 可切，或切点就在起点：切点前面没有可总结的内容
    if (cutIndex === -1 || cutIndex <= start) return undefined;

    // ④ 组装：[start, cutIndex) 里的消息 entry 交给模型总结；类型守卫让 filter 之后 TS 知道都是 MessageEntry
    const messagesToSummarize = entries
        .slice(start, cutIndex)
        .filter((e): e is MessageEntry => e.type === "message")
        .map((e) => e.message);
    if (messagesToSummarize.length === 0) return undefined;

    const firstKept = entries[cutIndex];
    if (!firstKept) return undefined;
    return {
        firstKeptEntryId: firstKept.id,
        messagesToSummarize,
        previousSummary: prevCompaction?.summary,
        // 压缩前模型实际看到的上下文 = buildContext 的结果
        tokensBefore: estimateContextTokens(buildContext(entries)),
    };
}

export interface CompactionResult { summary: string; firstKeptEntryId: string; tokensBefore: number; tokensAfter: number }
