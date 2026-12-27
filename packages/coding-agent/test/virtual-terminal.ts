/**
 * 测试用的假终端：实现 Terminal 接口，把写入的控制序列应用到一个字符网格上（只支持渲染器用到的序列）。
 * 测试据此检查"屏幕上到底显示了什么"，而不是比较控制序列字符串。
 *
 * 支持：可打印字符（全角占 2 格）、\r、\n（到底部时滚动，滚出去的行进入 scrollback）、
 * CSI A/B/C/D（光标移动）、2K（清行）、J（清到屏幕末尾）、2J（清屏）、H（回左上角）、3J（清 scrollback）、
 * ?25h/l（显示/隐藏光标）；其余序列（颜色、同步输出、括号粘贴）忽略。
 */
import type { Terminal, TerminalHandlers } from "../src/tui/terminal.ts";
import { charWidth } from "../src/tui/text.ts";

const CSI = /^\x1b\[([0-?]*)[ -/]*([@-~])/;
const STRING_SEQUENCE = /^\x1b[\]_][^\x07]*\x07/;

export class VirtualTerminal implements Terminal {
    private grid: string[][] = [];
    scrollback: string[] = [];
    cursorX = 0;
    cursorY = 0;
    cursorVisible = true;
    /** 写满一行最后一格后，下一个字符才换行（和真实终端的 pending wrap 一样）。 */
    private pendingWrap = false;
    readonly writes: string[] = [];
    private handlers?: TerminalHandlers;
    stopped = false;

    constructor(
        public columns: number,
        public rows: number,
    ) {
        this.grid = Array.from({ length: rows }, () => this.emptyRow());
    }

    private emptyRow(): string[] {
        return Array.from({ length: this.columns }, () => " ");
    }

    start(handlers: TerminalHandlers): void {
        this.handlers = handlers;
    }

    stop(): void {
        this.stopped = true;
    }

    /** 模拟用户输入。 */
    input(data: string): void {
        this.handlers?.onInput(data);
    }

    /** 模拟 stdin 关闭。 */
    end(): void {
        this.handlers?.onEnd();
    }

    /** 模拟终端大小变化（内容清空：渲染器在大小变化时会清屏整体重画）。 */
    resize(columns: number, rows: number): void {
        this.columns = columns;
        this.rows = rows;
        this.grid = Array.from({ length: rows }, () => this.emptyRow());
        this.cursorX = 0;
        this.cursorY = 0;
        this.handlers?.onResize();
    }

    write(data: string): void {
        this.writes.push(data);
        let i = 0;
        while (i < data.length) {
            const rest = data.slice(i);
            if (rest[0] === "\x1b") {
                const csi = CSI.exec(rest);
                if (csi) {
                    this.applyCsi(csi[1] ?? "", csi[2]!);
                    i += csi[0].length;
                    continue;
                }
                const string = STRING_SEQUENCE.exec(rest);
                if (string) {
                    i += string[0].length;
                    continue;
                }
                throw new Error(`假终端不认识的序列：${JSON.stringify(rest.slice(0, 10))}`);
            }
            let char = String.fromCodePoint(rest.codePointAt(0) ?? 0);
            if (rest[char.length] === "\ufe0f") char += "\ufe0f"; // 字符 + VS16：按 emoji 样式显示，占 2 格（和 charWidth 一致）
            i += char.length;
            if (char === "\r") {
                this.cursorX = 0;
                this.pendingWrap = false;
            } else if (char === "\n") {
                this.lineFeed();
                this.pendingWrap = false;
            } else {
                this.put(char);
            }
        }
    }

    private put(char: string): void {
        const width = charWidth(char);
        if (width === 0) return;
        if (this.pendingWrap || this.cursorX + width > this.columns) {
            this.cursorX = 0;
            this.lineFeed();
            this.pendingWrap = false;
        }
        const row = this.grid[this.cursorY]!;
        row[this.cursorX] = char;
        if (width === 2) row[this.cursorX + 1] = ""; // 全角字符的第二格
        this.cursorX += width;
        if (this.cursorX >= this.columns) {
            this.cursorX = this.columns - 1;
            this.pendingWrap = true;
        }
    }

    private lineFeed(): void {
        if (this.cursorY === this.rows - 1) {
            this.scrollback.push(this.rowText(this.grid.shift()!));
            this.grid.push(this.emptyRow());
        } else {
            this.cursorY++;
        }
    }

    private applyCsi(params: string, final: string): void {
        const n = Math.max(1, Number(params) || 1);
        if (final !== "m" && !params.startsWith("?")) this.pendingWrap = false;
        switch (final) {
            case "A":
                this.cursorY = Math.max(0, this.cursorY - n);
                break;
            case "B":
                this.cursorY = Math.min(this.rows - 1, this.cursorY + n);
                break;
            case "C":
                this.cursorX = Math.min(this.columns - 1, this.cursorX + n);
                break;
            case "D":
                this.cursorX = Math.max(0, this.cursorX - n);
                break;
            case "H":
                this.cursorX = 0;
                this.cursorY = 0;
                break;
            case "K":
                if (params === "2") this.grid[this.cursorY] = this.emptyRow();
                break;
            case "J":
                if (params === "" || params === "0") {
                    const row = this.grid[this.cursorY]!;
                    for (let x = this.cursorX; x < this.columns; x++) row[x] = " ";
                    for (let y = this.cursorY + 1; y < this.rows; y++) this.grid[y] = this.emptyRow();
                } else if (params === "2") {
                    this.grid = Array.from({ length: this.rows }, () => this.emptyRow());
                } else if (params === "3") {
                    this.scrollback = [];
                }
                break;
            case "h":
            case "l":
                if (params === "?25") this.cursorVisible = final === "h";
                break;
        }
    }

    private rowText(row: string[]): string {
        return row.join("").trimEnd();
    }

    /** 屏幕上的每一行（去掉行尾空格）。 */
    screen(): string[] {
        return this.grid.map((row) => this.rowText(row));
    }

    /** scrollback 加屏幕，去掉末尾的空行：等于渲染器画出的全部内容。 */
    allLines(): string[] {
        const lines = [...this.scrollback, ...this.screen()];
        while (lines.length > 0 && lines.at(-1) === "") lines.pop();
        return lines;
    }

    /** 屏幕上的全部文字（方便用 includes 检查）。 */
    text(): string {
        return [...this.scrollback, ...this.screen()].join("\n");
    }
}
