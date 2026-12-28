/**
 * Markdown 组件（设计见 docs/designs/2026-12-27-tui-markdown.md，参考 pi-tui 的 Markdown 组件）。
 *
 * marked 把文字解析成 token 树（块：标题、段落、列表、代码块……；行内：粗体、行内代码、链接……），
 * 这里把 token 按宽度渲染成带颜色的行。颜色只用 16 色 ANSI；每一行都由 wrapAnsi 保证行尾颜色已关闭。
 *
 * 流式输出：每来一段文字就 setText 整条消息，render 时重新解析；结果按"文字 + 宽度"缓存，
 * 历史消息不会重复解析。没写完的代码块（只有开头的 ```）marked 会把剩下的都当成代码，正好是"代码还在输出"的样子。
 */
import { marked, type Token, type Tokens } from "marked";
import type { Component } from "./renderer.ts";
import { wrapAnsi } from "./ansi-wrap.ts";
import { highlightCode } from "./highlight.ts";
import { expandTabs, sanitize, style, truncateToWidth, visibleWidth, wrapText } from "./text.ts";

const ITALIC = (text: string) => `\x1b[3m${text}\x1b[23m`;
const STRIKE = (text: string) => `\x1b[9m${text}\x1b[29m`;
const UNDERLINE = (text: string) => `\x1b[4m${text}\x1b[24m`;
const BLUE = (text: string) => `\x1b[34m${text}\x1b[39m`;

export class Markdown implements Component {
    private text = "";
    private cache?: { text: string; width: number; lines: string[] };

    constructor(text = "") {
        this.text = text;
    }

    setText(text: string): void {
        this.text = text;
    }

    append(delta: string): void {
        this.text += delta;
    }

    get value(): string {
        return this.text;
    }

    render(width: number): string[] {
        if (this.cache && this.cache.text === this.text && this.cache.width === width) return this.cache.lines;
        const lines = renderMarkdown(this.text, width);
        this.cache = { text: this.text, width, lines };
        return lines;
    }
}

/** 把一段 Markdown 渲染成行（纯函数，测试直接用）。解析出错时按纯文字显示。 */
export function renderMarkdown(source: string, width: number): string[] {
    // 先去掉外来的控制序列（颜色由这里自己加）；Tab 留给 marked（它按 4 列理解缩进），解析完再展开
    const text = sanitize(source, 0, "keep");
    if (text.trim() === "") return [];
    try {
        const tokens = marked.lexer(text, { gfm: true });
        return tidy(renderBlocks(tokens, Math.max(1, width)));
    } catch {
        return wrapText(text, width);
    }
}

/** 去掉开头和末尾的空行，连续的空行合成一个。 */
function tidy(lines: string[]): string[] {
    const out: string[] = [];
    for (const line of lines) {
        if (line === "" && (out.length === 0 || out.at(-1) === "")) continue;
        out.push(line);
    }
    while (out.at(-1) === "") out.pop();
    return out;
}

/** 给内容加前缀（列表的标记、引用的竖线）：第一行用 first，其余行用 rest。宽度不够时不加缩进，保证每行能放下字。 */
function withPrefix(width: number, first: string, rest: string, render: (innerWidth: number) => string[]): string[] {
    const prefixWidth = visibleWidth(first);
    if (width - prefixWidth < Math.ceil(width / 2)) return render(width); // 太窄：缩进最多占一半宽度
    return render(width - prefixWidth).map((line, i) => (i === 0 ? first : rest) + line);
}

function renderBlocks(tokens: Token[], width: number): string[] {
    const lines: string[] = [];
    for (const token of tokens) lines.push(...renderBlock(token, width));
    return lines;
}

function renderBlock(token: Token, width: number): string[] {
    switch (token.type) {
        case "heading": {
            const heading = token as Tokens.Heading;
            const text = style.bold(style.cyan(renderInline(heading.tokens)));
            const lines = wrapAnsi(text, width);
            if (heading.depth === 1) lines.push(style.dim("═".repeat(Math.min(width, Math.max(...lines.map(visibleWidth))))));
            return [...lines, ""];
        }
        case "paragraph":
            return [...wrapAnsi(renderInline((token as Tokens.Paragraph).tokens), width), ""];
        case "text": {
            // 紧凑列表里的项：块级的 text token，可能带行内 token
            const text = token as Tokens.Text;
            return wrapAnsi(text.tokens ? renderInline(text.tokens) : text.text, width);
        }
        case "code":
            return [...renderCode(token as Tokens.Code, width), ""];
        case "blockquote":
            return [
                ...withPrefix(width, style.dim("│ "), style.dim("│ "), (inner) => tidy(renderBlocks((token as Tokens.Blockquote).tokens, inner))),
                "",
            ];
        case "list":
            return [...renderList(token as Tokens.List, width), ""];
        case "hr":
            return [style.dim("─".repeat(width)), ""];
        case "table":
            return [...renderTable(token as Tokens.Table, width), ""];
        case "space":
            return [""];
        case "html":
            return [...wrapText(expandTabs((token as Tokens.HTML).text.trimEnd()), width).map(style.dim), ""];
        case "def": {
            // 引用式链接的定义（[r]: http://x）：链接本身已经显示了网址，定义不再显示。
            // 脚注（[^1]: note）marked 不支持，也被解析成定义：原样显示文字（设计：脚注不处理）
            const def = token as Tokens.Def;
            return def.tag.startsWith("^") ? [...wrapText(expandTabs(def.raw.trim()), width), ""] : [];
        }
        default:
            // 不认识的块（脚注定义等）：有原文就原样显示
            return "raw" in token && typeof token.raw === "string" && token.raw.trim() ? [...wrapText(expandTabs(token.raw.trimEnd()), width), ""] : [];
    }
}

/** 还在输出的代码块超过这么多字符就先不高亮（每帧重新高亮几十 KB 的代码要几十毫秒）。 */
const STREAMING_HIGHLIGHT_LIMIT = 8192;

/** 围栏代码块还没写到结束的 ```（流式输出中）。缩进式代码块没有围栏，算写完了。 */
function isUnclosedFence(token: Tokens.Code): boolean {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw);
    if (!fence) return false;
    const lines = token.raw.trimEnd().split("\n");
    if (lines.length < 2) return true; // 只有开头一行
    const last = lines.at(-1)!.trim();
    return !(last.startsWith(fence[1]![0]!.repeat(fence[1]!.length)) && /^(`+|~+)$/.test(last));
}

function renderCode(token: Tokens.Code, width: number): string[] {
    const lang = token.lang?.trim().split(/\s+/)[0] ?? "";
    const label = lang ? `─ ${lang} ` : "";
    // 极窄终端时语言名可能比宽度还长：截断
    const top = style.dim(truncateToWidth(`${label}${"─".repeat(Math.max(0, width - visibleWidth(label)))}`, width));
    const text = expandTabs(token.text);
    // 还在输出的代码块（没有结束的 ```）每来一段文字都会变，缓存不起作用：
    // 没写语言时先不高亮（自动识别很慢），很长时也先不高亮，写完再上色
    const streaming = isUnclosedFence(token);
    const code = streaming && (!lang || text.length > STREAMING_HIGHLIGHT_LIMIT) ? text : highlightCode(text, lang || undefined);
    // 代码按字符断行（保留颜色和所有空格），每行前面空两格
    const body = withPrefix(width, "  ", "  ", (inner) => wrapAnsi(code, inner, "char"));
    return [top, ...body, style.dim("─".repeat(width))];
}

function renderList(list: Tokens.List, width: number): string[] {
    const lines: string[] = [];
    const start = typeof list.start === "number" ? list.start : 1;
    const markers = list.items.map((_, i) => (list.ordered ? `${start + i}. ` : "• "));
    const markerWidth = Math.max(...markers.map(visibleWidth));
    list.items.forEach((item, i) => {
        const marker = markers[i]!.padEnd(markerWidth);
        const box = item.task ? (item.checked ? "☑ " : "☐ ") : "";
        // checkbox token 已经由 box 显示了，渲染内容时跳过
        const content = item.tokens.filter((t) => t.type !== "checkbox");
        const itemLines = withPrefix(width, style.cyan(marker) + box, " ".repeat(markerWidth + visibleWidth(box)), (inner) =>
            tidy(renderBlocks(content, inner)),
        );
        lines.push(...itemLines);
        if (list.loose && i < list.items.length - 1) lines.push("");
    });
    return lines;
}

function renderTable(table: Tokens.Table, width: number): string[] {
    const header = table.header.map((cell) => renderInline(cell.tokens));
    const rows = table.rows.map((row) => row.map((cell) => renderInline(cell.tokens)));
    const columns = header.length;
    const widths = header.map((cell, c) => Math.max(visibleWidth(cell), ...rows.map((row) => visibleWidth(row[c] ?? ""))));
    const total = widths.reduce((sum, w) => sum + w, 0) + 3 * (columns - 1);
    if (total <= width) {
        const pad = (text: string, c: number) => {
            const space = widths[c]! - visibleWidth(text);
            const align = table.align[c];
            if (align === "right") return " ".repeat(space) + text;
            if (align === "center") return " ".repeat(Math.floor(space / 2)) + text + " ".repeat(Math.ceil(space / 2));
            return text + " ".repeat(space);
        };
        const line = (cells: string[]) => cells.map((cell, c) => pad(cell, c)).join(style.dim(" │ "));
        return [
            line(header.map((cell) => style.bold(cell))),
            style.dim(widths.map((w) => "─".repeat(w)).join("─┼─")),
            ...rows.map((row) => line(header.map((_, c) => row[c] ?? ""))),
        ];
    }
    // 放不下：每行一项，竖着显示"列名: 值"
    const lines: string[] = [];
    rows.forEach((row, r) => {
        if (r > 0) lines.push(style.dim("─".repeat(Math.min(width, 20))));
        header.forEach((name, c) => lines.push(...wrapAnsi(`${style.bold(name)}: ${row[c] ?? ""}`, width)));
    });
    return lines;
}

/** 行内 token → 带颜色的一段文字（还没折行）。 */
function renderInline(tokens: Token[] | undefined): string {
    if (!tokens) return "";
    return tokens.map(renderInlineToken).join("");
}

function renderInlineToken(token: Token): string {
    switch (token.type) {
        case "text": {
            const text = token as Tokens.Text;
            // 段落里的软换行（单个 \n）按空格显示
            return text.tokens ? renderInline(text.tokens) : expandTabs(text.text.replace(/\n/g, " "));
        }
        case "escape":
            return (token as Tokens.Escape).text;
        case "strong":
            return style.bold(renderInline((token as Tokens.Strong).tokens));
        case "em":
            return ITALIC(renderInline((token as Tokens.Em).tokens));
        case "del":
            return STRIKE(renderInline((token as Tokens.Del).tokens));
        case "codespan":
            return style.yellow(expandTabs((token as Tokens.Codespan).text));
        case "link": {
            const link = token as Tokens.Link;
            // 脚注引用（[^1]）：marked 不支持脚注，会当成引用式链接。原样显示文字
            if (link.raw.startsWith("[^")) return link.raw;
            const label = renderInline(link.tokens);
            const plain = link.tokens.map((t) => ("text" in t ? String(t.text) : "")).join("");
            // 链接文字就是网址本身（自动链接）时不重复显示
            return plain === link.href ? UNDERLINE(BLUE(label)) : `${UNDERLINE(BLUE(label))} ${style.dim(`(${link.href})`)}`;
        }
        case "image": {
            const image = token as Tokens.Image;
            return style.dim(`[图片: ${image.text || image.href}]`);
        }
        case "br":
            return "\n";
        case "html":
            return style.dim(expandTabs((token as Tokens.HTML).text));
        default:
            return "raw" in token && typeof token.raw === "string" ? expandTabs(token.raw) : "";
    }
}
