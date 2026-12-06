import { type CompactionResult } from "../compaction/index.ts"
import { type AgentEvent} from "@mini-pi/agent"

/**
 * session 对外的事件：Agent 的事件（由 session 转发）+ session 自己的事件。
 * 只放真正会发出的事件；以后计划的 session_start / session_end / entry_appended / session_error
 * 等真正发出时再加进来，不提前对外承诺（见 docs/decisions/2026-12-06-session-event-forwarding.md）。
 */
export type AgentSessionEvent =
    | AgentEvent
    | { type: "compaction_start"; reason: "manual" | "threshold" }
    | { type: "compaction_end"; reason: "manual" | "threshold";
        result?: CompactionResult; skipped?: boolean; errorMessage?: string };

export type SessionEventListener = (
	event: AgentSessionEvent,
    signal: AbortSignal,
) => void | Promise<void>;


export type SessionListenerErrorHandler = (error: unknown, event: AgentSessionEvent) => void;

// export type ExtensionRunner = {

// }
