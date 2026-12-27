/**
 * renderer：把 session 事件（AgentEvent + compaction_* 等）翻译成 AgentUI 的调用。
 * 它只认识事件和 AgentUI 接口，不知道输出是终端、TUI 还是测试里的数组，
 * 所以 CLI 和 TUI 可以共用，换的只是 AgentUI 的实现。
 */
import type { SessionEventListener } from "../runtime/types.ts";
import type { AgentUI } from "./types.ts";

const PREVIEW_LIMIT = 200;

function preview(text: string): string {
    const firstLine = (text.split("\n", 1)[0] ?? "").replace(/\r$/, ""); // CRLF 的结果：第一行末尾的 \r 不是内容
    const clipped = firstLine.length > PREVIEW_LIMIT ? `${firstLine.slice(0, PREVIEW_LIMIT)}…` : firstLine;
    return text.includes("\n") ? `${clipped} …` : clipped;
}

export function createRenderer(ui: AgentUI): SessionEventListener {
    // 当前这条 assistant 消息是否已经输出过文字，用来决定结束时要不要换行
    let wroteText = false;

    return (event) => {
        switch (event.type) {
            case "agent_start":
                ui.setStatus("thinking…");
                break;

            case "message_start":
                wroteText = false;
                break;

            case "message_update":
                if (event.message.role === "assistant" && event.delta) {
                    ui.write(event.delta);
                    wroteText = true;
                }
                break;

            case "message_end":
                if (event.message.role !== "assistant") break;
                if (wroteText && !event.message.content.endsWith("\n")) ui.writeLine("");
                if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
                    ui.writeLine(`[${event.message.stopReason}] ${event.message.errorMessage ?? ""}`);
                }
                break;

            case "tool_execution_start": {
                const args = JSON.stringify(event.args);
                if (ui.beginTool) ui.beginTool(event.toolName);
                else ui.writeLine(`→ ${event.toolName} ${args}`);
                break;
            }

            case "tool_execution_update":
                ui.updateTool?.(event.toolName, event.partialResult);
                break;

            case "tool_execution_end": {
                const text = `${event.isError ? "✗" : "✓"} ${preview(event.result)}`;
                if (ui.endTool) ui.endTool(event.toolName, text);
                else ui.writeLine(`  ${text}`);
                break;
            }

            case "agent_end":
                ui.setStatus("");
                break;
            // CLI 的 setStatus 是空实现，要让用户看到就得 writeLine；setStatus 给 TUI 的状态栏用。
            // 手动压缩（/compact）：开始和三种结局都显示。
            // 阈值压缩：每轮结束都可能检查一次，大多数时候会跳过，所以只显示真正发生了什么（成功或失败）
            case "compaction_start":
                ui.setStatus("compacting…");
                if (event.reason === "manual") ui.writeLine("(压缩上下文中…)");
                break;
            case "compaction_end": {
                ui.setStatus(""); // 和 agent_end 一样，结束时清掉状态栏
                const label = event.reason === "manual" ? "压缩" : "自动压缩";
                // 三种情况互斥：失败带 errorMessage，跳过带 skipped，成功带 result
                if (event.errorMessage) {
                    ui.writeLine(`[${label}失败] ${event.errorMessage}`);
                } else if (event.skipped) {
                    if (event.reason === "manual") ui.writeLine("(没有可压缩的内容)");
                } else if (event.result) {
                    const { tokensBefore, tokensAfter } = event.result;
                    ui.writeLine(`(已${label}：${tokensBefore} → ${tokensAfter} tokens)`);
                }
                break;
            }
        }
    };
}
