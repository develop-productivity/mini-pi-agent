/**
 * 宿主（Host）交给 extension 的能力。
 * extension = 通过公开接口（ToolHooks、ctx）挂到 session 上的插件（见 docs/decisions/2026-12-13-extension-terminology.md）。
 * 这里只放类型，只依赖下层包（@mini-pi/agent、@mini-pi/ai）和 typebox：tool hook、extension 工具和以后别的插手点都从这里取 UI 的定义。
 */

import { type ToolContext } from "@mini-pi/agent"
import { type ToolSpec } from "@mini-pi/ai"
import type { Static, TSchema } from "typebox";

export interface DialogOptions {
    signal: AbortSignal;
    /** 毫秒；到时按拒绝处理。不传就一直等。 */
    timeout?: number;
}

/** extension 能用的 UI。confirm 和 select，用到别的再加（加方法不影响已有调用）。 */
export interface ExtensionUI {
    /** 用户同意返回 true；拒绝、abort、超时都返回 false（不 reject）。 */
    confirm(title: string, message: string, options: DialogOptions): Promise<boolean>;
    /** 返回 choices 中选中的那一项；abort、超时、取消时返回 undefined，不 reject。 */
    select(title: string, choices: readonly string[], options: DialogOptions): Promise<string | undefined>;
}

/** 宿主绑定给 extension 的能力。参数是对象：以后加 mode 等字段不用改 bindExtensions 的签名。 */
export interface ExtensionBindings {
    /** 当前模式提供的 UI；print 模式没有。 */
    ui?: ExtensionUI;
}


/** extension 工具拿到的 ctx：agent 层的 ToolContext 加上宿主绑定的 UI。 */
export interface ExtensionToolContext extends ToolContext {
    /** 没有界面（print 模式）时没有这个键，和 ToolHookContext 一致。 */
    ui?: ExtensionUI;
}

/** extension 提供的工具：和 AgentTool 只差 execute 的 ctx。 */
export interface ExtensionTool<S extends TSchema = TSchema> extends ToolSpec {
    parameters: S;
    execute(args: Static<S>, ctx: ExtensionToolContext): Promise<string>;
}
