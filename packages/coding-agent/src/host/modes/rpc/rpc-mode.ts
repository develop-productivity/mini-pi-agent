/**
 * rpc 模式：无界面运行，让其他程序（编辑器插件、Web 后端、测试脚本）通过 stdin / stdout 驱动 agent
 * （对应 pi 的 modes/rpc/rpc-mode.ts）。协议见 ./types.ts。
 *
 *   PROVIDER=mock npx tsx packages/coding-agent/src/host/cli.ts --mode rpc
 *   然后往 stdin 写：{"id":"1","type":"prompt","message":"现在几点？"}
 *
 * 和 interactive 的区别只在“输入从哪来、输出到哪去”：session 是同一个，renderer 换成了 JSONL 输出。
 *
 * 命令：prompt 是异步命令（先回应、再在后台运行）；compact 在压缩完成后才回应（data 是结果）；
 * 其余都是同步命令（调用后立刻回应）。
 *
 * 压缩期间（手动 compact，或 prompt 结束后的阈值压缩）Agent 没在运行：
 * - steer / follow_up 先缓存（回应 success），压缩结束后自动发出：第一条作为新的 prompt，其余按顺序作为 follow_up。
 *   交给 session 的队列不行：Agent 没在运行，队列要等下一次 prompt 才会被取出。
 * - 压缩期间收到 abort：缓存不自动发出（同“abort 不清空队列”的决定），留到下一次 prompt 作为 follow_up；
 *   clear_queue 会把缓存一起取回。
 * - prompt / compact 直接拒绝，调用方等 compaction_end 后再发。
 */
import { stdin, stdout } from "node:process";
import type { Readable, Writable } from "node:stream";
import type { CodingAgentSession } from "../../../runtime/coding-agent-session.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type { RpcCommand, RpcCommandType, RpcOutput, RpcResponse } from "./types.ts";

/** 输入输出流：默认是 stdin / stdout，测试里换成内存流。 */
export interface RpcIO {
    input: Readable;
    output: Writable;
}

const COMPACTING_ERROR = "正在压缩上下文，请等 compaction_end 后再发";

function failure(id: string | undefined, command: RpcCommandType | "parse", error: unknown): RpcResponse {
    const message = error instanceof Error ? error.message : String(error);
    return { id, type: "response", command, success: false, error: message };
}

/**
 * 只做最基本的形状检查：是对象、type 是字符串。
 * TODO（可选）：用 typebox 给 RpcCommand 写 schema 做完整校验（项目里工具参数已经这么做了）。
 */
function parseCommand(line: string): RpcCommand {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || typeof (value as { type?: unknown }).type !== "string") {
        throw new Error("命令必须是带 type 字段的 JSON 对象");
    }
    return value as RpcCommand;
}

export function runRpcMode(session: CodingAgentSession, io: RpcIO = { input: stdin, output: stdout }): Promise<void> {
    /** 输出流只能写协议数据；所有输出都经过这里。 */
    function output(value: RpcOutput): void {
        io.output.write(serializeJsonLine(value));
    }

    // Agent 事件原样转发成一行 JSON；调用方靠 type !== "response" 识别事件
    session.subscribe((event) => {
        output(event);
    });

    let running: Promise<void> | undefined;
    /** 压缩期间收到的 steer / follow_up，压缩结束后发出。 */
    let pending: Array<{ type: "steer" | "follow_up"; message: string }> = [];
    /** 压缩期间收到过 abort：这次压缩结束后不自动发出缓存。 */
    let abortedWhileCompacting = false;

    /** 在后台跑一轮 prompt；结束后清 running，并发出这期间（阈值压缩时）缓存的输入。 */
    function startPrompt(message: string): void {
        // 上次压缩被中止后留下的缓存：作为这一轮的 follow_up
        for (const item of pending) session.followUp(item.message);
        pending = [];
        abortedWhileCompacting = false;
        running = session
            .prompt(message)
            .catch((error) => {
                // 已经回应过 success，这里不能再给同一个 id 回第二条响应；写到 stderr
                process.stderr.write(`[rpc] prompt failed: ${String(error)}\n`);
            })
            .finally(() => {
                running = undefined;
                flushPending();
            });
    }

    /** 压缩结束、空闲时发出缓存：第一条作为 prompt，其余排成 follow_up。 */
    function flushPending(): void {
        if (running || pending.length === 0) return;
        if (abortedWhileCompacting) {
            abortedWhileCompacting = false; // 留着缓存，下一次 prompt 再带上
            return;
        }
        const [first, ...rest] = pending;
        pending = [];
        if (!first) return;
        startPrompt(first.message);
        for (const item of rest) session.followUp(item.message);
    }

    function handleCommand(command: RpcCommand): void {
        const { id } = command;
        switch (command.type) {
            case "prompt": {
                // 异步命令的示例：先回应“已接受”，再在后台运行；
                // 运行过程和结果通过事件流（message_* / agent_end）告诉调用方。
                if (session.getState().isCompacting) {
                    output(failure(id, "prompt", COMPACTING_ERROR));
                    return;
                }
                if (running) {
                    output(failure(id, "prompt", "已有运行中的 prompt，请用 steer / follow_up"));
                    return;
                }
                output({ id, type: "response", command: "prompt", success: true });
                startPrompt(command.message);
                return;
            }
            case "steer": {
                // 同步命令的示例：直接调用、立刻回应
                if (session.getState().isCompacting) {
                    pending.push({ type: "steer", message: command.message });
                } else {
                    session.steer(command.message);
                }
                output({ id, type: "response", command: "steer", success: true });
                return;
            }
            case "follow_up":
                if (session.getState().isCompacting) {
                    pending.push({ type: "follow_up", message: command.message });
                } else {
                    session.followUp(command.message);
                }
                output({id, type: "response", command: "follow_up", success: true})
                return;
            case "abort":
                // 不清队列：调用方要取回排队消息，先发 clear_queue 再发 abort
                if (session.getState().isCompacting && pending.length > 0) abortedWhileCompacting = true;
                session.abort()
                output({id, type:"response", command:"abort", success:true})
                return;
            case "clear_queue": {
                // 连同压缩期间缓存的输入一起取回
                const queued = session.clearQueue();
                for (const item of pending) (item.type === "steer" ? queued.steering : queued.followUp).push(item.message);
                pending = [];
                output({ id, type: "response", command: "clear_queue", success: true, data: queued });
                return;
            }
            case "get_state":
                output({id, type:"response", command:"get_state", success: true, data:session.getState()})
                return;
            case "set_model":
                session.setModel(command.model)
                output({id, type:"response", command:"set_model", success:true})
                return;
            case "compact": {
                // 和 prompt 共用 running：压缩期间 prompt 被拒绝，stdin 关闭时也会等它结束
                if (session.getState().isCompacting) {
                    output(failure(id, "compact", COMPACTING_ERROR));
                    return;
                }
                if (running) {
                    output(failure(id, "compact", "有运行中的 prompt，等它结束后再压缩"));
                    return;
                }
                // 压缩完成后才回应：结果放在 data 里；过程通过 compaction_start / compaction_end 事件告诉调用方。
                // 先清 running 再回应：调用方收到响应后马上发下一条命令，不能被当成“还在运行”拒绝
                running = session.compact("manual").then(
                    (result) => {
                        running = undefined;
                        output({ id, type: "response", command: "compact", success: true, data: result ?? null });
                        flushPending();
                    },
                    (error: unknown) => {
                        running = undefined;
                        output(failure(id, "compact", error));
                        flushPending();
                    },
                );
                return;
            }
            default: {
                // 编译期穷尽检查：RpcCommand 新增了类型却忘了处理，这里会报类型错误
                const unknownCommand: never = command;
                const type = (unknownCommand as { type: string }).type;
                output(failure(id, "parse", `未知命令：${type}`));
            }
        }
    }

    return new Promise((resolve) => {
        attachJsonlLineReader(
            io.input,
            (line) => {
                if (!line.trim()) return;
                let command: RpcCommand;
                try {
                    command = parseCommand(line);
                } catch (error) {
                    output(failure(undefined, "parse", error));
                    return;
                }
                handleCommand(command);
            },
            async () => {
                // 调用方关闭 stdin：等当前运行结束再返回，dispose 和退出由 cli.ts 负责
                if (running) await running;
                resolve();
            },
        );
    });
}
