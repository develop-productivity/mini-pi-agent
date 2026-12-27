/**
 * RPC 协议（参考 pi 的 modes/rpc/rpc-types.ts，只保留 mini-pi 现有能力对应的命令）。
 *
 * 传输：stdin / stdout 上的 JSONL，一行一个 JSON。
 *   - 调用方 → mini-pi（stdin）：RpcCommand
 *   - mini-pi → 调用方（stdout）：RpcResponse（回应某条命令）或 AgentSessionEvent（运行中的事件流，含压缩事件）
 *   - mini-pi → 调用方（stdout）还有 RpcExtensionUIRequest：extension 要弹对话框（参考 pi 的 extension_ui_request）
 *   - 调用方 → mini-pi（stdin）用 RpcExtensionUIResponse 回答对话框；它不是命令，没有响应
 *   - 调用方靠 type 区分：type === "response" 是响应，"extension_ui_request" 是对话框，其余都是事件
 *   - 调试日志只能写 stderr，stdout 只能出现协议数据
 *
 * id：调用方可选地给每条命令带 id，响应原样带回，用来把响应和命令对上。
 */
import type { AgentSessionEvent } from "../../../runtime/types.ts";
import type { CompactionResult } from "../../../compaction/index.ts";

export type RpcCommand =
    // 对话
    | { id?: string; type: "prompt"; message: string }
    | { id?: string; type: "steer"; message: string }
    | { id?: string; type: "follow_up"; message: string }
    | { id?: string; type: "abort" }
    | { id?: string; type: "clear_queue" }
    // 状态与模型
    | { id?: string; type: "get_state" }
    | { id?: string; type: "set_model"; model: string }
    // 上下文
    | { id?: string; type: "compact" };

export type RpcCommandType = RpcCommand["type"];

export interface RpcState {
    model: string;
    sessionPath: string;
    isRunning: boolean;
    /** 正在压缩：这时 isRunning 为 false；prompt / compact 会被拒绝，steer / follow_up 先缓存，压缩结束后自动发出。 */
    isCompacting: boolean;
    // 判断能不能发下一条 prompt：以收到 agent_end（之后若有 compaction_start，则是 compaction_end）为准。
    // agent_end 之后到 session.prompt() 返回之间有一小段时间，isRunning、isCompacting 都是 false，prompt 仍会被拒。
}

export type RpcResponse =
    | { id?: string; type: "response"; command: "prompt"; success: true }
    | { id?: string; type: "response"; command: "steer" | "follow_up" | "abort" | "set_model"; success: true }
    | { id?: string; type: "response"; command: "clear_queue"; success: true; data: { steering: string[]; followUp: string[] } }
    | { id?: string; type: "response"; command: "get_state"; success: true; data: RpcState }
    // 压缩完成后才回应；data 为 null 表示没有可压缩的内容
    | { id?: string; type: "response"; command: "compact"; success: true; data: CompactionResult | null }
    // 任何命令都可能失败；无法解析的行 command 为 "parse"
    | { id?: string; type: "response"; command: RpcCommandType | "parse"; success: false; error: string };

/**
 * mini-pi → 调用方：extension 要弹对话框（ExtensionUI.confirm / select）。
 * 调用方用 extension_ui_response 回答，id 原样带回；timeout（毫秒）到了 mini-pi 按取消处理，调用方可以据此显示倒计时。
 * abort / 超时后 mini-pi 不再等这个 id，也不另发通知；之后收到的回答会被忽略。
 * 调用方必须处理这个请求（至少回 cancelled）：question 工具默认装上且不设超时，不回答这一轮会一直等到 abort 或关闭 stdin。
 */
export type RpcExtensionUIRequest =
    | { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; timeout?: number }
    | { type: "extension_ui_request"; id: string; method: "select"; title: string; choices: string[]; timeout?: number };

/**
 * 调用方 → mini-pi：对话框的回答。不是命令：没有响应；id 找不到（已超时 / 已取消 / 已回答过）时忽略。
 * confirm 用 confirmed，select 用 value（不在 choices 里按取消），任何对话框都可以回 cancelled。
 */
export type RpcExtensionUIResponse =
    | { type: "extension_ui_response"; id: string; confirmed: boolean }
    | { type: "extension_ui_response"; id: string; value: string }
    | { type: "extension_ui_response"; id: string; cancelled: true };

/** stdout 上的一行：命令的响应、Agent 的事件，或者 extension 的对话框请求。 */
export type RpcOutput = RpcResponse | AgentSessionEvent | RpcExtensionUIRequest;
