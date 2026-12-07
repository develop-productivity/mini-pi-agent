import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBuiltinTools, assertInSandbox } from "../src/index.ts";

const tools = createBuiltinTools({ cwd: process.cwd() });
assert.deepEqual(
    tools.map((tool) => tool.name),
    ["get_current_time", "read_file", "write_file", "edit_file", "bash"],
);

const currentTime = tools.find((tool) => tool.name === "get_current_time");
assert.ok(currentTime);
const result = await currentTime.execute(
    { timezone: "Asia/Shanghai" },
    { signal: new AbortController().signal },
);
assert.ok(result.length > 0);

const root = realpathSync(process.cwd());
assert.equal(assertInSandbox("README.md", root), `${root}/README.md`);
assert.throws(() => assertInSandbox("../outside.txt", root), /escapes sandbox/);

// ---- 符号链接不能绕过路径检查（工具边界审查第 2 条） ----
{
    const base = realpathSync(mkdtempSync(join(tmpdir(), "mini-pi-sandbox-")));
    try {
        const workspace = join(base, "workspace");
        const outside = join(base, "outside");
        mkdirSync(join(workspace, "sub"), { recursive: true });
        mkdirSync(outside);
        writeFileSync(join(outside, "secret.txt"), "secret");
        writeFileSync(join(workspace, "sub", "ok.txt"), "ok");
        symlinkSync(outside, join(workspace, "out")); // 目录链接 → 工作区外
        symlinkSync(join(outside, "created.txt"), join(workspace, "dangling")); // 悬空链接 → 工作区外不存在的文件
        symlinkSync("../outside/later.txt", join(workspace, "relative-dangling")); // 相对路径的悬空链接
        symlinkSync(join(workspace, "sub"), join(workspace, "inner")); // 工作区内部的链接：允许
        symlinkSync(workspace, join(base, "workspace-link")); // 工作区本身在链接下面
        mkdirSync(join(workspace, "a", "b"), { recursive: true });
        symlinkSync(workspace, join(workspace, "a", "b", "lnk")); // 工作区内部指回根目录的链接

        // 拒绝：经由链接读、写新文件、编辑、写悬空链接
        // a/b/lnk/relative-dangling：链接的相对目标要相对“所在目录的真实位置”（工作区根）解析，实际指向工作区外
        for (const path of ["out/secret.txt", "out/new.txt", "out", "dangling", "relative-dangling", "out/a/b.txt", "a/b/lnk/relative-dangling"]) {
            assert.throws(() => assertInSandbox(path, workspace), /escapes sandbox/, path);
        }

        // 允许：不存在的多级路径、工作区内部的链接；返回解析后的真实路径
        // （只说明路径检查放行；write_file 本身不建目录，写 a/b/new.txt 这种不存在的目录仍会报 ENOENT）
        assert.equal(assertInSandbox("a/b/new.txt", workspace), join(workspace, "a", "b", "new.txt"));
        assert.equal(assertInSandbox("inner/ok.txt", workspace), join(workspace, "sub", "ok.txt"));
        // root 本身是链接：工作区里的正常文件照样允许，链接出去的照样拒绝
        assert.equal(assertInSandbox("sub/ok.txt", join(base, "workspace-link")), join(workspace, "sub", "ok.txt"));
        assert.throws(() => assertInSandbox("out/secret.txt", join(base, "workspace-link")), /escapes sandbox/);

        // 经过工具：读 / 写 / 编辑都被拒绝，工作区外的文件没被创建或修改
        const sandboxTools = createBuiltinTools({ cwd: workspace });
        const ctx = { signal: new AbortController().signal };
        const tool = (name: string) => {
            const found = sandboxTools.find((t) => t.name === name);
            assert.ok(found);
            return found;
        };
        await assert.rejects(tool("read_file").execute({ path: "out/secret.txt" } as never, ctx), /escapes sandbox/);
        await assert.rejects(tool("write_file").execute({ path: "out/new.txt", content: "x" } as never, ctx), /escapes sandbox/);
        await assert.rejects(tool("write_file").execute({ path: "dangling", content: "x" } as never, ctx), /escapes sandbox/);
        await assert.rejects(
            tool("edit_file").execute({ path: "out/secret.txt", old_string: "secret", new_string: "pwned" } as never, ctx),
            /escapes sandbox/,
        );
        assert.ok(!existsSync(join(outside, "new.txt")));
        assert.ok(!existsSync(join(outside, "created.txt")));
        assert.equal(await tool("read_file").execute({ path: "inner/ok.txt" } as never, ctx), "1\tok");
    } finally {
        rmSync(base, { recursive: true, force: true });
    }
}

console.log("coding-agent smoke ok");
