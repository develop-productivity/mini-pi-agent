/**
 * interactive 模式：readline 读输入，事件经 renderer 打到终端（对应 pi 的 modes/interactive）。
 *
 * - 空闲时输入一行 → session.prompt()
 * - 运行中输入一行 → session.steer()，本轮工具执行完后插入
 * - 运行中 Ctrl+C → 先取回排队的输入、再中止；空闲时 Ctrl+C 或 /exit → 退出
 * - 空闲时 /compact → session.compact()；压缩中输入的行先保留，结束后放回输入行（Ctrl+C 中止压缩）
 *
 * 返回的 Promise 在用户退出、且当前运行结束后 resolve；dispose 和退出进程由 cli.ts 负责。
 */
import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import type { Readable, Writable } from "node:stream";
import type { CodingAgentSession } from "../../runtime/coding-agent-session.ts";
import { createRenderer } from "../renderer.ts";
import type { AgentUI, HostOptions } from "../types.ts";

/** 输入输出流：默认是终端，测试里换成内存流。 */
export interface InteractiveIO {
    input: Readable;
    output: Writable;
}

function createConsoleUI(output: Writable): AgentUI {
    return {
        write: (text) => {
            output.write(text);
        },
        writeLine: (text) => {
            output.write(`${text}\n`);
        },
        // CLI 不画状态栏，留给 TUI
        setStatus: () => {},
    };
}

export function runInteractiveMode(
    session: CodingAgentSession,
    options: HostOptions,
    io: InteractiveIO = { input: stdin, output: stdout },
): Promise<void> {
    const consoleUI = createConsoleUI(io.output);
    session.subscribe(createRenderer(consoleUI));

    consoleUI.writeLine(`mini-pi · provider=${options.api.provider} · model=${options.model}`);
    consoleUI.writeLine(`session: ${options.sessionPath}`);
    consoleUI.writeLine("输入后回车发送；运行中再输入会插话（steer）；Ctrl+C 中止，/compact 压缩上下文，/exit 退出。");

    const rl = createInterface({ input: io.input, output: io.output, prompt: "> " });
    // 当前的 prompt 或压缩；有值时说明正忙，close 时要等它结束
    let running: Promise<void> | undefined;
    // 正在压缩：压缩时 Agent 没在运行，输入不能当 steer（会排到下一次 prompt 才插入）。
    // 阈值压缩发生在 session.prompt() 里面，宿主只能从事件知道，所以由事件维护这个标志
    let compacting = false;
    let closed = false;
    let restoreText = "";
    session.subscribe((event) => {
        if (event.type === "compaction_start") compacting = true;
        if (event.type === "compaction_end") compacting = false;
    });

    function showPrompt(): void {
        if (closed) return;
        rl.prompt();
        // 中止时取回的排队输入，放回输入行让用户决定改了再发还是删掉
        if (restoreText) {
            rl.write(restoreText);
            restoreText = "";
        }
    }

    async function run(text: string): Promise<void> {
        try {
            await session.prompt(text);
        } catch (error) {
            consoleUI.writeLine(`[error] ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            running = undefined;
            showPrompt();
        }
    }

    async function compact(): Promise<void> {
        compacting = true;
        try {
            await session.compact();
        } catch {
            // 失败（含 Ctrl+C 中止）已经由 renderer 收到 compaction_end { errorMessage } 显示过，这里不重复打印。
            // compact() 开头的检查（正在运行 / 已 dispose / 正在压缩）在这里都不会触发：调用前已经确认空闲。
        } finally {
            compacting = false;
            running = undefined;
            showPrompt();
        }
    }

    rl.on("line", (line) => {
        const text = line.trim();
        if (text === "/exit") {
            rl.close();
            return;
        }
        if (compacting) {
            // 不当 steer 发，也不丢：和 Ctrl+C 取回排队输入一样，压缩结束后放回输入行
            if (text) restoreText = restoreText ? `${restoreText} ${text}` : text;
            consoleUI.writeLine("(压缩中：这行已保留，压缩结束后放回输入行；Ctrl+C 中止压缩)");
            return;
        }
        if (text === "/compact") {
            if (running) {
                // 不能当 steer 发给模型，也不能在运行中压缩（session.compact 会抛错）
                consoleUI.writeLine("(运行中不能压缩：等本轮结束，或 Ctrl+C 中止后再试)");
                return;
            }
            running = compact();
            return;
        }
        if (!text) {
            if (!running) showPrompt();
            return;
        }
        if (running) {
            session.steer(text);
            consoleUI.writeLine("(已排队：本轮工具执行完后插入)");
            return;
        }
        running = run(text);
    });

    rl.on("SIGINT", () => {
        if (!running) {
            rl.close();
            return;
        }
        // 先取回队列再中止，避免中止生效前 loop 又把它们取走
        const { steering, followUp } = session.clearQueue();
        restoreText = [restoreText, ...steering, ...followUp].filter(Boolean).join(" "); // 追加：压缩中保留的输入也在里面
        session.abort();
        consoleUI.writeLine("\n(已中止)");
    });

    showPrompt();

    return new Promise((resolve) => {
        rl.on("close", async () => {
            closed = true;
            // stdin 被关掉（比如管道输入读完）时，等当前这次运行结束再返回
            if (running) await running;
            resolve();
        });
    });
}
