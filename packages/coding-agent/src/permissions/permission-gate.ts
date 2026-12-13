/**
 * 权限确认 extension：危险的 bash 命令执行前问用户（参考 pi 的 permission-gate 示例）。
 * 只是防误操作的安全网，不是安全边界：规则匹配做不全，需要隔离时在容器或沙箱里运行。
 * 设计见 docs/designs/2026-12-12-permission-gate.md。
 */
import type { ToolHooks } from "../runtime/tool-hooks.ts"
// 放在模块顶层：它们是不会变的常量，和 DEFAULT_DANGEROUS_PATTERNS 一样
const ALLOW_ONCE = "Allow once";
const ALWAYS_ALLOW = "Always allow (this session)";
const DENY = "Deny";
const CHOICES: readonly string[] = [ALLOW_ONCE, ALWAYS_ALLOW, DENY];

export const DEFAULT_DANGEROUS_PATTERNS: readonly RegExp[] = [
    /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|--recursive)/i,   // rm -rf / -fr / --recursive
    /\bsudo\b/i,
    /\b(chmod|chown)\b.*\b777\b/i,
];

/**
 * 纯函数：命令是否匹配任一危险模式。
 * patterns 里的正则不要带 g / y 标志：带了之后 test() 会记住上次匹配的位置（lastIndex），同一条命令第二次可能匹配不上而被放行。
 */
export function isDangerousCommand(command: string, patterns: readonly RegExp[] = DEFAULT_DANGEROUS_PATTERNS): boolean {
    for (const pattern of patterns) {
        if (pattern.test(command)) return true;   // 有一条匹配上，就危险，马上返回
    }
    return false;                                 // 全部检查完都没匹配上，才不危险
}


export interface PermissionGateOptions {
    /** 替换默认的危险模式。正则不要带 g / y 标志（见 isDangerousCommand）。 */
    patterns?: readonly RegExp[];
    /** 交给 ui.select 的超时（毫秒），不传就一直等。 */
    timeout?: number;
}

export function createPermissionGate(options: PermissionGateOptions = {}): ToolHooks {
    const patterns = options.patterns ?? DEFAULT_DANGEROUS_PATTERNS;
    const alwaysAllowed = new Set<string>();   // 每个 gate 实例一份，跟着 session 走
    return {
        beforeToolCall: async (call, ctx) => {
            if (call.toolName !== "bash") { return undefined; }
            const command = call.args.command;
            if(typeof command !== "string")  { return undefined; }
            if(!isDangerousCommand(command, patterns)) { return undefined; }
            if(alwaysAllowed.has(command)) { return undefined; }
            if(!ctx.ui) return {block: true, reason: "dangerous command blocked (no UI to confirm)"}
            const choice = await ctx.ui.select(`Dangerous command: ${command}`, CHOICES, {signal: ctx.signal, ...(options.timeout !== undefined ? { timeout: options.timeout } : {}) })
            // 等待确认时被中止（Ctrl+C / rpc abort）：说明是中止，不是用户拒绝，免得模型下一轮误以为用户不同意
            if (ctx.signal.aborted) return { block: true, reason: "aborted while waiting for confirmation" };
            if (choice === ALWAYS_ALLOW) { 
                alwaysAllowed.add(command)
                return undefined; 
            } else if (choice === ALLOW_ONCE) {
                return undefined
            }
            return { block: true, reason: "blocked by user" }
        },
    };
}
