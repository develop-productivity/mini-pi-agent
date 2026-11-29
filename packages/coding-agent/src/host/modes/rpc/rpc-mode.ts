/**
 * rpc 模式：无界面运行，让其他程序（编辑器插件、Web 后端、测试脚本）通过 stdin / stdout 驱动 agent
 * （对应 pi 的 modes/rpc/rpc-mode.ts）。协议见 ./types.ts。
 *
 *   PROVIDER=mock npx tsx packages/coding-agent/src/host/cli.ts --mode rpc
 *   然后往 stdin 写：{"id":"1","type":"prompt","message":"现在几点？"}
 *
 * 和 interactive 的区别只在“输入从哪来、输出到哪去”：session 是同一个，renderer 换成了 JSONL 输出。
 *
 * 命令：prompt 是异步命令（先回应、再在后台运行）；其余都是同步命令（调用后立刻回应）。
 */
import { stdin, stdout } from "node:process";
import type { CodingAgentSession } from "../../../runtime/coding-agent-session.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import type { RpcCommand, RpcCommandType, RpcOutput, RpcResponse } from "./types.ts";

/** stdout 只能写协议数据；所有输出都经过这里。 */
function output(value: RpcOutput): void {
    stdout.write(serializeJsonLine(value));
}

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

export function runRpcMode(session: CodingAgentSession): Promise<void> {
    // Agent 事件原样转发成一行 JSON；调用方靠 type !== "response" 识别事件
    session.subscribe((event) => {
        output(event);
    });

    let running: Promise<void> | undefined;

    function handleCommand(command: RpcCommand): void {
        const { id } = command;
        switch (command.type) {
            case "prompt": {
                // 异步命令的示例：先回应“已接受”，再在后台运行；
                // 运行过程和结果通过事件流（message_* / agent_end）告诉调用方。
                if (running) {
                    output(failure(id, "prompt", "已有运行中的 prompt，请用 steer / follow_up"));
                    return;
                }
                output({ id, type: "response", command: "prompt", success: true });
                running = session
                    .prompt(command.message)
                    .catch((error) => {
                        // 已经回应过 success，这里不能再给同一个 id 回第二条响应；写到 stderr
                        process.stderr.write(`[rpc] prompt failed: ${String(error)}\n`);
                    })
                    .finally(() => {
                        running = undefined;
                    });
                return;
            }
            case "steer": {
                // 同步命令的示例：直接调用、立刻回应
                session.steer(command.message);
                output({ id, type: "response", command: "steer", success: true });
                return;
            }
            case "follow_up":
                session.followUp(command.message)
                output({id, type: "response", command: "follow_up", success: true})
                return;
            case "abort":
                // 不清队列：调用方要取回排队消息，先发 clear_queue 再发 abort
                session.abort()
                output({id, type:"response", command:"abort", success:true})
                return;
            case "clear_queue":
                output({id, type: "response", command:"clear_queue", success:true,  data: session.clearQueue()})
                return;
            case "get_state":
                output({id, type:"response", command:"get_state", success: true, data:session.getState()})
                return;
            case "set_model":
                session.setModel(command.model)
                output({id, type:"response", command:"set_model", success:true})
                return;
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
            stdin,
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
