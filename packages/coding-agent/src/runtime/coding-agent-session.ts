/**产品级session 组合 agent 和 资源
 * 和agent 核心的边界是：
 * - Agent = 单次运行状态和循环
 * - Session = 跨运行的产品状态和持久化
 * - Host = 进程、输入输出和生命周期
 * CodingAgentSession
 *  ├── Agent
 *  ├── SessionStorage
 *  ├── 模型 / stream function
 *  ├── 工具集合
 *  ├── sandbox
 *  ├── hooks
 *  ├── session id / cwd
 *  └── session 生命周期
 */

import { 
    Agent, 
    type AgentOptions, 
    type StreamFn
 } from "@mini-pi/agent";
import type { SessionEventListener, AgentSessionEvent, SessionListenerErrorHandler} from "./types.ts"
import { SessionStorage } from "../session/storage.ts";
import type { CompactionEntry } from "../session/types.ts"
import { buildContext } from "../session/build.ts"
import { type ToolHooks, composeToolHooks } from "./tool-hooks.ts"
import type { ExtensionBindings } from "../extensions/types.ts"
import { 
    prepareCompaction, 
    generateSummary, 
    type CompactionResult,
    type CompactionSettings, 
    DEFAULT_COMPACTION_SETTINGS,
    estimateContextTokens,
    shouldCompact
} from "../compaction/index.ts"
import { createPersistenceHandler } from "./session-event.ts"
import type { ExtensionTool } from "../extensions/types.ts"
import { toAgentTools } from "../extensions/extension-tools.ts";

export interface CodingAgentSessionOptions {
    sessionStorage?: SessionStorage;
    sessionPath: string;
    cwd: string;
    abortSignal?: AbortSignal;
    compactionSettings?: CompactionSettings
    onListenerError?: SessionListenerErrorHandler;
    toolHooks?: ToolHooks[],
    extensionTools?: ExtensionTool[]
}


export interface CodingAgentSessionState {
    model: string;
    sessionPath: string;
    /** Agent 正在跑一轮（模型调用或工具执行）。 */
    isRunning: boolean;
    /** 正在压缩（手动或阈值）。这时 Agent 没在运行，isRunning 为 false，但不能 prompt / compact。 */
    isCompacting: boolean;
}

export class CodingAgentSession {
    private readonly agent: Agent;
    private readonly sessionStorage: SessionStorage;
    private activePrompt?: Promise<void>;
    private pendingWrites: Promise<void> = Promise.resolve();
    private disposed = false;
    private streamFn: StreamFn;
    private compactionSettings: CompactionSettings;
    /** 外部观察者（renderer、rpc、SDK 调用方）。AgentEvent 和 session 自己的事件都发给它们。 */
    private readonly listeners = new Set<SessionEventListener>()
    private readonly onListenerError: SessionListenerErrorHandler | undefined
    /** session 向 Agent 的唯一一次订阅；dispose 时取消。 */
    private readonly unsubscribeAgent: () => void;
    private compactionController?: AbortController;
    /** 正在进行的压缩结束时 resolve；dispose() 中止压缩后等它，保证返回时不再有写入。 */
    private compactionFinished?: Promise<void>;
    /** 这一轮 prompt 是否被 abort() 过；阈值压缩靠它跳过被中止的一轮（工具执行中中止时消息上看不出来）。 */
    private promptAborted = false;
    /** 宿主绑定给 extension 的能力。和组合后的 hook 共用同一个对象：hook 每次调用时从这里读当前的 UI。 */
    private readonly extensionBindings: ExtensionBindings;

    constructor(
        agent: Agent,
        sessionStorage : SessionStorage, 
        streamFn: StreamFn, 
        compactionSettings: CompactionSettings,
        onListenerError?: SessionListenerErrorHandler,
        extensionBindings: ExtensionBindings = {},
    ) {
        this.extensionBindings = extensionBindings;
        this.agent = agent;
		this.sessionStorage = sessionStorage;
        this.streamFn = streamFn;
        this.compactionSettings = compactionSettings;
        this.onListenerError = onListenerError
        // 转发：Agent 只看到这一个监听器，所有 AgentEvent 经 this.emit 发给外部观察者。
        // 返回 emit 的 Promise，AgentEventBus 会 await 它，外部监听器处理完才发下一个事件。
        this.unsubscribeAgent = this.agent.subscribe((event, signal) => this.emit(event, signal));
    }
    /**
     * 宿主把能力绑定给 extension（参考 pi 的 bindExtensions）：各运行模式启动后调用。
     * 只覆盖传了的字段；传 { ui: undefined } 表示解绑。
     */
    bindExtensions(bindings: ExtensionBindings): void {
        if ("ui" in bindings) {
            if (bindings.ui) this.extensionBindings.ui = bindings.ui;
            else delete this.extensionBindings.ui;
        }
    }

    async prompt(text: string): Promise<void> {
        if (this.disposed) {
            throw new Error("This session has been disposed, do not use prompt.")
        }
        // 压缩中不能开始新的一轮：否则新消息会写在 compaction entry 之前，replaceMessages 又因为
        // Agent 正在运行而失败，磁盘上压缩了、内存里没压缩
        if (this.compactionController) {
            throw new Error("Session is compacting; prompt() can only be called after compaction finishes.")
        }
        this.promptAborted = false;
        this.activePrompt = this.agent.prompt(text);
        try {
            await this.activePrompt
        } finally {
            this.activePrompt = undefined
        }
        await this.compactIfNeeded();
    }

    /**
     * 阈值触发：一轮结束后，上下文超过 contextWindow - reserveTokens 就压缩。
     * 不压缩的情况：
     * - 这一轮被 abort() 过（用户想停下来）。不能只看最后一条 assistant 消息：在工具执行中中止时，
     *   它的 stopReason 是 tool_use，中止只体现在 tool 结果里；
     * - 最后一条 assistant 消息是 provider 出错（再请求同一个出错的 provider 生成摘要多半也失败）；
     * - 已 dispose。
     * 阈值压缩失败只发 compaction_end { errorMessage }，不影响这次 prompt 的结果（compact 内部吞掉）。
     */
    private async compactIfNeeded(): Promise<void> {
        if (this.disposed || this.promptAborted) return;
        const messages = this.agent.state.messages;
        const lastAssistant = messages.findLast((message) => message.role === "assistant");
        if (lastAssistant?.stopReason === "aborted" || lastAssistant?.stopReason === "error") return;
        if (!shouldCompact(estimateContextTokens(messages), this.compactionSettings)) return;
        await this.compact("threshold");
    }
    steer(text: string): void {
        this.agent.steer(text);
    }
    followUp(text: string) : void {
        this.agent.followUp(text);
    }
    /**
     * 中止当前的 prompt 和压缩。压缩只在生成摘要时能被打断；摘要已经生成、正在写入时不打断，
     * 让压缩完整结束，不留下写了一半的状态。
     */
    abort() : void {
        if (this.activePrompt) this.promptAborted = true;
        this.compactionController?.abort();   // 没在压缩时是 undefined，?. 直接跳过
        this.agent.abort()
    }
    /**
     * 把较早的对话压缩成摘要：写入 compaction entry，再用 buildContext 重建 Agent 的历史。
     * 返回值：
     * - 成功 → CompactionResult
     * - 没有可压缩的内容 → undefined（compaction_end 带 skipped: true）
     * - 失败 → compaction_end 带 errorMessage；手动压缩抛出原错误，阈值压缩返回 undefined
     * 只能在两次 prompt 之间调用。
     */
    async compact(reason: "manual" | "threshold" = "manual"): Promise<CompactionResult | undefined> {
        if(this.agent.state.isRunning) {
            throw new Error("Agent is already processing a prompt; compact can only be called between runs.")
        }
        if (this.disposed) {
            throw new Error("This session has been disposed, do not use compact.")
        }
        if(this.compactionController) { throw new Error("already compacting. Do not use compact again.")}
        this.compactionController = new AbortController()
        const signal = this.compactionController.signal
        // 给 dispose() 等待用：压缩结束（不论成功、跳过还是失败）时 resolve
        let markFinished!: () => void
        this.compactionFinished = new Promise<void>((resolve) => { markFinished = resolve })
        try {
            await this.emit({ type: "compaction_start", reason: reason}, signal)
            const prep = prepareCompaction(this.sessionStorage.getEntries(), this.compactionSettings)
            if(!prep) {
                await this.emit({ type: "compaction_end", reason:reason, skipped: true}, signal)
                return undefined
            }
            const summary = await generateSummary({ 
                streamFn: this.streamFn, 
                model: this.agent.state.model, 
                previousSummary: prep.previousSummary, 
                messages: prep.messagesToSummarize, 
                signal })
            const compactEntry: CompactionEntry = {
                type: "compaction",
                summary: summary,
                id: crypto.randomUUID(),
                timestamp: Date.now().toString(),
                firstKeptEntryId: prep.firstKeptEntryId, 
                tokensBefore: prep.tokensBefore,
            }
            await this.sessionStorage.appendEntry(compactEntry)
            const messages = buildContext(this.sessionStorage.getEntries());
            this.agent.replaceMessages(messages)
            const result: CompactionResult = {
                summary: summary,
                firstKeptEntryId: prep.firstKeptEntryId,
                tokensBefore: prep.tokensBefore,
                tokensAfter: estimateContextTokens(messages)}
            await this.emit({
                type: "compaction_end",
                reason: reason,
                result: result
            }, signal)
            return result
        } catch(error){
            const errorMessage = error instanceof Error ? error.message : String(error)
            await this.emit({ type: "compaction_end", reason:reason, errorMessage: errorMessage}, signal)
            if (reason === "manual")            
                throw error // 手动：告诉调用方失败了
            return undefined
        } finally {
            this.compactionController = undefined
            this.compactionFinished = undefined
            markFinished()
        }
    }

    private async emit(event: AgentSessionEvent, signal: AbortSignal) {
        for (const listener of this.listeners) {
            try {
                await listener(event, signal);
            } catch (error) {
                this.onListenerError?.(error, event);
            }
        }
    }
    /**
     * 清空排队中的 steering / follow-up，并把文本返回给调用方（参考 pi）。
     * Host 在用户中止时调用它，把这些还没发出的输入放回输入框。
     */
    clearQueue(): { steering: string[]; followUp: string[] } {
        const { steering, followUp } = this.agent.clearAllQueues();
        return {
            steering: steering.map((message) => message.content),
            followUp: followUp.map((message) => message.content),
        };
    }
    /**
     * 订阅事件：同一个监听器按发生顺序收到 AgentEvent（由 Agent 转发）和 session 自己的事件（compaction_*）。
     * 监听器只是观察者，抛错时交给 onListenerError，不打断运行。返回取消订阅的函数。
     */
    subscribe(listener: SessionEventListener): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }
    setModel(model:string): void {
        this.agent.setModel(model);
    }
    getState(): CodingAgentSessionState {
        return {
            model:this.agent.state.model,
            sessionPath: this.sessionStorage.getMetadata().path,
            isRunning: this.agent.state.isRunning,
            isCompacting: this.compactionController !== undefined,
        }
    }
    async dispose(): Promise<void> {
        if (this.disposed) return;
        this.disposed = true;

        this.agent.abort();
        // 和 prompt 一样处理压缩：先中止，再等它结束。摘要已经生成、正在写入时不打断（见 abort()），
        // 所以 dispose 返回后不会再有压缩写入 JSONL
        this.compactionController?.abort();
        // 等待结束，不让 prompt 错误阻止资源清理
        await this.activePrompt?.catch((error) => {
            console.error("Prompt failed while disposing session:", error);
        });
        await this.compactionFinished;
        // await this.pendingWrites; // 等待所有 appendFile 完成
        this.unsubscribeAgent();
        this.listeners.clear();
        // 关闭 MCP client、清理工具资源等
    }
}


/**
 * agentOptions 去掉了 onListenerError 和 onLifecycleEvent：这两个由 session 自己负责
 * （监听器错误走 CodingAgentSessionOptions.onListenerError，生命周期处理是持久化），
 * 调用方再传会直接编译报错，而不是被悄悄忽略。
 * 也去掉了 toolRegistry：工具的注册表由 session 用 tools 和 extensionTools 自己建（参考 pi），
 * 外部传入的注册表会让 Agent 不读 tools，extension 工具就丢了。agent 层仍可直接传 toolRegistry。
 */
export async function createCodingAgentSession(
    agentOptions: Omit<AgentOptions, "onListenerError" | "onLifecycleEvent" | "beforeToolCall" | "afterToolCall" | "toolRegistry">,
    agentSessionOptions: CodingAgentSessionOptions,
): Promise<CodingAgentSession>{
    // 4. 创建或复用 storage
    const sessionStorage = agentSessionOptions.sessionStorage
        ?? await SessionStorage.openOrCreate(agentSessionOptions.sessionPath, {
            cwd: agentSessionOptions.cwd,
        });
    const historyMessages = buildContext(sessionStorage.getEntries())
    // 先建一个空的绑定对象：Agent 先于 session 创建，hook 只能先拿到这个对象，
    // 之后 session.bindExtensions 往里写，hook 下次调用时读到的就是新值
    const bindings: ExtensionBindings = {};
    const extensionAgentTools = toAgentTools(
        agentSessionOptions.extensionTools ?? [],
        () => bindings.ui,
    );
    // tools 和 toolRegistry 不会冲突：参数类型里去掉了 toolRegistry，注册表由 Agent 用合并后的 tools 建
    const agent = new Agent({
        tools: [...(agentOptions.tools ?? []), ...extensionAgentTools],
        streamFn: agentOptions.streamFn,
        // 不传 onListenerError：Agent 只有 session 的转发监听器，外部监听器的错误在 session.emit 里处理
        initialState: {
            ...agentOptions.initialState, // model 由 Host 决定
            messages: historyMessages
        },
        ...composeToolHooks(agentSessionOptions.toolHooks ?? [], () => bindings.ui),
        onLifecycleEvent: createPersistenceHandler(sessionStorage)
    })

    const compactionSettings = agentSessionOptions.compactionSettings ?? DEFAULT_COMPACTION_SETTINGS
    return new CodingAgentSession(agent, sessionStorage, agentOptions.streamFn, compactionSettings, agentSessionOptions.onListenerError, bindings)
}