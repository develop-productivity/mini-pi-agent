/**
 * TUI 的 Markdown 渲染和代码高亮（docs/designs/2026-12-27-tui-markdown.md）。
 * 除了内容，还检查两条硬性要求：每行不超过宽度、每行结尾没有开着的颜色（否则会漏到状态栏和输入框上）。
 */
import assert from "node:assert/strict";
import { stylesOpenAfter, wrapAnsi } from "../src/tui/ansi-wrap.ts";
import { Transcript } from "../src/tui/components.ts";
import { highlightCode, highlightStats } from "../src/tui/highlight.ts";
import { Markdown, renderMarkdown } from "../src/tui/markdown.ts";
import { style, visibleWidth } from "../src/tui/text.ts";
import { Renderer } from "../src/tui/renderer.ts";

const plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "");

/** 每行不超宽、结尾没有开着的样式。 */
function checkLines(lines: string[], width: number, what: string): void {
    lines.forEach((line, i) => {
        assert.ok(visibleWidth(line) <= width, `${what} 第 ${i} 行超宽（${visibleWidth(line)} > ${width}）：${JSON.stringify(line)}`);
        assert.equal(stylesOpenAfter(line), "", `${what} 第 ${i} 行结尾还有开着的样式：${JSON.stringify(line)}`);
    });
}

// ---- wrapAnsi：保留颜色的折行 ----

{
    const lines = wrapAnsi(`aa ${style.bold(`bold text ${style.cyan("cyan words here")} done`)} end`, 10);
    assert.deepEqual(lines.map(plain), ["aa bold", "text cyan", "words here", "done end"], "按单词折行");
    checkLines(lines, 10, "wrapAnsi");
    assert.ok(lines[1]!.startsWith("\x1b[1m"), "折到下一行时重新打开粗体");
    assert.ok(lines[2]!.startsWith("\x1b[1;36m"), "粗体和颜色都重新打开");
    assert.deepEqual(wrapAnsi("abcdefghijkl", 5).map(plain), ["abcde", "fghij", "kl"], "没有空格的长单词按字符断");
    assert.deepEqual(wrapAnsi("中文中文中文", 5).map(plain), ["中文", "中文", "中文"]);
    assert.deepEqual(wrapAnsi("interface 用于描述对象的形状", 16).map(plain), ["interface 用于描", "述对象的形状"], "中文之间直接断，不退回到上一个空格");
    assert.deepEqual(wrapAnsi(`${style.red("a\nb")}`, 10).map(plain), ["a", "b"]);
    assert.ok(wrapAnsi(`${style.red("a\nb")}`, 10)[1]!.startsWith("\x1b[31m"), "颜色跨 \\n 延续");
    assert.equal(stylesOpenAfter("\x1b[38;5;208mx\x1b[39m"), "");
    assert.equal(stylesOpenAfter("\x1b[38;5;208mx"), "\x1b[38;5;208m", "256 色也能记住");
}

// ---- 代码高亮 ----

{
    const ts = highlightCode('const x = "s"; // note', "ts");
    assert.ok(ts.includes("\x1b[35mconst"), "关键字上色");
    assert.ok(ts.includes('\x1b[32m"s"'), "字符串上色");
    assert.ok(ts.includes("\x1b[90m// note"), "注释上色");
    assert.equal(plain(ts), 'const x = "s"; // note', "去掉颜色后和原文一样（HTML 实体已还原）");
    assert.equal(plain(highlightCode("a < b && c > d", "js")), "a < b && c > d");
    assert.equal(highlightCode("just some words", "nosuchlang"), "just some words", "不认识的语言、识别不出：原样");
    assert.ok(highlightCode("def f(x):\n    return x\n").includes("\x1b["), "没写语言：自动识别");
    assert.equal(stylesOpenAfter(highlightCode("/* unterminated", "c")), "", "没结束的注释：highlight.js 也会关上颜色");
}

// ---- Markdown ----

const sample = [
    "# 标题 Title",
    "",
    "Some **bold**, *italic*, ~~gone~~, `code` and [a link](https://example.com).",
    "Soft break joins lines.",
    "",
    "- first item with a long text that has to wrap at the edge",
    "- [x] done task",
    "  1. nested one",
    "  2. nested two",
    "",
    "> quoted **text**",
    "",
    "```ts",
    "const total: number = items.reduce((sum, item) => sum + item.price, 0); // sum",
    "```",
    "",
    "| name | 数量 |",
    "|---|--:|",
    "| apple | 3 |",
    "| 中文 | 12 |",
    "",
    "---",
    "line one  ",
    "line two <span>html</span> ![pic](p.png)",
].join("\n");

{
    const width = 40;
    const lines = renderMarkdown(sample, width);
    checkLines(lines, width, "sample");
    const text = lines.map(plain);
    assert.equal(text[0], "标题 Title");
    assert.match(text[1]!, /^═+$/, "一级标题下面有线");
    assert.ok(text.some((line) => line.startsWith("Some bold, italic, gone, code and a link")), "行内语法去掉符号");
    assert.ok(text.some((line) => line.includes("(https://example.com)")), "链接显示网址");
    assert.ok(text.join(" ").includes("(https://example.com). Soft break joins lines."), "软换行接成一段（再按宽度折行）");
    assert.ok(!text.join("\n").includes("**") && !text.join("\n").includes("`"), "不出现 Markdown 符号");
    const item = text.findIndex((line) => line.startsWith("• first item"));
    assert.ok(item >= 0 && text[item + 1]!.startsWith("  ") && !text[item + 1]!.startsWith("   "), "列表折行后的续行和文字对齐");
    assert.ok(text.some((line) => line === "• ☑ done task"), "任务列表");
    assert.ok(text.some((line) => line === "    1. nested one"), "嵌套列表缩进");
    assert.ok(text.some((line) => line === "│ quoted text"), "引用");
    assert.ok(text.some((line) => line.startsWith("─ ts ─")), "代码块顶部写语言");
    const codeLines = lines.filter((line) => line.includes("\x1b[35mconst"));
    assert.equal(codeLines.length, 1, "代码高亮");
    // 长代码行按字符断、保留所有空格：各行去掉前面的两格缩进拼起来，正好是原文
    const top = text.findIndex((line) => line.startsWith("─ ts ─"));
    const bottom = text.findIndex((line, i) => i > top && /^─+$/.test(line));
    assert.equal(
        text.slice(top + 1, bottom).map((line) => line.slice(2)).join(""),
        "const total: number = items.reduce((sum, item) => sum + item.price, 0); // sum",
        "长代码行按字符折行，不丢空格",
    );
    assert.ok(text.some((line) => line === "name  │ 数量"), "表格表头");
    assert.ok(text.some((line) => line === "apple │    3"), "表格右对齐");
    assert.ok(text.some((line) => line === "line one"), "行尾两个空格是硬换行");
    assert.ok(text.some((line) => line.startsWith("line two") && line.includes("[图片: pic]")), "图片显示说明文字");
}

{
    // 窄终端：表格放不下时竖着显示；所有行仍不超宽、不漏色
    const lines = renderMarkdown(sample, 10); // 表格横着要 12 列
    checkLines(lines, 10, "narrow");
    const text = lines.map(plain);
    assert.ok(text.includes("name: 中文") && text.includes("数量: 12"), "表格竖着显示");
    // 极窄：缩进最多占一半宽度
    checkLines(renderMarkdown(sample, 3), 3, "width 3");
}

{
    // 流式输出：代码块只写了开头，剩下的都按代码显示；写完后正常收尾
    const streaming = renderMarkdown("Here:\n\n```python\ndef f(x):\n    return x", 40).map(plain);
    assert.ok(streaming.includes("─ python " + "─".repeat(31)));
    assert.ok(streaming.some((line) => line === "  def f(x):"));
    assert.equal(renderMarkdown("", 40).length, 0);
    assert.equal(renderMarkdown("   \n", 40).length, 0);
    // 外来的控制序列先清理
    assert.deepEqual(renderMarkdown("a\x1b[2Jb", 40).map(plain), ["ab"]);
    // 行内的 Tab 按整行的列数展开（"**a**" 之后已经有 1 列）；图片说明里的 Tab 也展开
    assert.deepEqual(renderMarkdown("**a**\tb", 40).map(plain), ["a       b"]);
    assert.deepEqual(renderMarkdown("![i\tm](u)", 40).map(plain), ["[图片: i        m]"], "\"[图片: i\" 占 8 列，Tab 展开到第 16 列");
    // Tab 缩进的嵌套列表：Tab 留给 marked 解析（它按 4 列理解），解析完再展开
    assert.deepEqual(renderMarkdown("- a\n\t- b\n\t- c", 40).map(plain), ["• a", "  • b", "  • c"]);
    // 代码里的 Tab 展开、按字符断：缩进不丢
    assert.deepEqual(renderMarkdown("```go\n\tif x {\n```", 40).map(plain).slice(1, 2), ["          if x {"]);
    // 引用式链接的定义不再单独显示；脚注（marked 不支持）原样显示文字
    assert.deepEqual(renderMarkdown("[a][r]\n\n[r]: http://x", 40).map(plain), ["a (http://x)"]);
    assert.deepEqual(renderMarkdown("x[^1]\n\n[^1]: note", 40).map(plain), ["x[^1]", "", "[^1]: note"]);
}

{
    // Markdown 组件：结果按"文字 + 宽度"缓存（历史消息不重复解析）
    const md = new Markdown("**hi**");
    const first = md.render(20);
    assert.equal(md.render(20), first, "同样的文字和宽度：直接用缓存");
    md.append(" there");
    assert.notEqual(md.render(20), first);
    assert.deepEqual(md.render(20).map(plain), ["hi there"]);

    // 放进对话记录：块之后的内容另起一行
    const transcript = new Transcript();
    transcript.append("> question\n");
    const reply = new Markdown();
    transcript.addBlock(reply);
    reply.append("# Answer\n\nuse `x`");
    transcript.append("→ tool\n");
    assert.deepEqual(transcript.render(20).map(plain), ["> question", "Answer", "══════", "", "use x", "→ tool"]);
}

{
    // 流式输出长代码块的性能：已写完的代码块高亮结果有缓存；还在输出、没写语言或很长的代码块先不高亮
    const big = Array.from({ length: 400 }, (_, i) => `const value${i} = compute(${i}, "text") + other; // line ${i}`).join("\n");
    // 已写完的代码块：之后回复继续流式输出，代码块不再重新高亮
    const before = highlightStats.computed;
    const finished = new Markdown(`\`\`\`ts\n${big}\n\`\`\`\n\nAfter`);
    for (let i = 0; i < 20; i++) {
        finished.append(" more");
        finished.render(80);
    }
    assert.equal(highlightStats.computed - before, 1, "写完的代码块只高亮一次");
    // 还在输出、没写语言的代码块：不高亮（自动识别要把每种语言都跑一遍）
    const streaming = new Markdown(`\`\`\`\n${big}`);
    const start = Date.now();
    const computedBefore = highlightStats.computed;
    for (let i = 0; i < 20; i++) {
        streaming.append(`\nextra(${i});`);
        streaming.render(80);
    }
    assert.equal(highlightStats.computed, computedBefore, "还在输出、没写语言：不高亮");
    assert.ok(Date.now() - start < 1500, `20 帧应该很快，实际 ${Date.now() - start}ms`);
    // 写完之后（出现结束的 \`\`\`）才高亮
    streaming.append("\n```");
    const done = streaming.render(80);
    assert.ok(done.filter((line) => line.startsWith("  ")).some((line) => line.includes("\x1b[")), "写完后上色");
    // 还在输出、写了语言但很长（> 8KB）：只高亮前 8KB 里完整的行，后面先不上色（不会整块颜色突然消失）
    const longLines = new Markdown(`\`\`\`ts\n${big}`).render(200).filter((line) => line.startsWith("  "));
    assert.ok(longLines[0]!.includes("\x1b[35mconst"), "开头照常上色");
    assert.ok(!longLines.at(-1)!.includes("\x1b[35m"), "超过 8KB 的部分先不上色");
    // 一行超过 8KB、中间没有换行：在 8KB 处硬切，开头仍有颜色
    const oneLine = `const data = [${Array.from({ length: 2000 }, (_, i) => i).join(", ")}];`;
    assert.ok(oneLine.length > 8192);
    const oneLineRendered = new Markdown(`\`\`\`ts\n${oneLine}`).render(200).filter((line) => line.startsWith("  "));
    assert.ok(oneLineRendered[0]!.includes("\x1b[35mconst"), "单行很长的流式代码块开头照常上色");
    oneLineRendered.forEach((line) => assert.equal(stylesOpenAfter(line), "", "切点处颜色已关闭"));
    assert.ok(new Markdown("```ts\nconst a = 1;").render(80).some((line) => line.includes("\x1b[35mconst")), "短的流式代码块照常上色");
    // 围栏判断：四个反引号开头的代码块，三个反引号不算结束
    const body = (lines: string[]) => lines.filter((line) => line.startsWith("  ")); // 代码内容（上下分隔线是灰色的，本身带颜色码）
    // 模型忘了写结束的 ```：回复结束（finish）后按写完处理，照常上色
    const unclosed = new Markdown("```\ndef f(x):\n    return x");
    assert.ok(!body(unclosed.render(80)).some((line) => line.includes("\x1b[")), "回复还没结束：没写语言的流式代码块不上色");
    unclosed.finish();
    assert.ok(body(unclosed.render(80)).some((line) => line.includes("\x1b[")), "回复结束后照常上色");
    assert.ok(!body(new Markdown("````\ndef f(x):\n    return x\n```").render(80)).some((line) => line.includes("\x1b[")), "```` 开头、``` 不算结束：仍在输出、没写语言，不上色");
    assert.ok(body(new Markdown("````\ndef f(x):\n    return x\n````").render(80)).some((line) => line.includes("\x1b[")), "```` 结束后自动识别上色");
}

{
    // 渲染器截断过宽的行时补颜色重置：宽度为 1 时全角字符放不下，截断不能漏色
    const vtLines: string[] = [];
    const terminal = { columns: 1, rows: 5, write: (data: string) => vtLines.push(data), start: () => {}, stop: () => {} };
    const renderer = new Renderer(terminal, { render: () => [style.cyan("中文")] });
    renderer.render();
    assert.equal(stylesOpenAfter(vtLines.join("")), "", "截断后颜色已关闭");
}

console.log("tui markdown smoke ok");
