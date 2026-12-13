import { 
    type ToolCallInfo,
    type BeforeToolCallResult,
    type AfterToolCallResult,
    type BeforeToolCallHook,
    type AfterToolCallHook
} from "@mini-pi/agent"
import type { ExtensionUI } from "../extensions/types.ts"

// coding-agent：extension 看到的 hook
export interface ToolHookContext {
    signal: AbortSignal;
    /** 调用时宿主绑定的 UI（见 session.bindExtensions）；没有界面时没有这个键。 */
    ui?: ExtensionUI
}
export interface ToolHooks {
    beforeToolCall?: (call: ToolCallInfo, ctx: ToolHookContext) => Promise<BeforeToolCallResult | undefined>;
    afterToolCall?: (call: ToolCallInfo & { result: string; isError: boolean }, ctx: ToolHookContext) => Promise<AfterToolCallResult | undefined>;
}

/**
 * 把多个 ToolHooks 组合成 agent 层的一对 hook；把 agent 给的 signal 包装成 ctx 交给每个 hook。
 * getUI：每次调用时读取当前绑定的 UI（UI 在 session 创建之后才绑定，不能在这里一次取定）。
 */
export function composeToolHooks(hooks: readonly ToolHooks[], getUI?: () => ExtensionUI | undefined): {
    beforeToolCall: BeforeToolCallHook;
    afterToolCall: AfterToolCallHook;
} {
    /** 只在有 UI 时才加 ui 这个键：“没有界面”就是没有这个键，而不是键在、值为 undefined。 */
    const createContext = (signal: AbortSignal): ToolHookContext => {
        const ui = getUI?.();
        return ui ? { signal, ui } : { signal };
    };
    return {
        beforeToolCall: async (call, signal) => {
            const ctx = createContext(signal);
            for (const hook of hooks) {
                if(!hook.beforeToolCall) continue
                const result = await hook.beforeToolCall(call, ctx)
                if (result?.block) return result
            }
            return undefined
        },
        afterToolCall: async (call, signal) => {
            const ctx = createContext(signal);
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

