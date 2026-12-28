/**
 * 能保留颜色的折行（参考 pi-tui 的 wrapTextWithAnsi）。
 *
 * 普通的 wrapText 只管宽度：颜色码跟着字符走，折到下一行时颜色"断"在上一行末尾——
 * 下一行开头没有颜色，上一行末尾的颜色又没关，会漏到后面的内容（状态栏、输入框）上。
 * Markdown 一行里有好几种颜色（粗体、行内代码、链接），所以这里：
 *   - 记住当前生效的样式（粗体、斜体、前景色……，见 SgrState）
 *   - 每行开头按状态把还开着的样式重新打开，行尾还有样式开着就用 \x1b[0m 关掉
 * 这样每一行都是"自给自足"的：单独拿出来显示也不会漏色。
 *
 * 按单词折行：一行放不下时优先在最后一个空格处断开（空格本身丢掉）；没有空格（长单词）就按字符断。
 * 中文等全角字符之间本来就可以断行：要挪到下一行的那段里有全角字符时直接按字符断，
 * 不退回到上一个空格（否则 "`interface` 用于描述……" 会在 interface 后面断开，留下很短的一行）。
 */
import { tokens } from "./text.ts";

const RESET = "\x1b[0m";
const SGR = /^\x1b\[([0-9;]*)m$/;

type Token = { text: string; width: number };

/**
 * 当前生效的样式：每类属性只记最后的值（粗体和暗淡共用一个开关 22，所以放在一起）。
 * 重开一行时只需要按这个状态输出几个码，不用把之前出现过的颜色码全部重放。
 */
interface SgrState {
    intensity?: string; // "1" 粗体 / "2" 暗淡
    italic?: boolean;
    underline?: boolean;
    inverse?: boolean;
    strike?: boolean;
    fg?: string; // 如 "36"、"38;5;208"
    bg?: string;
}

/** 应用一个 SGR 序列（\x1b[…m）到状态上；不是 SGR 的序列（比如光标标记）不影响。 */
function applySgr(state: SgrState, sequence: string): void {
    const match = SGR.exec(sequence);
    if (!match) return;
    const params = (match[1] || "0").split(";");
    for (let i = 0; i < params.length; i++) {
        const code = Number(params[i] || "0");
        if (code === 0) for (const key of Object.keys(state)) delete state[key as keyof SgrState];
        else if (code === 1 || code === 2) state.intensity = String(code);
        else if (code === 22) delete state.intensity;
        else if (code === 3) state.italic = true;
        else if (code === 23) delete state.italic;
        else if (code === 4) state.underline = true;
        else if (code === 24) delete state.underline;
        else if (code === 7) state.inverse = true;
        else if (code === 27) delete state.inverse;
        else if (code === 9) state.strike = true;
        else if (code === 29) delete state.strike;
        else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) state.fg = String(code);
        else if (code === 39) delete state.fg;
        else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) state.bg = String(code);
        else if (code === 49) delete state.bg;
        else if (code === 38 || code === 48) {
            // 256 色（38;5;n）或真彩色（38;2;r;g;b）：把后面的参数一起记下
            const take = params[i + 1] === "5" ? 2 : params[i + 1] === "2" ? 4 : 0;
            const value = params.slice(i, i + 1 + take).join(";");
            if (code === 38) state.fg = value;
            else state.bg = value;
            i += take;
        }
    }
}

/** 按状态重新打开样式的序列；没有样式时是空串。 */
function openSequence(state: SgrState): string {
    const codes: string[] = [];
    if (state.intensity) codes.push(state.intensity);
    if (state.italic) codes.push("3");
    if (state.underline) codes.push("4");
    if (state.inverse) codes.push("7");
    if (state.strike) codes.push("9");
    if (state.fg) codes.push(state.fg);
    if (state.bg) codes.push(state.bg);
    return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}

/**
 * 按宽度折行，保留颜色。样式跨段（\n）保持：上一段末尾开着的颜色在下一段开头继续。
 * mode = "char"：按字符断、保留所有空格（代码块用：在空格处断开会丢掉那个空格，读者看不出原文有空格）。
 */
export function wrapAnsi(text: string, width: number, mode: "word" | "char" = "word"): string[] {
    const max = Math.max(1, width);
    const out: string[] = [];
    const state: SgrState = {};

    /** 输出一行：开头按状态重新打开样式，行内的颜色码更新状态，行尾还有样式开着就关掉。 */
    const emit = (line: Token[]) => {
        let text = openSequence(state);
        for (const token of line) {
            text += token.text;
            if (token.width === 0) applySgr(state, token.text);
        }
        if (openSequence(state)) text += RESET;
        out.push(text);
    };

    for (const paragraph of text.split("\n")) {
        let line: Token[] = [];
        let lineWidth = 0;
        let lastSpace = -1; // 当前行里最后一个空格的位置
        for (const token of tokens(paragraph)) {
            if (token.width === 0) {
                line.push(token);
                continue;
            }
            if (lineWidth + token.width > max) {
                if (mode === "char") {
                    // 按字符断：这一行到此为止，当前字符（包括空格）放到下一行开头
                    emit(line);
                    line = [token];
                    lineWidth = token.width;
                    continue;
                }
                if (token.text === " ") {
                    // 正好在空格处放不下：断开，空格丢掉
                    emit(line);
                    line = [];
                    lineWidth = 0;
                    lastSpace = -1;
                    continue;
                }
                const tailHasWide = token.width > 1 || line.slice(lastSpace + 1).some((t) => t.width > 1);
                if (lastSpace > 0 && !tailHasWide) {
                    // 在最后一个空格处断开：空格前面输出，后面（这个单词已经写了的部分）挪到下一行
                    const tail = line.slice(lastSpace + 1);
                    emit(line.slice(0, lastSpace));
                    line = tail;
                    lineWidth = tail.reduce((sum, t) => sum + t.width, 0);
                } else {
                    emit(line);
                    line = [];
                    lineWidth = 0;
                }
                lastSpace = -1;
            }
            line.push(token);
            lineWidth += token.width;
            if (token.text === " ") lastSpace = line.length - 1;
        }
        emit(line);
    }
    return out;
}

/** 一段文字结束时还开着哪些样式（返回重新打开它们的序列，空串表示都关了）。测试用它检查每一行都没有漏色。 */
export function stylesOpenAfter(text: string): string {
    const state: SgrState = {};
    for (const token of tokens(text)) if (token.width === 0) applySgr(state, token.text);
    return openSequence(state);
}
