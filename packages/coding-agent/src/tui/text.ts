/**
 * 终端文字的宽度、折行和截断（参考 pi-tui 的 utils）。
 *
 * 终端按"列"排版：ASCII 占 1 列，中文等全角字符占 2 列，ANSI 控制序列（颜色、光标标记）占 0 列。
 * 渲染器要求每一行都不超过终端宽度，否则终端会自动折行，行号就对不上了。
 */

/** 渲染器用的光标标记：组件把它插在光标位置，渲染器找到后删掉，并把硬件光标移到那里（参考 pi 的 CURSOR_MARKER）。 */
export const CURSOR_MARKER = "\x1b_mini-pi:cursor\x07";

/**
 * 一个 ANSI 控制序列：CSI（ESC [ ... 结束字节）、OSC / APC（ESC ] 或 ESC _ ... BEL）。
 * 结束字节的范围 0x40–0x7e 来自 ECMA-48。
 */
const ANSI_PATTERN = /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]_][^\x07]*\x07)/;

/** 字符占几列：组合用字符 0 列，全角（东亚宽字符、多数 emoji）2 列，其余 1 列。 */
export function charWidth(char: string): number {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0) return 0;
    if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0; // 控制字符
    if (code >= 0x300 && code <= 0x36f) return 0; // 组合附加符号
    if (code === 0x200b || code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f)) return 0; // 零宽、变体选择符
    if (
        (code >= 0x1100 && code <= 0x115f) || // 韩文字母
        (code >= 0x2e80 && code <= 0x303e) || // CJK 部首、符号
        (code >= 0x3041 && code <= 0x33ff) || // 假名、CJK 符号
        (code >= 0x3400 && code <= 0x4dbf) || // CJK 扩展 A
        (code >= 0x4e00 && code <= 0x9fff) || // CJK 统一汉字
        (code >= 0xa000 && code <= 0xa4cf) || // 彝文
        (code >= 0xac00 && code <= 0xd7a3) || // 韩文音节
        (code >= 0xf900 && code <= 0xfaff) || // CJK 兼容汉字
        (code >= 0xfe30 && code <= 0xfe4f) || // CJK 兼容形式
        (code >= 0xff00 && code <= 0xff60) || // 全角 ASCII
        (code >= 0xffe0 && code <= 0xffe6) || // 全角符号
        (code >= 0x1f300 && code <= 0x1f64f) || // emoji：符号、表情
        (code >= 0x1f900 && code <= 0x1f9ff) || // emoji：补充
        (code >= 0x20000 && code <= 0x3fffd) // CJK 扩展 B 以后
    ) {
        return 2;
    }
    return 1;
}

/** 把字符串拆成"控制序列"和"单个字符"两种片段：控制序列宽度为 0，原样保留。 */
function* tokens(text: string): Generator<{ text: string; width: number }> {
    let i = 0;
    while (i < text.length) {
        if (text[i] === "\x1b") {
            const match = ANSI_PATTERN.exec(text.slice(i));
            if (match) {
                yield { text: match[0], width: 0 };
                i += match[0].length;
                continue;
            }
        }
        const char = String.fromCodePoint(text.codePointAt(i) ?? 0); // 按码点取，emoji 等代理对不会被拆开
        yield { text: char, width: charWidth(char) };
        i += char.length;
    }
}

/** 显示宽度（列数）：忽略控制序列。 */
export function visibleWidth(text: string): number {
    let width = 0;
    for (const token of tokens(text)) width += token.width;
    return width;
}

/**
 * 按宽度折行：先按 \n 分段，每段再按字符折（不按单词：中文没有空格，按字符折也让光标位置好算）。
 * 控制序列跟着前一个字符走，不占宽度。空段得到一个空行。
 */
export function wrapText(text: string, width: number): string[] {
    const max = Math.max(1, width);
    const lines: string[] = [];
    for (const paragraph of text.split("\n")) {
        let line = "";
        let lineWidth = 0;
        for (const token of tokens(paragraph)) {
            if (token.width > 0 && lineWidth + token.width > max) {
                lines.push(line);
                line = "";
                lineWidth = 0;
            }
            line += token.text;
            lineWidth += token.width;
        }
        lines.push(line);
    }
    return lines;
}

/** 截断到不超过 width 列（渲染器的兜底：组件给的行太宽时不让终端自动折行）。 */
export function truncateToWidth(text: string, width: number): string {
    let out = "";
    let used = 0;
    for (const token of tokens(text)) {
        if (used + token.width > width) break;
        out += token.text;
        used += token.width;
    }
    return out;
}

/** 少量颜色：只在整行外面包一层，不跨行（折行之后再上色，避免颜色码被拆到两行）。 */
export const style = {
    dim: (text: string) => `\x1b[2m${text}\x1b[22m`,
    bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    inverse: (text: string) => `\x1b[7m${text}\x1b[27m`,
    cyan: (text: string) => `\x1b[36m${text}\x1b[39m`,
    green: (text: string) => `\x1b[32m${text}\x1b[39m`,
    yellow: (text: string) => `\x1b[33m${text}\x1b[39m`,
    red: (text: string) => `\x1b[31m${text}\x1b[39m`,
};
