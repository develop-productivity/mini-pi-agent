/**
 * TUI 的纯函数、差分渲染器和组件（设计见 docs/designs/2026-12-27-tui-host.md）。
 * 渲染器的检查都看假终端屏幕上的结果（test/virtual-terminal.ts），不比较控制序列字符串。
 */
import assert from "node:assert/strict";
import { Container, Editor, SelectList, Text, Transcript } from "../src/tui/components.ts";
import { KeyParser, parseKeys, type Key } from "../src/tui/keys.ts";
import { Renderer, type Component } from "../src/tui/renderer.ts";
import { CURSOR_MARKER, sanitize, style, truncateToWidth, visibleWidth, wrapText } from "../src/tui/text.ts";
import { createRenderer } from "../src/host/renderer.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

// ---- text：宽度、折行、截断 ----

assert.equal(visibleWidth("abc"), 3);
assert.equal(visibleWidth("中文"), 4);
assert.equal(visibleWidth(style.red("ab")), 2, "颜色码不占宽度");
assert.equal(visibleWidth(`a${CURSOR_MARKER}b`), 2, "光标标记不占宽度");
assert.equal(visibleWidth("😀"), 2);
assert.deepEqual(wrapText("abcdef", 4), ["abcd", "ef"]);
assert.deepEqual(wrapText("中文中文", 3), ["中", "文", "中", "文"], "全角字符放不下半个就换行");
assert.deepEqual(wrapText("a\n\nb", 10), ["a", "", "b"], "按 \\n 分段，空段是空行");
assert.deepEqual(wrapText("", 10), [""]);
assert.deepEqual(wrapText(style.red("abcd"), 2).map(visibleWidth), [2, 2]);
assert.equal(truncateToWidth("中文ab", 3), "中");
// emoji：默认 emoji 样式的、带 VS16 的都占 2 列；界面自己用的符号（✓ ✗ ❯ ─）仍是 1 列
for (const emoji of ["✅", "🚀", "⚠️", "❤️"]) assert.equal(visibleWidth(emoji), 2, emoji);
for (const symbol of ["✓", "✗", "❯", "─", "→"]) assert.equal(visibleWidth(symbol), 1, symbol);
assert.deepEqual(wrapText("⚠️⚠️", 3), ["⚠️", "⚠️"], "带 VS16 的字符不会被拆开，按 2 列折行");
// sanitize：去掉控制序列，\r\n → \n，单独的 \r 去掉，Tab 展开到 8 列
assert.equal(sanitize("a\tb"), "a       b");
assert.equal(sanitize("中\tb"), "中      b", "Tab 展开按显示宽度算");
assert.equal(sanitize("x\r\ny"), "x\ny");
assert.equal(sanitize("10%\r20%\r30%"), "30%", "进度条：只留最后一个 \\r 后面的内容");
assert.equal(sanitize("\x1b中文"), "中文", "孤立的 ESC 不吞后面的字符");
assert.equal(sanitize("\tb", 3), "     b", "startColumn：Tab 按整行的列数对齐");
assert.equal(sanitize("\x1b[31mred\x1b[0m\x1b[2J\x1b]0;title\x07ok\x07"), "redok");
assert.equal(sanitize("中文 ✅\n"), "中文 ✅\n", "普通文字不变");
assert.equal(truncateToWidth("abc", 10), "abc");

// ---- keys：输入字节 → 按键 ----

const names = (data: string) => parseKeys(data).map((key) => (key.name === "char" ? key.char : key.name === "paste" ? `paste:${key.text}` : key.name));
assert.deepEqual(names("ab中"), ["a", "b", "中"]);
assert.deepEqual(names("\r\n\x7f\x08\t"), ["enter", "enter", "backspace", "backspace", "tab"]);
assert.deepEqual(names("\x1b[A\x1b[B\x1b[C\x1b[D\x1bOA"), ["up", "down", "right", "left", "up"]);
assert.deepEqual(names("\x1b[H\x1b[F\x1b[3~\x1b[1~\x1b[4~"), ["home", "end", "delete", "home", "end"]);
assert.deepEqual(names("\x1b"), ["escape"]);
assert.deepEqual(names("\x03\x04\x01\x05\x0b\x15\x17"), ["ctrl-c", "ctrl-d", "ctrl-a", "ctrl-e", "ctrl-k", "ctrl-u", "ctrl-w"]);
assert.deepEqual(names("\x1b[15~x"), ["x"], "不认识的序列（F5）忽略，不当成字符");
assert.deepEqual(names("\x1b[200~a\nb\x1b[201~c"), ["paste:a\nb", "c"], "括号粘贴整段作为输入");
assert.deepEqual(names("\x00\x02"), [], "其余控制字符忽略");
assert.deepEqual(names("\x1bbx"), ["x"], "Alt+字母（ESC b）忽略，不能当成 Esc 键");
assert.deepEqual(names("\x1b\x03"), ["escape", "ctrl-c"], "ESC 后面紧跟控制字符：两个键");
assert.deepEqual(names("\x1b\x1b"), ["escape", "escape"]);

{
    // KeyParser：分块到达的输入。没收完的序列留到下一块
    const parser = new KeyParser();
    const feed = (data: string) => parser.feed(data).map((key) => (key.name === "char" ? key.char : key.name === "paste" ? `paste:${key.text}` : key.name));
    // 大段粘贴被拆成两块：中间的换行不能变成回车
    assert.deepEqual(feed("\x1b[200~line1\nli"), []);
    assert.equal(parser.hasPending, true);
    assert.deepEqual(feed("ne2\nline3\x1b[201~x"), ["paste:line1\nline2\nline3", "x"]);
    assert.equal(parser.hasPending, false);
    // 方向键被拆开：ESC 单独到达时先不当成 Esc 键
    assert.deepEqual(feed("a\x1b"), ["a"]);
    assert.deepEqual(feed("[A"), ["up"]);
    assert.deepEqual(feed("\x1b["), []);
    assert.deepEqual(feed("1~"), ["home"]);
    // 粘贴开始标记本身被拆开
    assert.deepEqual(feed("\x1b[20"), []);
    assert.deepEqual(feed("0~hi\x1b[201~"), ["paste:hi"]);
    // 单独的 ESC：等不到后续字节，flush 时才当成 Esc 键
    assert.deepEqual(feed("\x1b"), []);
    assert.deepEqual(parser.flush().map((key) => key.name), ["escape"]);
    assert.equal(parser.hasPending, false);
}

{
    // 粘贴的兜底超时到了（flush）还没收到结束标记：已收到的先交出，之后的内容仍算粘贴（换行不变成回车）
    const parser = new KeyParser();
    const show = (keys: Key[]) => keys.map((key) => (key.name === "char" ? key.char : key.name === "paste" ? `paste:${key.text}` : key.name));
    assert.deepEqual(show(parser.feed("\x1b[200~line1\nli", 0)), []);
    assert.equal(parser.inPaste, true);
    assert.deepEqual(show(parser.flush(50)), ["paste:line1\nli"]);
    assert.equal(parser.inPaste, true, "兜底之后仍在粘贴状态");
    assert.deepEqual(show(parser.feed("ne2\nrm -rf x\n", 100)), ["paste:ne2\nrm -rf x\n"]);
    assert.deepEqual(show(parser.feed("tail\x1b[2", 200)), ["paste:tail"], "末尾可能是半个结束标记：先留着");
    assert.deepEqual(show(parser.feed("01~ok\r", 300)), ["o", "k", "enter"], "结束标记之后恢复普通按键");
    assert.equal(parser.inPaste, false);

    // 粘贴开始标记本身被拆开：也按粘贴等（等得久一点）
    const split = new KeyParser();
    assert.deepEqual(split.feed("\x1b[20"), []);
    assert.equal(split.inPaste, true);

    // 结束标记一直不来：超过 10 秒没有新输入，就退出粘贴状态（之后打的字不能永远都算粘贴）
    const lost = new KeyParser();
    lost.feed("\x1b[200~abc", 0);
    lost.flush(2_000);
    assert.deepEqual(show(lost.feed("x\r", 60_000)), ["x", "enter"]);
}

// ---- 渲染器 ----

/** 内容可以随时改的组件。 */
class Lines implements Component {
    constructor(public lines: string[]) {}
    render(): string[] {
        return [...this.lines];
    }
}

{
    const vt = new VirtualTerminal(20, 5);
    const content = new Lines(["a", "b", "c"]);
    const renderer = new Renderer(vt, content);

    renderer.render();
    assert.deepEqual(vt.screen(), ["a", "b", "c", "", ""]);
    assert.equal(renderer.fullRedraws, 1);
    assert.equal(vt.cursorVisible, false, "没有光标标记时隐藏光标");

    // 改中间一行：只重写那一行之后的内容，不整体重画
    content.lines = ["a", "B", "c"];
    renderer.render();
    assert.deepEqual(vt.screen(), ["a", "B", "c", "", ""]);
    assert.equal(renderer.fullRedraws, 1);
    assert.ok(!vt.writes.at(-1)!.includes("\x1b[2J"));

    // 内容没变：什么都不写
    const writes = vt.writes.length;
    renderer.render();
    assert.equal(vt.writes.length, writes);

    // 变短：多出来的旧行被清掉
    content.lines = ["a", "B"];
    renderer.render();
    assert.deepEqual(vt.screen(), ["a", "B", "", "", ""]);

    // 变长超过屏幕：终端滚动，前面的行进入 scrollback
    content.lines = ["1", "2", "3", "4", "5", "6", "7", "8"];
    renderer.render();
    assert.deepEqual(vt.screen(), ["4", "5", "6", "7", "8"]);
    assert.deepEqual(vt.allLines(), content.lines);
    assert.equal(renderer.fullRedraws, 1);

    // 改屏幕上的行：差分
    content.lines[5] = "six";
    renderer.render();
    assert.deepEqual(vt.allLines(), content.lines);
    assert.equal(renderer.fullRedraws, 1);

    // 改已经滚出屏幕的行：光标到不了，整体重画（清屏、清 scrollback）
    content.lines[0] = "one";
    renderer.render();
    assert.deepEqual(vt.allLines(), content.lines);
    assert.equal(renderer.fullRedraws, 2);

    // 光标标记：硬件光标移到标记处并显示，标记本身不出现在屏幕上
    // （第 0 行变了，而它已经在 scrollback 里：这一帧也是整体重画）
    content.lines = ["x", `ab${CURSOR_MARKER}c`];
    renderer.render();
    assert.equal(renderer.fullRedraws, 3);
    assert.deepEqual(vt.allLines().slice(-2), ["x", "abc"]);
    assert.equal(vt.cursorVisible, true);
    assert.equal(vt.screen()[vt.cursorY], "abc");
    assert.equal(vt.cursorX, 2);

    // 宽度变化：整体重画
    vt.resize(10, 5);
    renderer.render();
    assert.equal(renderer.fullRedraws, 4);
    assert.deepEqual(vt.allLines(), ["x", "abc"]);

    // 太宽的行被截断，不让终端自动折行
    content.lines = ["0123456789abcdef", "中文中文中文"];
    renderer.render();
    assert.deepEqual(vt.allLines(), ["0123456789", "中文中文中"]);

    // 停止：光标移到内容下一行并显示
    renderer.stop();
    assert.equal(vt.cursorVisible, true);
    assert.equal(vt.cursorX, 0);
}

for (const [columns, rows, initialSeed, shellLines] of [[16, 6, 42, 0], [8, 2, 7, 0], [16, 6, 3, 3]] as const) {
    // 随机改动 300 次，每次渲染后屏幕（含 scrollback）都必须和内容一致（包括只有 2 行高的终端）
    let seed: number = initialSeed;
    const random = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2 ** 31;
        return seed % n;
    };
    const word = () => ["alpha", "中文", "b", "longer line here", "x😀y"][random(5)]!;
    const vt = new VirtualTerminal(columns, rows);
    // 启动前 shell 里已经有内容：渲染器从屏幕中间开始画
    for (let i = 0; i < shellLines; i++) vt.write(`$ shell ${i}\r\n`);
    const content = new Lines(["start"]);
    const renderer = new Renderer(vt, content);
    renderer.render();
    for (let step = 0; step < 300; step++) {
        const lines = content.lines;
        const action = random(6);
        if (action <= 1) lines.push(word()); // 追加（最常见：对话记录变长）
        else if (action === 2 && lines.length > 0) lines[lines.length - 1] += word(); // 改最后一行（流式输出）
        else if (action === 3) lines[random(lines.length)] = word(); // 改任意一行
        else if (action === 4 && lines.length > 1) lines.splice(random(lines.length) + 1); // 截短
        else lines.splice(Math.max(0, lines.length - 2), 0, word()); // 在倒数第二行插入（输入框上面多了一行）
        if (random(10) === 0) content.lines = content.lines.map((line) => line); // 偶尔不改
        renderer.render();
        const expected = content.lines.map((line) => truncateToWidth(line, columns).trimEnd()); // 假终端读屏幕时去掉行尾空格
        // shell 原有的内容在前面；整体重画（清屏、清 scrollback）之后就没有了
        const actual = vt.allLines().slice(renderer.fullRedraws > 1 ? 0 : shellLines);
        assert.deepEqual(actual, expected, `${columns}x${rows} 第 ${step} 步：${JSON.stringify(content.lines)}`);
    }
    if (rows > 2) assert.ok(renderer.fullRedraws < 150, `大部分改动应该是差分渲染，实际整体重画 ${renderer.fullRedraws} 次`);
}

{
    // requestRender：同一轮事件循环里多次请求只渲染一次
    const vt = new VirtualTerminal(20, 5);
    const content = new Lines(["a"]);
    const renderer = new Renderer(vt, content);
    renderer.render();
    const before = vt.writes.length;
    content.lines = ["a", "b"];
    renderer.requestRender();
    content.lines = ["a", "b", "c"];
    renderer.requestRender();
    renderer.requestRender();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(vt.writes.length, before + 1);
    assert.deepEqual(vt.screen().slice(0, 3), ["a", "b", "c"]);
}

{
    // requestRenderThrottled：距上一帧不到 ms 毫秒的请求合并，到时间再画一次（流式输出限制帧率）
    const vt = new VirtualTerminal(20, 5);
    const content = new Lines(["a"]);
    const renderer = new Renderer(vt, content);
    renderer.render();
    const before = vt.writes.length;
    // 间隔设得比较长（300ms），机器繁忙时 setTimeout 晚几十毫秒也不影响结论
    for (let i = 0; i < 10; i++) {
        content.lines = ["a", `b${i}`];
        renderer.requestRenderThrottled(300);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(vt.writes.length, before, "间隔内不画");
    for (let i = 0; i < 100 && vt.writes.length === before; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(vt.writes.length, before + 1, "到时间只画一次");
    assert.deepEqual(vt.screen().slice(0, 2), ["a", "b9"], "画的是最新的内容");
    renderer.stop();
}

// ---- 组件 ----

{
    // Transcript：流式追加接在最后一行后面；以 \n 结尾关上这一行
    const transcript = new Transcript();
    transcript.append("> hi\n");
    transcript.append("Hel");
    transcript.append("lo\nwor");
    transcript.append("ld");
    assert.equal(transcript.isOpen, true);
    transcript.append("\n");
    transcript.append("\n");
    assert.deepEqual(transcript.render(20), ["> hi", "Hello", "world", ""]);
    // 折行缓存：宽度变了重新折
    transcript.append("abcdefgh\n");
    assert.deepEqual(transcript.render(4), ["> hi", "Hell", "o", "worl", "d", "", "abcd", "efgh"]);
    // 外来文字里的控制序列、Tab 被清理（工具输出可能带颜色、清屏、进度条的 \r）
    const dirty = new Transcript();
    dirty.append("a\tb \x1b[2Jc\r\n");
    assert.deepEqual(dirty.render(40), ["a       b c"]);
    // 流式输出：Tab 接在行中间时按整行对齐；控制序列被拆在两个 delta 里也能去掉
    const streaming = new Transcript();
    streaming.append("abc", undefined, true);
    streaming.append("\td\x1b[3", undefined, true);
    streaming.append("1me\n", undefined, true);
    assert.deepEqual(streaming.render(40), ["abc     de"]);
    // 没有结束符的 OSC（比如被截断的超链接）：不能把之后追加的内容吞掉
    const osc = new Transcript();
    osc.append("  ✓ \x1b]8;;https://example.com/" + "a".repeat(200) + "\n");
    osc.append("> next question\n");
    osc.append("reply", undefined, true);
    osc.append(" \x1b]8;;https://example.com/" + "b".repeat(100), undefined, true); // 流式片段里很长的半截 OSC：不留
    osc.append(" text\n", undefined, true);
    assert.deepEqual(osc.render(80), ["  ✓ ", "> next question", "reply  text"]);
    // CRLF：行尾的 \r 只是回车（包括被拆在两个片段里的 \r\n），不清空这一行
    const crlf = new Transcript();
    crlf.append("HTTP/1.1 200 OK\r\nabc\r", undefined, true);
    crlf.append("\nxyz\n", undefined, true);
    assert.deepEqual(crlf.render(40), ["HTTP/1.1 200 OK", "abc", "xyz"]);
}

{
    // Editor：插入、移动、删除、提交；光标标记的位置跟着光标走
    const editor = new Editor("> ");
    const type = (keys: Key[]) => keys.forEach((key) => editor.handleInput(key));
    type(parseKeys("hello 中文"));
    assert.equal(editor.text, "hello 中文");
    type(parseKeys("\x1b[D\x1b[D")); // ← ←：光标在 "中" 前面
    type(parseKeys("X"));
    assert.equal(editor.text, "hello X中文");
    const line = editor.render(40)[0]!;
    assert.equal(visibleWidth(line.slice(0, line.indexOf(CURSOR_MARKER))), visibleWidth("> hello X"));
    type(parseKeys("\x7f")); // Backspace
    assert.equal(editor.text, "hello 中文");
    type(parseKeys("\x17")); // Ctrl+W：删掉光标前的词
    assert.equal(editor.text, "中文");
    type(parseKeys("\x05\x15")); // Ctrl+E、Ctrl+U
    assert.equal(editor.text, "");
    type(parseKeys("abc\x01\x0b")); // Ctrl+A、Ctrl+K
    assert.equal(editor.text, "");
    type([{ name: "paste", text: "line1\nline2" }]);
    assert.equal(editor.text, "line1 line2", "粘贴的换行变成空格，不提交");
    let submitted: string | undefined;
    editor.onSubmit = (text) => {
        submitted = text;
    };
    type(parseKeys("\r"));
    assert.equal(submitted, "line1 line2");
    assert.equal(editor.text, "");
    // 超宽时折行，光标标记仍在
    editor.setText("abcdefg");
    const wrapped = editor.render(6);
    assert.equal(wrapped.length, 2);
    assert.ok(wrapped[1]!.includes(CURSOR_MARKER));
    // 正好写满一行、光标在末尾：光标放到下一行开头（不能停在第 width 列，终端会把它夹到最后一个字上）
    editor.setText("abcd"); // "> " + "abcd" = 6 列
    const full = editor.render(6);
    assert.equal(full.length, 2);
    assert.equal(full[1], CURSOR_MARKER);
    assert.ok(!full[0]!.includes(CURSOR_MARKER));
}

{
    // SelectList：↑↓ 循环移动，Enter 确认，Esc 取消
    const choose = (data: string) => {
        const list = new SelectList("Pick", ["A", "B", "C"]);
        let result: string | undefined = "not called";
        list.onDone = (choice) => {
            result = choice;
        };
        parseKeys(data).forEach((key) => list.handleInput(key));
        return { result, lines: list.render(30) };
    };
    assert.equal(choose("\r").result, "A");
    assert.equal(choose("\x1b[B\x1b[B\r").result, "C");
    assert.equal(choose("\x1b[A\r").result, "C", "↑ 从第一项循环到最后一项");
    assert.equal(choose("\x1b").result, undefined);
    assert.equal(choose("\x03").result, undefined);
    const { lines } = choose("\x1b[B");
    assert.ok(lines.some((line) => line.includes("❯ B")));

    // 默认选中项、刚打开时不认 Enter
    const list = new SelectList("Sure?", ["Yes", "No"], { initialIndex: 1, armDelayMs: 10_000 });
    let result: string | undefined = "not called";
    list.onDone = (choice) => {
        result = choice;
    };
    assert.ok(list.render(30).some((line) => line.includes("❯ No")), "默认选中 No");
    list.handleInput({ name: "enter" });
    assert.equal(result, "not called", "刚打开时的 Enter 被忽略");
    list.handleInput({ name: "escape" });
    assert.equal(result, undefined, "Esc 不受影响");

    // requireMove：用户在打字时，必须先按 ↑↓ 才认 Enter；提示变成"先按 ↑↓"
    const typing = new SelectList("Allow?", ["Allow once", "Deny"], { requireMove: true });
    let picked: string | undefined = "not called";
    typing.onDone = (choice) => {
        picked = choice;
    };
    assert.ok(typing.render(60).some((line) => line.includes("先按 ↑↓")));
    typing.handleInput({ name: "enter" });
    assert.equal(picked, "not called", "没按方向键：Enter 不算");
    typing.handleInput({ name: "tab" });
    typing.handleInput({ name: "enter" });
    assert.equal(picked, "not called", "打字时顺手按的 Tab 不算选过");
    typing.handleInput({ name: "down" });
    typing.noteTyping(); // 按过 ↓ 之后又打了字：要重新选
    typing.handleInput({ name: "enter" });
    assert.equal(picked, "not called", "打字之后之前按的 ↓ 作废");
    typing.handleInput({ name: "up" });
    typing.handleInput({ name: "down" });
    typing.handleInput({ name: "enter" });
    assert.equal(picked, "Deny");

    // 标题和选项来自模型：控制序列、Tab 被清理（否则能改写屏幕上显示的命令）
    const evil = new SelectList("run \x1b[2Krm -rf /\tnow", ["a\x1b[31mb", "c\nd"]);
    const text = evil.render(80).join("\n");
    assert.ok(!text.includes("\x1b[2K") && !text.includes("\t"));
    assert.ok(text.includes("run rm -rf /    now") && text.includes("ab") && text.includes("c d"));
}

{
    // Container 和 Text
    const container = new Container([new Text("ab\ncd"), new Text(""), new Text("xyz", style.red)]);
    assert.deepEqual(container.render(10).map((line) => line.replace(/\x1b\[\d+m/g, "")), ["ab", "cd", "xyz"]);
}

{
    // 工具结果预览：CRLF 的结果第一行末尾的 \r 不是内容（interactive 和 tui 共用 renderer）
    const lines: string[] = [];
    const listener = createRenderer({ write: () => {}, writeLine: (text) => lines.push(text), setStatus: () => {} });
    listener({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: "HTTP/1.1 200 OK\r\nServer: x\r\n", isError: false } as never, new AbortController().signal);
    assert.deepEqual(lines, ["  ✓ HTTP/1.1 200 OK …"]);
}

console.log("tui smoke ok");
