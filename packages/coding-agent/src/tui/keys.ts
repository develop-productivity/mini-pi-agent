/**
 * 把终端的输入字节解析成按键（参考 pi-tui 的 keys，只覆盖常用的）。
 *
 * raw mode 下终端不再按行缓冲，每个按键直接送过来：普通字符就是它本身，
 * 方向键等是以 ESC 开头的序列（如 ↑ 是 ESC [ A），Ctrl+字母是 0x01–0x1a。
 * 一次 data 事件里可能有多个按键（比如快速输入、粘贴），所以返回数组。
 */

export type KeyName =
    | "enter"
    | "backspace"
    | "delete"
    | "left"
    | "right"
    | "up"
    | "down"
    | "home"
    | "end"
    | "escape"
    | "tab"
    | "ctrl-a"
    | "ctrl-c"
    | "ctrl-d"
    | "ctrl-e"
    | "ctrl-k"
    | "ctrl-u"
    | "ctrl-w";

export type Key =
    | { name: KeyName }
    /** 可打印字符（一个码点）。 */
    | { name: "char"; char: string }
    /** 括号粘贴（bracketed paste）的内容：整段作为输入，不逐个当按键（粘贴里的换行不能触发发送）。 */
    | { name: "paste"; text: string };

/** 粘贴开始后超过这么久没有任何新输入，就当结束标记丢了（见 KeyParser.pasteOpen）。 */
const PASTE_ABANDON_MS = 10_000;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** ESC 后面的序列 → 按键。xterm 和 VT 两种写法都认。 */
const ESCAPE_SEQUENCES: Record<string, KeyName> = {
    "\x1b[A": "up",
    "\x1b[B": "down",
    "\x1b[C": "right",
    "\x1b[D": "left",
    "\x1bOA": "up",
    "\x1bOB": "down",
    "\x1bOC": "right",
    "\x1bOD": "left",
    "\x1b[H": "home",
    "\x1b[F": "end",
    "\x1bOH": "home",
    "\x1bOF": "end",
    "\x1b[1~": "home",
    "\x1b[4~": "end",
    "\x1b[7~": "home",
    "\x1b[8~": "end",
    "\x1b[3~": "delete",
};

const CONTROL_KEYS: Record<string, KeyName> = {
    "\r": "enter",
    "\n": "enter",
    "\t": "tab",
    "\x7f": "backspace",
    "\x08": "backspace",
    "\x01": "ctrl-a",
    "\x03": "ctrl-c",
    "\x04": "ctrl-d",
    "\x05": "ctrl-e",
    "\x0b": "ctrl-k",
    "\x15": "ctrl-u",
    "\x17": "ctrl-w",
};

/** CSI 序列：ESC [ 参数 中间字节 结束字节。用来跳过不认识的序列，不把它们当成普通字符插进输入框。 */
const CSI_PATTERN = /^\x1b\[[0-?]*[ -/]*[@-~]/;
const SS3_PATTERN = /^\x1bO[@-~]/;

/**
 * 带缓冲的按键解析器。终端的一次按键或一次粘贴不一定在一个 data 事件里到齐：
 * 大段粘贴会被拆成几块，网络慢时方向键的 ESC [ A 也可能被拆开。所以没收完的序列先留在缓冲里，等下一块再解析：
 * - 粘贴开始了但还没收到结束标记：整段留着，收到结束标记再作为一个 paste
 * - ESC 开头、还不完整的序列（"\x1b"、"\x1b["、"\x1b[1"……）：留着
 * 单独的 ESC 要靠超时判定：调用方在 hasPending 为 true 时等一小会儿（几十毫秒）再调用 flush()，
 * 那时还没等到后续字节，才当成 Esc 键（参考 pi 的 stdin-buffer）。
 */
export class KeyParser {
    private buffer = "";
    /**
     * 粘贴的兜底超时到了、但还没收到结束标记：已收到的部分先交出去，之后收到的内容仍然算粘贴（换行不当回车），
     * 直到结束标记出现。否则网络卡顿超过兜底时间时，粘贴的后半段会逐行作为 prompt 发出去。
     */
    private pasteOpen = false;
    /** pasteOpen 时最后一次收到输入的时间：超过 PASTE_ABANDON_MS 没有新内容，就当结束标记丢了，退出粘贴状态。 */
    private lastPasteInput = 0;

    /** 喂入一块输入，返回已经完整的按键。now：当前时间（毫秒），测试里可以传入。 */
    feed(data: string, now: number = Date.now()): Key[] {
        // 终端万一一直不发结束标记：不能让之后打的字永远都算粘贴（回车就再也发不出去了）
        if (this.pasteOpen && now - this.lastPasteInput > PASTE_ABANDON_MS) this.pasteOpen = false;
        this.buffer += data;
        const keys: Key[] = [];
        if (this.pasteOpen) {
            this.lastPasteInput = now;
            const end = this.buffer.indexOf(PASTE_END);
            if (end === -1) {
                // 还没结束：除了末尾可能是半个结束标记的部分，都作为粘贴交出
                const keep = partialSuffix(this.buffer, PASTE_END);
                const text = this.buffer.slice(0, this.buffer.length - keep);
                if (text) keys.push({ name: "paste", text });
                this.buffer = this.buffer.slice(this.buffer.length - keep);
                return keys;
            }
            const text = this.buffer.slice(0, end);
            if (text) keys.push({ name: "paste", text });
            this.buffer = this.buffer.slice(end + PASTE_END.length);
            this.pasteOpen = false;
        }
        const { keys: parsed, rest } = parse(this.buffer, false);
        this.buffer = rest;
        return [...keys, ...parsed];
    }

    /** 缓冲里有没收完的序列（调用方据此设一个短超时，到时调用 flush）。 */
    get hasPending(): boolean {
        return this.buffer !== "";
    }

    /**
     * 缓冲里是一段还没收到结束标记的粘贴，或者可能是粘贴开始标记的前半截（"\x1b[20"）：
     * 调用方应该等久一点，粘贴的块之间可能隔几百毫秒。
     */
    get inPaste(): boolean {
        return this.pasteOpen || this.buffer.startsWith(PASTE_START) || (this.buffer.length > 1 && PASTE_START.startsWith(this.buffer));
    }

    /**
     * 不再等后续字节：缓冲里剩下的按"已经完整"解析（单独的 ESC → Esc 键）。
     * 没结束的粘贴：已收到的部分作为粘贴交出，之后的内容仍算粘贴，直到结束标记（见 pasteOpen）。
     */
    flush(now: number = Date.now()): Key[] {
        if (this.pasteOpen || this.buffer.startsWith(PASTE_START)) {
            const text = this.pasteOpen ? this.buffer : this.buffer.slice(PASTE_START.length);
            this.buffer = "";
            this.pasteOpen = true;
            this.lastPasteInput = now;
            return text ? [{ name: "paste", text }] : [];
        }
        const { keys } = parse(this.buffer, true);
        this.buffer = "";
        return keys;
    }
}

/** text 末尾和 marker 开头重合的最长长度（末尾可能是被拆开的半个标记）。 */
function partialSuffix(text: string, marker: string): number {
    for (let n = Math.min(text.length, marker.length - 1); n > 0; n--) {
        if (marker.startsWith(text.slice(-n))) return n;
    }
    return 0;
}

/** 一次性解析一段完整的输入（测试和不需要缓冲的地方用）。 */
export function parseKeys(data: string): Key[] {
    return parse(data, true).keys;
}

/** 还不完整、可能是某个序列开头的 ESC 片段：ESC、ESC [ 加上参数字节、ESC O、粘贴开始标记的前缀。 */
const INCOMPLETE_ESCAPE = /^\x1b(?:\[[0-?]*[ -/]*|O)?$/;

/**
 * 解析 data。final 为 false 时，末尾不完整的序列不解析，作为 rest 返回（留给下一块）；
 * final 为 true 时全部解析完。
 */
function parse(data: string, final: boolean): { keys: Key[]; rest: string } {
    const keys: Key[] = [];
    let i = 0;
    while (i < data.length) {
        const rest = data.slice(i);
        if (rest.startsWith(PASTE_START)) {
            const end = rest.indexOf(PASTE_END, PASTE_START.length);
            if (end === -1 && !final) return { keys, rest }; // 粘贴还没收完：等结束标记
            const text = end === -1 ? rest.slice(PASTE_START.length) : rest.slice(PASTE_START.length, end);
            keys.push({ name: "paste", text });
            i += end === -1 ? rest.length : end + PASTE_END.length;
            continue;
        }
        if (rest[0] === "\x1b") {
            const match = CSI_PATTERN.exec(rest) ?? SS3_PATTERN.exec(rest);
            if (match) {
                const name = ESCAPE_SEQUENCES[match[0]];
                if (name) keys.push({ name }); // 不认识的序列（如 F 键、焦点事件）忽略
                i += match[0].length;
                continue;
            }
            if (!final && INCOMPLETE_ESCAPE.test(rest)) return { keys, rest }; // 序列还没收完（或者是单独的 ESC）：等
            if (rest.length >= 2 && (rest.codePointAt(1) ?? 0) >= 0x20 && rest[1] !== "\x7f") {
                // ESC 加一个可打印字符：Alt+字母（如 Alt+B / Option+←）。不支持，整个忽略（不能当成 Esc 键：运行中会中止本轮）。
                // ESC 后面跟的是控制字符（如 Ctrl+C）或另一个 ESC：那是两个键，ESC 按 Esc 键处理
                i += 1 + String.fromCodePoint(rest.codePointAt(1) ?? 0).length;
                continue;
            }
            keys.push({ name: "escape" });
            i += 1;
            continue;
        }
        const control = CONTROL_KEYS[rest[0]!];
        if (control) {
            keys.push({ name: control });
            i += 1;
            continue;
        }
        const char = String.fromCodePoint(rest.codePointAt(0) ?? 0);
        const code = char.codePointAt(0) ?? 0;
        if (code >= 0x20) keys.push({ name: "char", char }); // 其余控制字符忽略
        i += char.length;
    }
    return { keys, rest: "" };
}
