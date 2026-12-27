/**
 * TUI 组件（参考 pi-tui 的 components，只做这个界面要用的几个）。
 * 每个组件只负责"按宽度把自己画成行"和"处理按键"，不直接写终端；内容变了由使用者调用 renderer.requestRender()。
 */
import type { Component } from "./renderer.ts";
import type { Key } from "./keys.ts";
import { CURSOR_MARKER, INCOMPLETE_ESCAPE_AT_END, sanitize, style, visibleWidth, wrapText } from "./text.ts";

/** 竖直排列子组件。children 可以随时替换（比如输入框和对话框互换）。 */
export class Container implements Component {
    constructor(public children: Component[] = []) {}

    render(width: number): string[] {
        return this.children.flatMap((child) => child.render(width));
    }
}

/** 一段文字：自动折行，每行可以上色。 */
export class Text implements Component {
    constructor(
        public text = "",
        public paint: (line: string) => string = (line) => line,
    ) {}

    render(width: number): string[] {
        if (this.text === "") return [];
        return wrapText(this.text, width).map(this.paint);
    }
}

/** 一条横线，宽度跟着终端走。 */
export class Divider implements Component {
    render(width: number): string[] {
        return [style.dim("─".repeat(Math.max(1, width)))];
    }
}

/**
 * 对话记录：按"逻辑行"存（一条消息里的 \n 分开的每一段），可以继续往最后一行后面追加（流式输出）。
 * 折行结果按宽度缓存：历史很长时每帧只需要重新折最后一行。
 */
export class Transcript implements Component {
    /** 逻辑行；block 不为空时这一项是一个组件（比如 assistant 回复的 Markdown 块），由它自己渲染、自己缓存。 */
    private readonly lines: { text: string; paint: (line: string) => string; block?: Component }[] = [];
    /** 最后一行是否还"开着"（上一次追加没有以 \n 结尾，下一次追加接在它后面）。 */
    private open = false;
    /** 上一次追加末尾没写完的控制序列。 */
    private pendingEscape = "";
    private cache = new Map<number, string[]>();
    private cacheWidth = 0;

    /**
     * 追加文字。text 按 \n 分段：第一段接在开着的最后一行后面（流式输出），其余每段新开一行；
     * 以 \n 结尾表示这一行结束（不新开空行）。paint 只对新开的行生效。
     * streaming：这是流式输出的一个片段（后面还会接着来）。只有这时才把末尾没写完的控制序列留到下一次。
     */
    append(raw: string, paint: (line: string) => string = (line) => line, streaming = false): void {
        // 流式输出时一个控制序列可能被拆在两个 delta 里：末尾没写完的部分留到下一次，否则后半段会作为文字留下。
        // 只留"像是被拆开的"短序列（不跨行、不超过 64 个字符）：没有结束符的 OSC（比如被截断的超链接）
        // 如果一直留着，会把之后追加的内容全部吞掉，对话记录就再也不更新了
        let chunk = (streaming ? this.pendingEscape : "") + raw;
        this.pendingEscape = "";
        if (streaming) {
            const incomplete = INCOMPLETE_ESCAPE_AT_END.exec(chunk);
            if (incomplete && incomplete[0].length <= 64 && !incomplete[0].includes("\n")) {
                this.pendingEscape = incomplete[0];
                chunk = chunk.slice(0, incomplete.index);
            }
        }
        // 外来文字里的控制序列、Tab、\r 会打乱渲染；接在开着的行后面时，Tab 按整行的列数对齐
        const text = sanitize(chunk, this.open ? visibleWidth(this.lines.at(-1)!.text) : 0);
        if (text === "") return;
        const parts = text.split("\n");
        parts.forEach((part, index) => {
            const isLast = index === parts.length - 1;
            if (index === 0 && this.open) {
                this.lines.at(-1)!.text += part;
                this.cache.delete(this.lines.length - 1); // 这一行变了：折行缓存作废
            } else if (!(isLast && part === "")) {
                this.lines.push({ text: part, paint });
            }
        });
        this.open = !text.endsWith("\n");
    }

    /**
     * 追加一个组件块（比如 assistant 回复的 Markdown），之后的内容另起一行。
     * 块里的内容由调用方直接改（比如 Markdown.append），改完请求重画即可。
     */
    addBlock(block: Component): void {
        this.lines.push({ text: "", paint: (line) => line, block });
        this.open = false;
        this.pendingEscape = "";
    }

    /** 当前最后一行是否开着（还在流式追加）。 */
    get isOpen(): boolean {
        return this.open;
    }

    render(width: number): string[] {
        if (width !== this.cacheWidth) {
            this.cache.clear();
            this.cacheWidth = width;
        }
        const out: string[] = [];
        this.lines.forEach((line, index) => {
            if (line.block) {
                out.push(...line.block.render(width));
                return;
            }
            let wrapped = this.cache.get(index);
            if (!wrapped) {
                wrapped = wrapText(line.text, width).map(line.paint);
                this.cache.set(index, wrapped);
            }
            out.push(...wrapped);
        });
        return out;
    }
}

/** 按码点拆字符串（中文、emoji 不会被拆成半个）。 */
const chars = (text: string) => Array.from(text);

/**
 * 输入框：单行内容，超宽时折行显示。支持光标移动、插入删除、Ctrl+U / K / W，Enter 提交。
 * 光标位置用 CURSOR_MARKER 告诉渲染器。
 */
export class Editor implements Component {
    private value: string[] = [];
    private cursor = 0;
    /** 提交（Enter）时调用，参数是当前内容；提交后输入框清空。 */
    onSubmit: (text: string) => void = () => {};

    constructor(private readonly prompt = "› ") {}

    get text(): string {
        return this.value.join("");
    }

    setText(text: string): void {
        this.value = chars(text);
        this.cursor = this.value.length;
    }

    handleInput(key: Key): void {
        switch (key.name) {
            case "char":
                this.insert([key.char]);
                break;
            case "paste":
                // 单行输入框：粘贴的换行变成空格；Tab、控制序列同样会打乱渲染，先清理
                this.insert(chars(sanitize(key.text.replace(/\r\n|\r|\n/g, " ")).replace(/\n/g, " ")));
                break;
            case "enter": {
                const text = this.text;
                this.setText("");
                this.onSubmit(text);
                break;
            }
            case "backspace":
                if (this.cursor > 0) {
                    this.value.splice(this.cursor - 1, 1);
                    this.cursor--;
                }
                break;
            case "delete":
                this.value.splice(this.cursor, 1);
                break;
            case "left":
                this.cursor = Math.max(0, this.cursor - 1);
                break;
            case "right":
                this.cursor = Math.min(this.value.length, this.cursor + 1);
                break;
            case "home":
            case "ctrl-a":
                this.cursor = 0;
                break;
            case "end":
            case "ctrl-e":
                this.cursor = this.value.length;
                break;
            case "ctrl-u":
                this.value.splice(0, this.cursor);
                this.cursor = 0;
                break;
            case "ctrl-k":
                this.value.splice(this.cursor);
                break;
            case "ctrl-w": {
                // 删除光标前的一个词：先跳过空格，再删到下一个空格
                let start = this.cursor;
                while (start > 0 && this.value[start - 1] === " ") start--;
                while (start > 0 && this.value[start - 1] !== " ") start--;
                this.value.splice(start, this.cursor - start);
                this.cursor = start;
                break;
            }
        }
    }

    private insert(text: string[]): void {
        this.value.splice(this.cursor, 0, ...text);
        this.cursor += text.length;
    }

    render(width: number): string[] {
        const before = this.value.slice(0, this.cursor).join("");
        const after = this.value.slice(this.cursor).join("");
        // 光标标记宽度为 0，跟着折行一起走；渲染器再把它换成硬件光标
        const lines = wrapText(`${style.cyan(this.prompt)}${before}${CURSOR_MARKER}${after}`, width);
        // 光标在末尾、而最后一行正好写满：标记会留在这一行行尾（第 width 列，超出屏幕），
        // 终端会把光标夹到最后一个字上。这种情况把光标放到下一行开头，像真正的"下一个字的位置"
        const last = lines.at(-1)!;
        if (last.endsWith(CURSOR_MARKER) && visibleWidth(last) >= width) {
            lines[lines.length - 1] = last.slice(0, -CURSOR_MARKER.length);
            lines.push(CURSOR_MARKER);
        }
        return lines;
    }
}

/**
 * 选择列表：↑↓ 移动，Enter 确认，Esc 取消。用于 extension 的 confirm / select 对话框。
 *
 * 对话框会在用户打字时突然出现（比如运行中正在输入插话，模型发起了危险命令），防误触有两层：
 * - 刚打开的 armDelayMs 毫秒内不认 Enter；
 * - requireMove：用户正在打字（打开前输入框里有内容，或者打开后又打了字）时，必须先按一次 ↑↓ 才认 Enter，
 *   否则那个回车本来是要发送插话的，会直接选中默认项（权限确认的第一项就是允许）。
 * 标题和选项来自模型（问题、命令），先 sanitize：控制序列既会打乱渲染，也能改写屏幕上显示的命令。
 */
export class SelectList implements Component {
    private index: number;
    private readonly openedAt = Date.now();
    private readonly armDelayMs: number;
    private readonly title: string;
    private readonly choices: readonly string[];
    /** 为 true 时要先按一次 ↑↓ 才认 Enter（见类的说明）。 */
    requireMove: boolean;
    private moved = false;

    /** 对话框打开期间用户又打了字：之前按过的 ↑↓ 作废，要重新选一次才认 Enter。 */
    noteTyping(): void {
        this.requireMove = true;
        this.moved = false;
    }
    /** 确认时传选中的项，取消时传 undefined。只调用一次。 */
    onDone: (choice: string | undefined) => void = () => {};

    constructor(title: string, choices: readonly string[], options: { initialIndex?: number; armDelayMs?: number; requireMove?: boolean } = {}) {
        this.title = sanitize(title);
        this.choices = choices.map((choice) => sanitize(choice).replace(/\n/g, " "));
        this.index = Math.min(Math.max(0, options.initialIndex ?? 0), choices.length - 1);
        this.armDelayMs = options.armDelayMs ?? 0;
        this.requireMove = options.requireMove ?? false;
    }

    handleInput(key: Key): void {
        switch (key.name) {
            case "up":
                this.index = (this.index - 1 + this.choices.length) % this.choices.length;
                this.moved = true;
                break;
            case "down":
                this.index = (this.index + 1) % this.choices.length;
                this.moved = true;
                break;
            case "tab":
                // 用户在打字时顺手按的 Tab 不能算"选过了"（权限确认的第二项是本会话始终允许），干脆不响应
                if (this.requireMove) break;
                this.index = (this.index + 1) % this.choices.length;
                break;
            case "enter":
                if (Date.now() - this.openedAt < this.armDelayMs) break; // 刚打开：这个回车多半是打字时顺手按的
                if (this.requireMove && !this.moved) break; // 用户在打字：先用 ↑↓ 选一次才算
                this.onDone(this.choices[this.index]);
                break;
            case "escape":
            case "ctrl-c":
                this.onDone(undefined);
                break;
        }
    }

    render(width: number): string[] {
        const lines = wrapText(this.title, width).map(style.bold);
        this.choices.forEach((choice, i) => {
            const selected = i === this.index;
            const wrapped = wrapText(`${selected ? "❯ " : "  "}${choice}`, width);
            lines.push(...wrapped.map((line) => (selected ? style.cyan(line) : line)));
        });
        const hint = this.requireMove && !this.moved ? "先按 ↑↓ 选择，再回车确认 · Esc 取消 · 打的字已存进输入框" : "↑↓ 选择 · 回车确认 · Esc 取消";
        lines.push(...wrapText(hint, width).map(this.requireMove && !this.moved ? style.yellow : style.dim));
        return lines;
    }
}
