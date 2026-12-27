/**
 * Host 不需要知道：
 *  - Agent 内部怎么跑 while 循环
 *  - ToolRegistry 怎么查工具
 *  - SessionStorage 怎么追加 JSONL
 *  - 工具如何把错误转成文本
 * Host 只需要：
 *  - 创建 session
 *  - 订阅事件
 *  - 接收输入
 *  - 调用 session.prompt()
 *  - 处理权限交互
 *  - 调用 session.dispose()
 * types.ts：只放类型，不放运行逻辑。
    utils.ts：只放无状态的小工具函数。
    renderer：有明确业务职责，负责把事件翻译成 UI 操作。
    bootstrap：有副作用和生命周期，负责组装依赖并创建 Session。
 */
import type { ApiConfig } from "@mini-pi/ai";

export interface AgentUI {
    write(text: string): void;
    writeLine(text: string): void;
    setStatus(text: string): void;
    beginTool?(name: string): void;
    updateTool?(name: string, partial: string): void;
    endTool?(name: string, preview: string): void;
}

export interface HostOptions {
    cwd: string;
    sessionPath: string;
    /** provider 配置只解析一次：显示用的 provider 和实际连接用的是同一份（api.provider）。 */
    api: ApiConfig;
    /** 模型由 Host 决定，经 initialState 交给 Agent。 */
    model: string;
    /** 模型的上下文窗口（token），来自 MINI_PI_CONTEXT_WINDOW；没设时用 SDK 的默认值。 */
    contextWindow?: number;
    /** 来自 --confirm-dangerous：为 true 时给 session 装上权限确认 extension（createPermissionGate）。 */
    confirmDangerous?: boolean;
    /**
     * 运行模式有对话框 UI（interactive、rpc、tui）时为 true：给 session 装上 question 工具（createQuestionTool）。
     * print 模式没有 UI，不装：装了模型也只会拿到"没有 UI"的错误。
     */
    questionTool?: boolean;
    /**
     * MCP 配置文件：--mcp-config 指定的（required: true，不存在就报错），
     * 或者默认位置 ~/.mini-pi/mcp.json（required: false，不存在就不连接 MCP）。
     * 没有这个键时不连接 MCP（直接构造 HostOptions 的测试、只用来显示信息的地方不需要它）。
     */
    mcpConfig?: { path: string; required: boolean };
    // 其他 Host 配置
}


