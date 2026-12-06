import type { Message } from "@mini-pi/ai";
import type { SessionEntry,MessageEntry,CompactionEntry } from "./types.ts";
// 摘要 message 长什么样：把 compaction 的 summary 包装成一条虚拟 user message
// 为什么用 user 角色：让 LLM 把它当"用户提供的背景信息"读入，不需要它自己去理解一段 assistant 说过的话
// 也可以用 system，但多条 system 有的 provider 不喜欢，user 更安全

export function makeSummaryMessage(summary: string): Message{
    const SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
    const SUMMARY_SUFFIX = "\n</summary>";
    return {
        role: "user",
        content: SUMMARY_PREFIX + summary + SUMMARY_SUFFIX
    }
}

/** 去掉 assistant 消息上的 usage；其他消息原样返回。不修改原对象。 */
function withoutUsage(message: Message): Message {
    if (message.role !== "assistant") return message;
    const { usage: _usage, ...rest } = message;
    return rest;
}

export function buildContext(entries: SessionEntry[]): Message[] {
    let compactionEntry: CompactionEntry | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (!entry) continue;
        if (entry.type === "compaction") {
            compactionEntry = entry;
            break;
        }
    }
    if (!compactionEntry) {
        return entries.filter(e => e.type === "message").map(e => e.message)
    } 
    const firstKeptId  = compactionEntry.firstKeptEntryId
    const firstKeptIndex = entries.findIndex(e => e.id === firstKeptId );
    const compactionIndex = entries.findIndex(e => e.id === compactionEntry.id);
    const keepEntries = firstKeptIndex === -1
        ? []                                  // 找不到：不保留
        : entries.slice(firstKeptIndex, compactionIndex)
                .filter((e):e is MessageEntry => e.type === "message")
                .map(e => e.message)
                .map(withoutUsage);
    const afterCompaction = entries.slice(compactionIndex + 1).filter((e):e is MessageEntry => e.type === "message").map(e => e.message);


    return [
        makeSummaryMessage(compactionEntry.summary),
        ...keepEntries,
        ...afterCompaction
    ]
}
