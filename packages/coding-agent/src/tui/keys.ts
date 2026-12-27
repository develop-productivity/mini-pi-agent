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

export function parseKeys(data: string): Key[] {
    const keys: Key[] = [];
    let i = 0;
    while (i < data.length) {
        const rest = data.slice(i);
        if (rest.startsWith(PASTE_START)) {
            const end = rest.indexOf(PASTE_END, PASTE_START.length);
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
            // 单独的 ESC（或 ESC 后面跟的不是序列）：当 Esc 键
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
    return keys;
}
