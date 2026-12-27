/**
 * Host 的命令行参数（参考 pi 的 cli/args.ts，只保留需要的几个）。
 *
 *   --mode <interactive|print|rpc|tui>   运行模式，默认 interactive
 *   --session <path>                 直接打开 / 创建这个 session 文件（优先级最高）
 *   --session-dir <dir>              session 文件存放目录，覆盖环境变量 MINI_PI_SESSION_DIR
 *   --confirm-dangerous              危险的 bash 命令执行前确认（默认不确认）
 *   --mcp-config <path>              MCP 配置文件，覆盖默认的 ~/.mini-pi/mcp.json
 *   其余不以 -- 开头的参数            print 模式要依次发送的消息
 */
export type HostMode = "interactive" | "print" | "rpc" | "tui";

const MODES: readonly HostMode[] = ["interactive", "print", "rpc", "tui"];

export interface HostArgs {
    mode?: HostMode;
    session?: string;
    sessionDir?: string;
    /** 位置参数：print 模式下依次作为 prompt 发送。 */
    messages?: string[];
    /** --confirm-dangerous：危险的 bash 命令执行前确认；不设时不装权限确认 extension。 */
    confirmDangerous?: boolean;
    /** --mcp-config：MCP 配置文件路径；不设时用默认位置 ~/.mini-pi/mcp.json。 */
    mcpConfig?: string;
}

function isHostMode(value: string): value is HostMode {
    return (MODES as readonly string[]).includes(value);
}

export function parseHostArgs(argv: readonly string[]): HostArgs {
    const args: HostArgs = {};
    const messages: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === undefined) continue;
        if (!arg.startsWith("--")) {
            messages.push(arg);
            continue;
        }
        const value = argv[i + 1];
        if ((arg === "--session" || arg === "--session-dir" || arg === "--mode" || arg === "--mcp-config") && (value === undefined || value.startsWith("--"))) {
            throw new Error(`${arg} 需要一个值`);
        }
        if (arg === "--session") {
            args.session = value;
            i++;
        } else if (arg === "--session-dir") {
            args.sessionDir = value;
            i++;
        } else if (arg === "--mode") {
            if (value === undefined || !isHostMode(value)) {
                throw new Error(`--mode 只能是 ${MODES.join(" / ")}`);
            }
            args.mode = value;
            i++;
        } else if (arg === "--mcp-config") {
            args.mcpConfig = value;
            i++;
        } else if (arg === "--confirm-dangerous") {
            // 开关：后面不跟值，所以不能 i++，否则会吃掉下一个参数
            args.confirmDangerous = true;
        } else {
            throw new Error(`未知参数：${arg}（支持 --mode、--session <path>、--session-dir <dir>、--confirm-dangerous、--mcp-config <path>）`);
        }
    }
    if (messages.length > 0) args.messages = messages;
    return args;
}
