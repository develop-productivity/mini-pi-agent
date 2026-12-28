/**
 * 差分渲染器（参考 pi-tui 的 TUI / doRender，简化版）。
 *
 * 组件把自己渲染成"行"的数组；渲染器记住上一帧，每次只把变化的部分写到终端：
 *   1. 根组件 render(width) 得到新的一帧
 *   2. 和上一帧逐行比较，找到第一处变化的行
 *   3. 把硬件光标移到那一行，从那里重写到末尾，再清掉多出来的旧行
 * 对话记录只在末尾追加、输入框在最下面，所以通常只重写最后几行，不闪屏。
 *
 * 主屏幕模式：内容直接画在终端里（不用 alternate screen），超出屏幕的部分进入终端自己的滚动历史。
 * 滚出屏幕的行光标到不了，那里有变化时只能清屏整体重画。
 */
import type { Terminal } from "./terminal.ts";
import { CURSOR_MARKER, truncateToWidth, visibleWidth } from "./text.ts";
import type { Key } from "./keys.ts";

export interface Component {
    /** 按给定宽度渲染成行；每行不能超过 width 列（超过的会被渲染器截断）。 */
    render(width: number): string[];
    handleInput?(key: Key): void;
}

const SYNC_BEGIN = "\x1b[?2026h"; // 同步输出：支持的终端等到 END 才一次性显示，避免中间状态闪烁
const SYNC_END = "\x1b[?2026l";
const CLEAR_LINE = "\x1b[2K";
const CLEAR_BELOW = "\x1b[J";
const CLEAR_ALL = "\x1b[2J\x1b[H\x1b[3J"; // 清屏、光标回左上角、清滚动历史
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

const up = (n: number) => (n > 0 ? `\x1b[${n}A` : "");
const down = (n: number) => (n > 0 ? `\x1b[${n}B` : "");
const right = (n: number) => (n > 0 ? `\x1b[${n}C` : "");

export class Renderer {
    private previousLines: string[] = [];
    private previousWidth = 0;
    private previousRows = 0;
    /** 硬件光标当前在第几行（相对内容的第一行）。 */
    private cursorRow = 0;
    /** 写过的最多行数：用来推算屏幕最上面是第几行（见 viewportTop）。 */
    private maxLinesRendered = 0;
    /** 上一帧的光标位置（undefined 表示隐藏）：内容和光标都没变时什么都不写。 */
    private previousCursor: string | undefined;
    private renderScheduled = false;
    private throttleTimer: ReturnType<typeof setTimeout> | undefined;
    private lastRenderAt = 0;
    private stopped = false;
    /** 统计用（测试检查"只改一行时不整体重画"）。 */
    fullRedraws = 0;

    constructor(
        private readonly terminal: Terminal,
        private readonly root: Component,
    ) {}

    /** 请求重画：同一轮事件循环里的多次请求合并成一次（流式输出时不会每个 token 都写一次终端）。 */
    requestRender(): void {
        if (this.renderScheduled || this.stopped) return;
        this.renderScheduled = true;
        setImmediate(() => {
            this.renderScheduled = false;
            this.render();
        });
    }

    /**
     * 节流的重画请求：距离上一帧不到 ms 毫秒就等到那时再画（流式输出时 delta 来得很勤，
     * 每帧都要重新渲染整条消息；限制帧率让事件循环有空处理按键）。按键等交互仍用 requestRender，立即响应。
     */
    requestRenderThrottled(ms: number): void {
        if (this.stopped || this.renderScheduled || this.throttleTimer) return;
        const wait = this.lastRenderAt + ms - Date.now();
        if (wait <= 0) {
            this.requestRender();
            return;
        }
        this.throttleTimer = setTimeout(() => {
            this.throttleTimer = undefined;
            this.requestRender();
        }, wait);
    }

    /** 立即渲染一帧。 */
    render(): void {
        if (this.stopped) return;
        this.lastRenderAt = Date.now();
        const width = this.terminal.columns;
        const rows = this.terminal.rows;
        const { lines, cursor } = this.prepareFrame(width);

        // 第一帧：从当前位置直接往下写（假设光标在行首）
        if (this.previousWidth === 0) {
            this.fullRender(lines, cursor, false);
        } else if (width !== this.previousWidth || rows !== this.previousRows) {
            // 大小变了：折行结果全变，旧内容的位置也不可靠，整体重画
            this.fullRender(lines, cursor, true);
        } else {
            this.diffRender(lines, cursor);
        }
        this.previousWidth = width;
        this.previousRows = rows;
    }

    /** 停止渲染：光标移到内容末尾的下一行并显示出来，后面的输出（shell 提示符）接在内容下面。 */
    stop(): void {
        if (this.stopped) return;
        this.stopped = true;
        if (this.throttleTimer) clearTimeout(this.throttleTimer);
        const last = Math.max(0, this.previousLines.length - 1);
        this.terminal.write(`${down(last - this.cursorRow)}\r\n${SHOW_CURSOR}`);
    }

    /** 渲染根组件，截断过宽的行，取出光标标记的位置。 */
    private prepareFrame(width: number): { lines: string[]; cursor?: { row: number; col: number } } {
        const lines = this.root.render(width);
        let cursor: { row: number; col: number } | undefined;
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i]!;
            const at = line.indexOf(CURSOR_MARKER);
            if (at !== -1) {
                cursor = { row: i, col: visibleWidth(line.slice(0, at)) };
                line = line.slice(0, at) + line.slice(at + CURSOR_MARKER.length);
            }
            // 截断后行尾的颜色可能没关（关颜色的码在被截掉的部分里）：有颜色码就补一个重置，免得漏到后面的行
            if (visibleWidth(line) > width) line = truncateToWidth(line, width) + (line.includes("\x1b[") ? "\x1b[0m" : "");
            lines[i] = line;
        }
        return cursor ? { lines, cursor } : { lines };
    }

    /**
     * 屏幕最上面是内容的第几行。
     * 没滚动过时内容都在屏幕上（返回 0）；滚动只在往最下面一行之后写的时候发生，那时最后写的行就在屏幕底部，
     * 所以屏幕顶部 = 写过的最多行数 − 屏幕行数。
     */
    private viewportTop(rows: number): number {
        return Math.max(0, this.maxLinesRendered - rows);
    }

    private fullRender(lines: string[], cursor: { row: number; col: number } | undefined, clear: boolean): void {
        this.fullRedraws++;
        let out = SYNC_BEGIN + HIDE_CURSOR;
        out += clear ? CLEAR_ALL : "\r";
        out += lines.join("\r\n");
        this.cursorRow = Math.max(0, lines.length - 1);
        this.maxLinesRendered = clear ? lines.length : Math.max(this.maxLinesRendered, lines.length);
        out += this.positionCursor(cursor) + SYNC_END;
        this.terminal.write(out);
        this.previousLines = lines;
    }

    private diffRender(lines: string[], cursor: { row: number; col: number } | undefined): void {
        const previous = this.previousLines;
        let first = -1;
        const max = Math.max(lines.length, previous.length);
        for (let i = 0; i < max; i++) {
            if (lines[i] !== previous[i]) {
                first = i;
                break;
            }
        }
        if (first === -1) {
            // 内容没变：只可能是光标位置变了
            if (JSON.stringify(cursor) !== this.previousCursor) this.terminal.write(this.positionCursor(cursor));
            return;
        }
        // 变化在屏幕上面（已经滚进滚动历史）：光标到不了，只能整体重画
        if (first < this.viewportTop(this.terminal.rows)) {
            this.fullRender(lines, cursor, true);
            return;
        }

        let out = SYNC_BEGIN + HIDE_CURSOR;
        // 从第一处变化开始重写到末尾（只删了尾部的行时 first 超出新内容，没有要重写的行）
        if (first < lines.length) {
            if (first >= this.maxLinesRendered && first > 0) {
                // 第 first 行从来没写到过（终端上还没有这一行）。光标下移（\x1b[B）到屏幕底部就停住、不会滚动，
                // 所以先移到写过的最后一行（它一定在屏幕上：屏幕底部就是它），再用换行走到新行（在底部时终端会滚动）。
                // 写过、后来又被清掉的行还在屏幕上（是空行），可以直接移过去，走下面的分支
                out += this.moveTo(this.maxLinesRendered - 1) + "\r\n";
                this.cursorRow = first;
            } else {
                out += this.moveTo(first) + "\r";
            }
            for (let i = first; i < lines.length; i++) {
                if (i > first) out += "\r\n"; // 换行：已有的行只是往下移；超过屏幕底部时终端自动滚动
                out += CLEAR_LINE + lines[i];
            }
            this.cursorRow = lines.length - 1;
        }
        // 新内容比旧内容短：从新内容下面那一行的行首开始往下清。
        // 不能在最后一行行尾直接清：一行正好写满时光标停在最后一格上，\x1b[J 会把那一格的字符也擦掉。
        // 那一行一定在屏幕上（旧内容更长，屏幕底部至少到旧内容的最后一行），所以可以用光标下移，不会滚动
        if (previous.length > lines.length) {
            out += this.moveTo(lines.length) + "\r" + CLEAR_BELOW;
        }
        this.maxLinesRendered = Math.max(this.maxLinesRendered, lines.length);
        out += this.positionCursor(cursor) + SYNC_END;
        this.terminal.write(out);
        this.previousLines = lines;
    }

    /** 从当前行移到 row（同一列不变，调用方随后写 \r）。 */
    private moveTo(row: number): string {
        const delta = row - this.cursorRow;
        this.cursorRow = row;
        return delta > 0 ? down(delta) : up(-delta);
    }

    /** 把硬件光标移到光标标记的位置并显示；没有光标标记时保持隐藏。 */
    private positionCursor(cursor: { row: number; col: number } | undefined): string {
        this.previousCursor = JSON.stringify(cursor);
        if (!cursor) return HIDE_CURSOR;
        return this.moveTo(cursor.row) + "\r" + right(cursor.col) + SHOW_CURSOR;
    }
}
