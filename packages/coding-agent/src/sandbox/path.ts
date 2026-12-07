import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function withLineNumbers(text: string): string {
    const lines = text.split("\n");
    const width = String(lines.length).length;
    return lines
        .map((line, index) => `${String(index + 1).padStart(width, " ")}\t${line}`)
        .join("\n");
}

/** 最多跟随几层“指向不存在目标”的符号链接，防止手工跟随时绕圈。 */
const MAX_LINK_HOPS = 40;

function isErrorCode(error: unknown, code: string): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === code;
}

/**
 * 把绝对路径解析成真实路径：跟随路径上的所有符号链接。
 * realpathSync 要求路径存在；write_file 的目标文件可能还不存在，所以：
 * 1. 从完整路径开始试 realpathSync；
 * 2. 不存在（ENOENT）就把最后一段记下来，换成上一级目录再试；
 * 3. 找到最近一层存在的目录后，把记下的几段按原顺序拼回去。
 *
 * 特殊情况：某一段本身是符号链接，但它指向的目标不存在（悬空链接）。
 * realpathSync 对它同样报 ENOENT，但写文件时会顺着链接在目标位置创建文件，
 * 所以不能把它当成“不存在的普通文件名”，要读出它指向哪里，按目标继续解析。
 */
function realpathAllowMissing(absolutePath: string): string {
    const missing: string[] = [];
    let current = absolutePath;
    let hops = 0;

    while (true) {
        try {
            return join(realpathSync(current), ...missing);
        } catch (error) {
            if (!isErrorCode(error, "ENOENT")) throw error;
        }

        // current 不存在：可能是真的没有，也可能是一个悬空的符号链接
        let isDanglingLink = false;
        try {
            isDanglingLink = lstatSync(current).isSymbolicLink();
        } catch (error) {
            if (!isErrorCode(error, "ENOENT")) throw error;
        }

        if (isDanglingLink) {
            if (++hops > MAX_LINK_HOPS) throw new Error(`path: too many symbolic links: '${absolutePath}'`);
            // 链接里存的可能是相对路径，相对的是链接所在目录的真实位置：
            // 所在目录的路径上也可能有链接，要先解析，否则算出来的位置和系统实际跟随的位置不一样
            current = resolve(realpathAllowMissing(dirname(current)), readlinkSync(current));
            continue;
        }

        const parent = dirname(current);
        if (parent === current) return join(current, ...missing); // 到了文件系统根目录，不会发生在正常路径上
        missing.unshift(basename(current));
        current = parent;
    }
}

/**
 * 解析用户给的路径，拒绝工作区之外的路径，返回解析符号链接之后的真实路径。
 * 只比较字符串不够：工作区里的符号链接（link -> /etc）能让 "link/passwd" 通过检查，
 * 实际读写的却是工作区外的文件。所以两边都先 realpath 再比较。
 * 返回真实路径：调用方操作的就是检查过的那个路径。
 */
export function assertInSandbox(userPath: string, root: string): string {
    // root 也要 realpath：工作区本身可能就在符号链接下面（比如 macOS 的 /tmp 实际是 /private/tmp），
    // 否则真实路径和未解析的 root 比较，工作区里的正常文件也会被判成“在外面”
    const sandboxRoot = realpathSync(resolve(root));
    const realPath = realpathAllowMissing(resolve(sandboxRoot, userPath));
    const relativePath = relative(sandboxRoot, realPath);

    if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
        throw new Error(`path: '${userPath}' escapes sandbox '${sandboxRoot}'`);
    }

    return realPath;
}
