import type { ExtensionTool, ExtensionToolContext, ExtensionUI} from "./types.ts"
import { type AgentTool } from "@mini-pi/agent"
import type { TSchema } from "typebox";

/** 和 agent 层的 defineTool 一样：从 parameters 推断 S，execute 的 args 自动有类型。 */
export function defineExtensionTool<S extends TSchema>(tool: ExtensionTool<S>): ExtensionTool<S> {
    return tool;
}

/** 把 extension 工具包装成 agent 工具：每次调用时读当前绑定的 UI（UI 在 session 创建之后才绑定）。 */
export function toAgentTools(tools: readonly ExtensionTool[], getUI: () => ExtensionUI | undefined): AgentTool[] {
    const agentTools:AgentTool[] = [];
    for (const extensionTool of tools) {
        agentTools.push({
            ...extensionTool,
            execute: async (args, ctx) => {
                const ui = getUI();
                /** 只在有 UI 时才加 ui 这个键：“没有界面”就是没有这个键，而不是键在、值为 undefined。 */
                const extensionContext: ExtensionToolContext = ui
                    ? { ...ctx, ui }
                    : ctx;
                return extensionTool.execute(args, extensionContext);
            }
        });
    }
    return agentTools
}