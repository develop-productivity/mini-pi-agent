/**
 * tui 模式：差分渲染的终端界面（设计见 docs/designs/2026-12-27-tui-host.md，参考 pi 的 interactive TUI）。
 *
 * 界面从上到下：标题、对话记录、横线、输入框（对话框打开时换成选择列表）、状态栏。
 * session 事件仍由 createRenderer 翻译，这里只提供另一种 AgentUI：写进对话记录组件、更新状态栏，然后请求重画。
 *
 * 按键：
 * - Enter：空闲时发送 prompt；运行中作为 steer 发出；/exit 退出，/compact 压缩
 * - Esc：运行中中止
 * - Ctrl+C：运行中中止；空闲时输入框有内容就清空，没有就退出
 * - Ctrl+D：输入框为空且空闲时退出
 * - 对话框打开时：↑↓ 选择，Enter 确认，Esc / Ctrl+C 取消（刚打开的一小会儿不认 Enter，见 SelectList）
 *
 * 返回的 Promise 在用户退出、且当前运行结束后 resolve；dispose 和退出进程由 cli.ts 负责。
 */
import type { CodingAgentSession } from "../../runtime/coding-agent-session.ts";
import type { DialogOptions, ExtensionUI } from "../../extensions/types.ts";
import { createRenderer } from "../renderer.ts";
import type { AgentUI, HostOptions } from "../types.ts";
import { Container, Divider, Editor, SelectList, Text, Transcript } from "../../tui/components.ts";
import { Markdown } from "../../tui/markdown.ts";
import { KeyParser, type Key } from "../../tui/keys.ts";
import { Renderer } from "../../tui/renderer.ts";
import { ProcessTerminal, type Terminal } from "../../tui/terminal.ts";
import { style } from "../../tui/text.ts";
import type { DiagnosticRouter } from "../diagnostics.ts";

/** 单独的 ESC 等多久没有后续字节才算 Esc 键（方向键等序列的后续字节通常立刻就到）。 */
const ESCAPE_TIMEOUT_MS = 30;
/** 流式输出时两帧之间至少隔多久（约 20 帧/秒）。 */
const STREAM_FRAME_MS = 50;
/** 粘贴开始了但一直没收到结束标记时的兜底：超过这么久就按已收到的部分处理（换行不会变成回车）。 */
const PASTE_TIMEOUT_MS = 2000;
/** 对话框打开时归它处理的按键；其余（打字、编辑键）交给输入框。 */
const DIALOG_KEYS = new Set<Key["name"]>(["up", "down", "tab", "enter", "escape", "ctrl-c"]);
/** 对话框刚打开的这段时间不认 Enter（防止打字时的回车直接选中默认项）。 */
const DIALOG_ARM_DELAY_MS = 300;

/** 按 renderer 输出的前缀给对话记录的行上色（renderer 只输出文字，不知道颜色）。 */
function paintFor(text: string): (line: string) => string {
    if (text.startsWith("→ ")) return style.yellow; // 工具调用
    if (text.startsWith("  ✓")) return style.green;
    if (text.startsWith("  ✗") || text.startsWith("[")) return style.red; // 工具失败、[error] / [aborted] / [压缩失败]
    if (text.startsWith("(")) return style.dim; // 提示
    return (line) => line;
}

/**
 * diagnostics：宿主诊断的去向。传了就在 TUI 运行期间改道写进对话记录，退出时改回去。
 */
export function runTuiMode(
    session: CodingAgentSession,
    options: HostOptions,
    terminal: Terminal = new ProcessTerminal(),
    diagnostics?: DiagnosticRouter,
): Promise<void> {
    const header = new Text(`mini-pi · provider=${options.api.provider} · model=${options.model}\nsession: ${options.sessionPath}`, style.dim);
    const transcript = new Transcript();
    const editor = new Editor();
    const status = new Text("", style.dim);
    // 输入框所在的位置：对话框打开时换成选择列表
    const inputSlot = new Container([editor]);
    const root = new Container([header, transcript, new Divider(), inputSlot, status]);
    const renderer = new Renderer(terminal, root);

    let running: Promise<void> | undefined;
    let compacting = false;
    let statusText = "";
    let exiting = false;
    /** 本轮已经中止过：再按 Esc 不重复中止、不重复提示。新的一轮开始时清掉。 */
    let abortedThisRun = false;
    /** 当前打开的对话框的收尾函数（取消时调用）；同一时间只开一个，后来的排队。 */
    let closeDialog: ((choice: string | undefined) => void) | undefined;
    let dialogQueue: Promise<unknown> = Promise.resolve();
    /** 当前打开的选择列表（对话框打开时，打的字转给输入框，并要求先按 ↑↓ 才认回车）。 */
    let currentList: SelectList | undefined;

    function updateStatus(): void {
        const state = exiting
            ? "退出中：等当前运行结束"
            : compacting
            ? "压缩中 · Ctrl+C 中止"
            : running
              ? `${statusText || "运行中"} · 回车插话 · Esc 中止`
              : "回车发送 · /compact 压缩 · Ctrl+C 退出";
        status.text = `${options.model} · ${state}`;
        renderer.requestRender();
    }

    // AgentUI：renderer（事件翻译器）写到这里，最后都变成对话记录里的行
    const ui: AgentUI = {
        // assistant 的流式文字不走这里：下面直接订阅 message_* 事件，写进 Markdown 块（见 docs/designs/2026-12-27-tui-markdown.md）
        write: () => {},
        writeLine: (text) => {
            // renderer 用 writeLine("") 结束流式输出的那一行；这一行已经结束了（比如中止时已经换过行）就不再多出一个空行
            if (text === "" && !transcript.isOpen) return;
            // 一条完整的行（诊断、提示）不能接在流式输出到一半的回复后面：先换行
            if (text !== "" && transcript.isOpen) transcript.append("\n");
            transcript.append(`${text}\n`, paintFor(text));
            renderer.requestRender();
        },
        setStatus: (text) => {
            statusText = text;
            updateStatus();
        },
    };
    session.subscribe(createRenderer(ui));
    // assistant 的回复：每条消息一个 Markdown 块，流式追加，渲染时整条按 Markdown 解析（结果按文字 + 宽度缓存）
    let reply: Markdown | undefined;
    session.subscribe((event) => {
        if (event.type === "message_start" && event.message.role === "assistant") {
            reply = new Markdown();
            transcript.addBlock(reply);
        } else if (event.type === "message_update" && event.message.role === "assistant" && event.delta) {
            reply?.append(event.delta);
            renderer.requestRenderThrottled(STREAM_FRAME_MS); // 流式输出限制帧率，按键仍立即响应
        } else if (event.type === "message_end" && event.message.role === "assistant") {
            reply?.finish(); // 回复结束：模型忘了写结束的 ``` 时，那块代码也要上色
            reply = undefined;
            renderer.requestRender();
        }
    });
    const restoreDiagnostics = diagnostics?.route((message) => ui.writeLine(message));
    session.subscribe((event) => {
        if (event.type === "compaction_start") compacting = true;
        if (event.type === "compaction_end") compacting = false;
    });

    /**
     * 打开一个选择对话框：输入框换成选择列表，选完（或取消、abort、超时）后换回来。
     * 输入框里打了一半的内容不受影响，对话框关掉后还在。
     */
    function openDialog(title: string, choices: readonly string[], options: DialogOptions, initialIndex = 0): Promise<string | undefined> {
        const run = () =>
            new Promise<string | undefined>((resolve) => {
                if (options.signal.aborted || exiting) {
                    resolve(undefined);
                    return;
                }
                // 用户正在打字（输入框里有内容）：要先按 ↑↓ 才认回车，见 SelectList
                const list = new SelectList(title, choices, { initialIndex, armDelayMs: DIALOG_ARM_DELAY_MS, requireMove: editor.text !== "" });
                currentList = list;
                let timer: ReturnType<typeof setTimeout> | undefined;
                const finish = (choice: string | undefined) => {
                    if (closeDialog !== finish) return; // 已经收尾过
                    closeDialog = undefined;
                    currentList = undefined;
                    if (timer !== undefined) clearTimeout(timer);
                    options.signal.removeEventListener("abort", onAbort);
                    inputSlot.children = [editor];
                    renderer.requestRender();
                    resolve(choice);
                };
                const onAbort = () => finish(undefined);
                list.onDone = finish;
                closeDialog = finish;
                options.signal.addEventListener("abort", onAbort, { once: true });
                if (options.timeout !== undefined) timer = setTimeout(() => finish(undefined), options.timeout);
                inputSlot.children = [list];
                renderer.requestRender();
            });
        // 排队：上一个对话框关掉之后再开下一个（then 的两个参数都是 run：上一个怎么结束都不影响下一个）
        const next = dialogQueue.then(run, run);
        dialogQueue = next;
        return next;
    }

    const extensionUI: ExtensionUI = {
        // 默认选中 No：误按回车不会同意（confirm 用来确认有风险的操作）
        confirm: async (title, message, dialogOptions) => (await openDialog(`${title}: ${message}`, ["Yes", "No"], dialogOptions, 1)) === "Yes",
        select: (title, choices, dialogOptions) => openDialog(title, choices, dialogOptions),
    };
    session.bindExtensions({ ui: extensionUI });

    async function run(text: string): Promise<void> {
        abortedThisRun = false;
        transcript.append(`> ${text}\n`, style.cyan);
        try {
            await session.prompt(text);
        } catch (error) {
            ui.writeLine(`[error] ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            running = undefined;
            updateStatus();
        }
    }

    async function compact(): Promise<void> {
        compacting = true;
        updateStatus();
        try {
            await session.compact();
        } catch {
            // 失败（含中止）已经由 renderer 收到 compaction_end { errorMessage } 显示过
        } finally {
            compacting = false;
            running = undefined;
            updateStatus();
        }
    }

    /** 中止当前运行：先取回排队的 steer / follow-up 放回输入框（和 interactive 一样），再 abort。 */
    function abort(): void {
        if (abortedThisRun) return;
        abortedThisRun = true;
        const { steering, followUp } = session.clearQueue();
        const restored = [editor.text, ...steering, ...followUp].filter(Boolean).join(" ");
        editor.setText(restored);
        session.abort();
        if (transcript.isOpen) transcript.append("\n"); // 回复正流式输出到一半：先换行，提示不接在半截回复后面
        ui.writeLine("(已中止)");
    }

    editor.onSubmit = (raw) => {
        const text = raw.trim();
        if (text === "/exit") {
            exit();
            return;
        }
        if (compacting) {
            editor.setText(raw); // 压缩中不能发：放回输入框，压缩结束后再发
            ui.writeLine("(压缩中：输入已保留；Ctrl+C 中止压缩)");
            return;
        }
        if (text === "/compact") {
            if (running) {
                ui.writeLine("(运行中不能压缩：等本轮结束，或 Esc 中止后再试)");
                return;
            }
            running = compact();
            return;
        }
        if (!text) return;
        if (running) {
            session.steer(text);
            ui.writeLine(`(已排队，本轮工具执行完后插入：${text})`);
            return;
        }
        running = run(text);
        updateStatus();
    };

    const parser = new KeyParser();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    /** 收到输入字节：解析成按键；有没收完的序列（比如单独的 ESC）就等一会儿，还没等到后续字节才按已收到的解析。 */
    function onInput(data: string): void {
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        flushTimer = undefined;
        handleKeys(parser.feed(data));
        if (parser.hasPending) {
            // 粘贴没收完：一直等结束标记（块之间可能隔几百毫秒，比如 SSH），只用一个秒级的兜底；
            // 其余（单独的 ESC、半截序列）等 30ms
            flushTimer = setTimeout(
                () => {
                    flushTimer = undefined;
                    handleKeys(parser.flush());
                },
                parser.inPaste ? PASTE_TIMEOUT_MS : ESCAPE_TIMEOUT_MS,
            );
        }
    }

    function handleKeys(keys: Key[]): void {
        for (const key of keys) {
            if (exiting) return;
            // 对话框打开时，按键都交给它（包括 Esc、Ctrl+C：取消对话框，不中止整个运行）
            if (currentList) {
                if (DIALOG_KEYS.has(key.name)) {
                    currentList.handleInput(key);
                } else {
                    // 对话框打开时打的字和编辑键（←→、Ctrl+W……）不丢：交给（隐藏的）输入框，关掉对话框后还在；
                    // 用户显然在打字、没在看对话框，之前按过的 ↑↓ 作废，回车要重新选一次才算
                    editor.handleInput(key);
                    currentList.noteTyping();
                }
                continue;
            }
            if (key.name === "escape") {
                if (running && !compacting) abort();
                else if (compacting) session.abort();
                continue;
            }
            if (key.name === "ctrl-c") {
                if (compacting) session.abort();
                else if (running) abort();
                else if (editor.text) editor.setText("");
                else exit();
                continue;
            }
            if (key.name === "ctrl-d") {
                if (!running && !editor.text) exit();
                continue;
            }
            editor.handleInput(key);
        }
        renderer.requestRender();
    }

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
    });

    /**
     * 退出：不再接受输入；没人能回答对话框了，解绑 UI 并取消打开的对话框；等运行结束，恢复终端。
     * abortRunning：用户主动退出（/exit）时先中止当前运行，否则长时间运行的工具会让退出一直等，而这时按键已经不处理了。
     * stdin 关闭时不中止（和 interactive、rpc 一致）：这一轮照常跑完，之后的对话框按"没有 UI"处理。
     */
    async function exit(abortRunning = true): Promise<void> {
        if (exiting) return;
        exiting = true;
        session.bindExtensions({ ui: undefined });
        closeDialog?.(undefined);
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        if (abortRunning) {
            if (compacting) session.abort();
            else if (running) abort();
        }
        updateStatus();
        if (running) await running;
        renderer.render(); // 把最后的状态画出来再停
        renderer.stop();
        terminal.stop();
        restoreDiagnostics?.(); // 之后（比如 dispose 时 MCP 的诊断）照常写 stderr
        resolveDone();
    }

    try {
        terminal.start({
            onInput,
            onResize: () => renderer.requestRender(),
            onEnd: () => void exit(false),
            // 进程意外结束（异常、信号）：光标移到内容下面再恢复终端
            onExit: () => renderer.stop(),
        });
    } catch (error) {
        session.bindExtensions({ ui: undefined });
        restoreDiagnostics?.();
        return Promise.reject(error);
    }
    updateStatus();
    renderer.render();
    return done;
}
