import { 
    type ToolCallInfo,
    type BeforeToolCallResult,
    type AfterToolCallResult,
    type BeforeToolCallHook,
    type AfterToolCallHook
} from "@mini-pi/agent"

// coding-agent：插件看到的 hook
export interface ToolHookContext {
    signal: AbortSignal;
    // 权限确认那一步再加：
    // hasUI: boolean;
    // ui?: { confirm(message: string): Promise<boolean> };
}
export interface ToolHooks {
    beforeToolCall?: (call: ToolCallInfo, ctx: ToolHookContext) => Promise<BeforeToolCallResult | undefined>;
    afterToolCall?: (call: ToolCallInfo & { result: string; isError: boolean }, ctx: ToolHookContext) => Promise<AfterToolCallResult | undefined>;
}

/** 把多个 ToolHooks 组合成 agent 层的一对 hook；把 agent 给的 signal 包装成 ctx 交给每个 hook。 */
export function composeToolHooks(hooks: readonly ToolHooks[]): {
    beforeToolCall: BeforeToolCallHook;
    afterToolCall: AfterToolCallHook;
} {
    return {
        beforeToolCall: async (call, signal) => {
            const ctx: ToolHookContext = { signal };
            for (const hook of hooks) {
                if(!hook.beforeToolCall) continue
                const result = await hook.beforeToolCall(call, ctx)
                if (result?.block) return result
            }
            return undefined
        },
        afterToolCall: async (call, signal) => {
            const ctx: ToolHookContext = { signal };
            let result: string = call.result;
            let isError: boolean = call.isError
            for (const hook of hooks) {
                if(!hook.afterToolCall) continue
                const changed = await hook.afterToolCall({...call, result, isError}, ctx)
                result = changed?.result ?? result;    
                isError = changed?.isError ?? isError          
            }
            return { result, isError }
        },
    };
}

