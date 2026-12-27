/**
 * Host smoke：命令行参数解析，以及 HostOptions 只解析一次 provider、session 路径的优先级。
 * 只测纯函数，不启动 readline、不创建 session。
 */
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { parseHostArgs } from "../src/host/args.ts";
import { attachJsonlLineReader, serializeJsonLine } from "../src/host/modes/rpc/jsonl.ts";
import { ENV_CONTEXT_WINDOW, ENV_SESSION_DIR, hostExtensionTools, resolveHostOptions } from "../src/host/bootstrap.ts";
import { createRenderer } from "../src/host/renderer.ts";

// 参数解析
assert.deepEqual(parseHostArgs([]), {});
assert.deepEqual(parseHostArgs(["--session", "a.jsonl", "--session-dir", "d"]), { session: "a.jsonl", sessionDir: "d" });
assert.throws(() => parseHostArgs(["--session"]), /需要一个值/);
assert.throws(() => parseHostArgs(["--session", "--session-dir"]), /需要一个值/);
assert.throws(() => parseHostArgs(["--bogus"]), /未知参数/);
assert.deepEqual(parseHostArgs(["--mode", "print", "hello", "world"]), { mode: "print", messages: ["hello", "world"] });
assert.deepEqual(parseHostArgs(["--mode", "rpc"]), { mode: "rpc" });
assert.deepEqual(parseHostArgs(["--mode", "tui"]), { mode: "tui" });
assert.throws(() => parseHostArgs(["--mode", "web"]), /--mode 只能是/);
assert.throws(() => parseHostArgs(["--mode"]), /需要一个值/);
assert.deepEqual(parseHostArgs(["--confirm-dangerous"]), { confirmDangerous: true });
// 开关不带值：后面的消息不能被吃掉
assert.deepEqual(parseHostArgs(["--mode", "print", "--confirm-dangerous", "hi"]), { mode: "print", confirmDangerous: true, messages: ["hi"] });
assert.deepEqual(parseHostArgs(["--mcp-config", "m.json", "--mode", "rpc"]), { mcpConfig: "m.json", mode: "rpc" });
assert.throws(() => parseHostArgs(["--mcp-config"]), /需要一个值/);

// rpc 的 JSONL：只按 \n 切分，字符串里的 U+2028 不能断行；多字节字符跨 chunk 也要拼对；CRLF 去掉 \r
{
    const lines: string[] = [];
    let ended = false;
    const stream = new PassThrough();
    attachJsonlLineReader(stream, (line) => lines.push(line), () => {
        ended = true;
    });
    const withSeparator = serializeJsonLine({ text: "a\u2028b" });
    assert.equal(withSeparator.split("\n").length, 2); // 序列化结果是单行
    stream.write(withSeparator);
    const chinese = Buffer.from('{"text":"中文"}\r\n', "utf8");
    stream.write(chinese.subarray(0, 10)); // 在“中”字的字节中间切开
    stream.write(chinese.subarray(10));
    stream.end('{"last":true}'); // 没有结尾换行的最后一行
    await new Promise((resolve) => stream.on("end", resolve));
    assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ text: "a\u2028b" }, { text: "中文" }, { last: true }]);
    assert.equal(ended, true);
}

const cwd = resolve("/work/project");
const env = { PROVIDER: "mock" };

// provider 只解析一次：显示和连接用的是同一份 api
const options = resolveHostOptions({}, env, cwd);
assert.deepEqual(options.api, { provider: "mock" });
assert.equal(options.model, "mock");
// 没加 --confirm-dangerous 时没有这个键；加了就带上 true
assert.ok(!("confirmDangerous" in options));
assert.equal(resolveHostOptions({ confirmDangerous: true }, env, cwd).confirmDangerous, true);
// question 工具：有 UI 的模式（interactive 是默认、rpc）装上，print 不装（没有 key，不是 false）
assert.equal(resolveHostOptions({}, env, cwd).questionTool, true);
assert.equal(resolveHostOptions({ mode: "interactive" }, env, cwd).questionTool, true);
assert.equal(resolveHostOptions({ mode: "rpc" }, env, cwd).questionTool, true);
assert.equal(resolveHostOptions({ mode: "tui" }, env, cwd).questionTool, true);
assert.ok(!("questionTool" in resolveHostOptions({ mode: "print", messages: ["hi"] }, env, cwd)), "print 模式不应带 questionTool 键");
assert.deepEqual(hostExtensionTools(resolveHostOptions({}, env, cwd)).map((tool) => tool.name), ["question"]);
assert.deepEqual(hostExtensionTools(resolveHostOptions({ mode: "print", messages: ["hi"] }, env, cwd)), []);

// session 路径优先级：--session > --session-dir > MINI_PI_SESSION_DIR > <cwd>/.sessions
assert.ok(options.sessionPath.startsWith(join(cwd, ".sessions") + "/"));
assert.ok(options.sessionPath.endsWith(".jsonl"));
const fromEnv = resolveHostOptions({}, { ...env, [ENV_SESSION_DIR]: "/tmp/env-dir" }, cwd);
assert.ok(fromEnv.sessionPath.startsWith("/tmp/env-dir/"));
const fromDirArg = resolveHostOptions({ sessionDir: "arg-dir" }, { ...env, [ENV_SESSION_DIR]: "/tmp/env-dir" }, cwd);
assert.ok(fromDirArg.sessionPath.startsWith(join(cwd, "arg-dir") + "/"));
const fromSessionArg = resolveHostOptions({ session: "s.jsonl", sessionDir: "arg-dir" }, env, cwd);
assert.equal(fromSessionArg.sessionPath, join(cwd, "s.jsonl"));

// 没有默认模型的 provider 必须设置 MODEL
assert.throws(() => resolveHostOptions({}, { PROVIDER: "groq" }, cwd), /MODEL/);

// ---- renderer：压缩事件的三种结局都要在 CLI 里看得到（CLI 的 setStatus 是空实现），结束时清状态栏 ----
{
    const lines: string[] = [];
    const statuses: string[] = [];
    const render = createRenderer({
        write: () => {},
        writeLine: (text) => lines.push(text),
        setStatus: (text) => statuses.push(text),
    });
    const signal = new AbortController().signal;
    const result = { summary: "s", firstKeptEntryId: "e1", tokensBefore: 1200, tokensAfter: 300 };
    await render({ type: "compaction_start", reason: "manual" }, signal);
    await render({ type: "compaction_end", reason: "manual", result }, signal);
    await render({ type: "compaction_end", reason: "manual", skipped: true }, signal);
    await render({ type: "compaction_end", reason: "threshold", errorMessage: "provider down" }, signal);
    assert.equal(lines.length, 4);
    assert.match(lines[0] ?? "", /压缩/);
    assert.match(lines[1] ?? "", /1200 → 300/);
    assert.match(lines[2] ?? "", /没有可压缩/);
    assert.match(lines[3] ?? "", /provider down/);
    assert.ok(!lines.some((line) => line.includes("undefined")));
    assert.equal(statuses.at(-1), "", "压缩结束后状态栏应清空");

    // 阈值压缩：开始和跳过都不打印，只打印成功和失败
    lines.length = 0;
    await render({ type: "compaction_start", reason: "threshold" }, signal);
    await render({ type: "compaction_end", reason: "threshold", skipped: true }, signal);
    assert.deepEqual(lines, [], "阈值压缩跳过时不应打印");
    await render({ type: "compaction_start", reason: "threshold" }, signal);
    await render({ type: "compaction_end", reason: "threshold", result }, signal);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /自动压缩：1200 → 300/);
    assert.equal(statuses.at(-1), "");
}

// ---- MINI_PI_CONTEXT_WINDOW：没设时不出现在 HostOptions 里；设了必须是正整数 ----
assert.equal(resolveHostOptions({}, env, cwd).contextWindow, undefined);
assert.ok(!("contextWindow" in resolveHostOptions({}, env, cwd)), "没设时不应带 contextWindow 键");
assert.equal(resolveHostOptions({}, { ...env, [ENV_CONTEXT_WINDOW]: "32000" }, cwd).contextWindow, 32000);
assert.equal(resolveHostOptions({}, { ...env, [ENV_CONTEXT_WINDOW]: "" }, cwd).contextWindow, undefined);
for (const bad of ["abc", "0", "-1", "1.5", "32k"]) {
    assert.throws(() => resolveHostOptions({}, { ...env, [ENV_CONTEXT_WINDOW]: bad }, cwd), /MINI_PI_CONTEXT_WINDOW/);
}

console.log("host smoke ok");
