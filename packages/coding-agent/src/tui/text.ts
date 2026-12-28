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

/** 默认按 emoji 样式显示的字符（✅ 🚀 等），终端里占 2 列。 */
const EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
/** 变体选择符 16：跟在字符后面要求按 emoji 样式显示（⚠️ ❤️），也占 2 列。 */
const VS16 = "\ufe0f";

/** 字符占几列：组合用字符 0 列，全角（东亚宽字符、emoji）2 列，其余 1 列。 */
export function charWidth(char: string): number {
    const code = char.codePointAt(0) ?? 0;
    if (char.length > 1 && char.endsWith(VS16)) return 2; // tokens() 把"字符 + VS16"合成一个
    if (EMOJI_PRESENTATION.test(char)) return 2;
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
export function* tokens(text: string): Generator<{ text: string; width: number }> {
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
        let char = String.fromCodePoint(text.codePointAt(i) ?? 0); // 按码点取，emoji 等代理对不会被拆开
        if (text[i + char.length] === VS16) char += VS16; // 后面跟着 VS16：和它合成一个（宽度按 emoji 算）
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

/**
 * 任何控制序列，用于清理外来文字：CSI（ESC [ …）、OSC / DCS / APC 等字符串序列（ESC ] … BEL）、
 * ESC 加一个 0x40–0x5f 的字符（其余 Fe 序列）。孤立的 ESC 只去掉它自己，不吞后面的正常字符。
 */
const ANY_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_P^][^\x07\x1b\n]*(?:\x07|\x1b\\)?|[@-Z\\])?/g; // 字符串序列不跨行：没有结束符时不能把换行一起吞掉

/** 文字末尾一段还没写完的控制序列（流式输出时一个序列可能被拆在两个 delta 里）。 */
export const INCOMPLETE_ESCAPE_AT_END = /\x1b(?:\[[0-?]*[ -/]*|[\]_P^][^\x07\x1b\n]*)?$/;

/**
 * 清理要显示的外来文字（模型回复、工具结果、诊断）：
 * - 去掉所有控制序列：工具输出里的颜色、清屏、光标移动会直接改动屏幕，打乱差分渲染；颜色由组件自己加
 * - \r\n 变成 \n；一行里有单独的 \r（进度条）时只留最后一个 \r 后面的内容，和终端里最后看到的一样
 * - Tab 展开成空格（到下一个 8 列的位置）：终端里 Tab 的宽度取决于光标位置，渲染器算不出。
 *   startColumn：第一行从第几列开始（流式输出时接在已有内容后面，Tab 要按整行的列数对齐）
 * - 其余控制字符去掉
 */
export function sanitize(text: string, startColumn = 0, tabs: "expand" | "keep" = "expand"): string {
    const cleaned = text
        .replace(ANY_ESCAPE, "")
        .replace(/\r\n/g, "\n")
        .split("\n")
        .map((line) => line.replace(/\r+$/, "")) // 行尾的 \r（CRLF 被拆开、或 CRLF 的最后一行）只是回车，不是"覆盖重写"
        .map((line) => (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line))
        .join("\n")
        .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    // tabs = "keep"：交给 marked 之前不能展开（CommonMark 按 4 列理解 Tab，展开成 8 个空格会破坏嵌套列表），解析完再展开
    return tabs === "keep" ? cleaned : expandTabs(cleaned, startColumn);
}

/**
 * Tab 展开成空格（到下一个 8 列的位置）。startColumn：第一行从第几列开始。
 * 文字里可以带颜色码（按 0 列算），所以 Markdown 可以先拼好整行带颜色的文字，再按整行的列数展开。
 */
export function expandTabs(text: string, startColumn = 0): string {
    if (!text.includes("\t")) return text;
    return text
        .split("\n")
        .map((line, index) => {
            let out = "";
            let column = index === 0 ? startColumn : 0;
            for (const token of tokens(line)) {
                if (token.text === "\t") {
                    const spaces = 8 - (column % 8);
                    out += " ".repeat(spaces);
                    column += spaces;
                } else {
                    out += token.text;
                    column += token.width;
                }
            }
            return out;
        })
        .join("\n");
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
