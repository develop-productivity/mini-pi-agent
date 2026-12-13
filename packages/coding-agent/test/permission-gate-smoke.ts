/**
 * 权限确认 extension（permission gate）：直接调用 beforeToolCall，用假的 ctx / ui，不创建 session。
 * 设计见 docs/designs/2026-12-12-permission-gate.md。
 */
import assert from "node:assert/strict";
import type { ToolCallInfo } from "@mini-pi/agent";
import {
    createPermissionGate,
    isDangerousCommand,
    type DialogOptions,
    type ExtensionUI,
    type ToolHookContext,
} from "../src/index.ts";

// ---- isDangerousCommand ----

for (const command of ["rm -rf build", "rm -fr x", "rm -Rf /tmp/x", "rm --recursive dir", "sudo ls", "SUDO apt install", "chmod 777 a", "chown -R 777 x", "ls && rm -rf ."]) {
    assert.equal(isDangerousCommand(command), true, command);
}
for (const command of ["rm file.txt", "rm -f a.log", "ls -la", "pseudocode", "chmod 644 a", "echo 777"]) {
    assert.equal(isDangerousCommand(command), false, command);
}
// 同一条命令连续判断结果一致（共享的正则不能带 g 标志）
assert.equal(isDangerousCommand("sudo ls"), true);
assert.equal(isDangerousCommand("sudo ls"), true);
// 自定义模式
assert.equal(isDangerousCommand("git push --force", [/git push --force/]), true);
assert.equal(isDangerousCommand("rm -rf x", [/git push --force/]), false);

// ---- createPermissionGate ----

const signal = new AbortController().signal;
const bash = (command: unknown): ToolCallInfo => ({ toolCallId: "c1", toolName: "bash", args: { command } });

const ONCE = "Allow once";
const ALWAYS = "Always allow (this session)";
const DENY = "Deny";

/** 假 UI：记录 select 收到的参数；answers 依次作为每次的回答（用完后返回 undefined）。confirm 不该被调用。 */
function fakeUI(...answers: Array<string | undefined>) {
    const calls: Array<{ title: string; choices: readonly string[]; options: DialogOptions }> = [];
    const ui: ExtensionUI = {
        confirm: async () => {
            throw new Error("gate 应该用 select，不该调用 confirm");
        },
        select: async (title, choices, options) => {
            calls.push({ title, choices, options });
            return answers.shift();
        },
    };
    return { ui, calls };
}

{
    // 不是 bash、命令不是字符串、命令不危险：放行，不问用户
    const gate = createPermissionGate();
    const { ui, calls } = fakeUI(DENY);
    const ctx: ToolHookContext = { signal, ui };
    assert.equal(await gate.beforeToolCall?.({ toolCallId: "c1", toolName: "write_file", args: { path: "x" } }, ctx), undefined);
    // 别的工具参数里碰巧也叫 command：只管 bash，照样放行
    assert.equal(await gate.beforeToolCall?.({ toolCallId: "c1", toolName: "mcp_run", args: { command: "rm -rf x" } }, ctx), undefined);
    assert.equal(await gate.beforeToolCall?.(bash(42), ctx), undefined);
    assert.equal(await gate.beforeToolCall?.(bash("ls -la"), ctx), undefined);
    assert.equal(calls.length, 0, "不危险的调用不能弹确认");
}

{
    // 没有 UI（print 模式）：危险命令一律拦截
    const gate = createPermissionGate();
    assert.deepEqual(await gate.beforeToolCall?.(bash("rm -rf build"), { signal }), {
        block: true,
        reason: "dangerous command blocked (no UI to confirm)",
    });
}

{
    // Allow once：放行，但同一条命令下次还要问；select 收到标题（含命令原文）、三个选项和 ctx 的 signal，没设超时时不带 timeout 键
    const gate = createPermissionGate();
    const { ui, calls } = fakeUI(ONCE, DENY);
    assert.equal(await gate.beforeToolCall?.(bash("sudo reboot"), { signal, ui }), undefined);
    assert.equal(calls[0]?.title, "Dangerous command: sudo reboot");
    assert.deepEqual(calls[0]?.choices, [ONCE, ALWAYS, DENY]);
    assert.equal(calls[0]?.options.signal, signal);
    assert.ok(!("timeout" in (calls[0]?.options ?? {})), "没设超时时不带 timeout");
    assert.deepEqual(await gate.beforeToolCall?.(bash("sudo reboot"), { signal, ui }), { block: true, reason: "blocked by user" });
    assert.equal(calls.length, 2, "once 不记住，第二次还要问");
}

{
    // Always allow：放行并记住这条命令，下次不再问；只记完全相同的命令，别的危险命令照样问
    const gate = createPermissionGate();
    const { ui, calls } = fakeUI(ALWAYS, DENY);
    assert.equal(await gate.beforeToolCall?.(bash("rm -rf build"), { signal, ui }), undefined);
    assert.equal(await gate.beforeToolCall?.(bash("rm -rf build"), { signal, ui }), undefined);
    assert.equal(calls.length, 1, "always 之后同一条命令不再问");
    assert.deepEqual(await gate.beforeToolCall?.(bash("rm -rf build2"), { signal, ui }), { block: true, reason: "blocked by user" });
    assert.equal(calls.length, 2, "不同的命令还要问");
    // 记住之后即使没有 UI 也放行：用户已经授权过
    assert.equal(await gate.beforeToolCall?.(bash("rm -rf build"), { signal }), undefined);
    // 另一个 gate 实例的记忆是独立的
    assert.deepEqual(await createPermissionGate().beforeToolCall?.(bash("rm -rf build"), { signal }), {
        block: true,
        reason: "dangerous command blocked (no UI to confirm)",
    });
}

{
    // Deny、取消（abort / 超时返回 undefined）、意外的值：都拦截，且不记住
    const gate = createPermissionGate();
    const { ui, calls } = fakeUI(DENY, undefined, "always allow", ONCE);
    for (let i = 0; i < 3; i++) {
        assert.deepEqual(await gate.beforeToolCall?.(bash("rm -rf /"), { signal, ui }), { block: true, reason: "blocked by user" });
    }
    assert.equal(await gate.beforeToolCall?.(bash("rm -rf /"), { signal, ui }), undefined);
    assert.equal(calls.length, 4);
}

{
    // 等待确认时被中止：select 按约定返回 undefined；拦截理由要说明是中止，不是“用户拒绝”
    const gate = createPermissionGate();
    const controller = new AbortController();
    const ui: ExtensionUI = {
        confirm: async () => false,
        select: async () => {
            controller.abort();
            return undefined;
        },
    };
    assert.deepEqual(await gate.beforeToolCall?.(bash("rm -rf /"), { signal: controller.signal, ui }), {
        block: true,
        reason: "aborted while waiting for confirmation",
    });
}

{
    // 选项：timeout 交给 select；自定义 patterns 替换默认规则
    const gate = createPermissionGate({ timeout: 5000, patterns: [/git push --force/] });
    const { ui, calls } = fakeUI(ONCE);
    await gate.beforeToolCall?.(bash("git push --force"), { signal, ui });
    assert.equal(calls[0]?.options.timeout, 5000);
    assert.equal(await gate.beforeToolCall?.(bash("rm -rf x"), { signal, ui }), undefined, "自定义规则替换了默认规则");
    assert.equal(calls.length, 1);
}

{
    // 只管 before：不加工结果
    assert.equal(createPermissionGate().afterToolCall, undefined);
}

console.log("permission gate smoke ok");
