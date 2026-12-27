/**
 * 终端接口：渲染器只通过它读写，测试里换成假终端（参考 pi-tui 的 Terminal / ProcessTerminal）。
 */
import { stdin, stdout } from "node:process";

export interface TerminalHandlers {
    /** 收到输入字节（raw mode：每个按键直接送来）。 */
    onInput(data: string): void;
    /** 终端大小变了。 */
    onResize(): void;
    /** 输入结束（stdin 关闭）。 */
    onEnd(): void;
}

export interface Terminal {
    readonly columns: number;
    readonly rows: number;
    write(data: string): void;
    start(handlers: TerminalHandlers): void;
    /** 恢复终端：显示光标、关闭括号粘贴、退出 raw mode。可以重复调用。 */
    stop(): void;
}

const ENABLE_PASTE = "\x1b[?2004h";
const DISABLE_PASTE = "\x1b[?2004l";
const SHOW_CURSOR = "\x1b[?25h";

/** 真实终端：process.stdin / stdout。 */
export class ProcessTerminal implements Terminal {
    private handlers?: TerminalHandlers;
    private readonly onData = (data: string) => this.handlers?.onInput(data);
    private readonly onResize = () => this.handlers?.onResize();
    private readonly onEnd = () => this.handlers?.onEnd();
    /** 进程退出时（包括未捕获的异常）也要恢复终端，否则用户的 shell 会停在 raw mode、光标看不见。 */
    private readonly onExit = () => this.stop();

    get columns(): number {
        return stdout.columns || 80;
    }

    get rows(): number {
        return stdout.rows || 24;
    }

    write(data: string): void {
        stdout.write(data);
    }

    start(handlers: TerminalHandlers): void {
        if (!stdin.isTTY || !stdout.isTTY) {
            throw new Error("tui 模式需要在终端里运行（stdin 和 stdout 都是 TTY）；管道或重定向请用 interactive / print / rpc 模式");
        }
        this.handlers = handlers;
        stdin.setRawMode(true);
        stdin.setEncoding("utf8");
        stdin.on("data", this.onData);
        stdin.on("end", this.onEnd);
        stdout.on("resize", this.onResize);
        process.on("exit", this.onExit);
        stdin.resume();
        this.write(ENABLE_PASTE);
    }

    stop(): void {
        if (!this.handlers) return;
        this.handlers = undefined;
        this.write(DISABLE_PASTE + SHOW_CURSOR);
        stdin.off("data", this.onData);
        stdin.off("end", this.onEnd);
        stdout.off("resize", this.onResize);
        process.off("exit", this.onExit);
        if (stdin.isTTY) stdin.setRawMode(false);
        stdin.pause();
    }
}
