import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import type { TSchema } from "typebox";
import type { ToolRegistry } from "./registry.ts";
import type { AgentTool, ToolContext } from "../core/types.ts";

export type ValidateResult =
    | { ok: true; args: Record<string, unknown> }
    | { ok: false; msg: string };

const validatorCache = new WeakMap<TSchema, ReturnType<typeof Compile>>();

export function validateArgs(
    tool: AgentTool<TSchema>,
    rawArgs: Record<string, unknown>,
): ValidateResult {
    const args = structuredClone(rawArgs);
    Value.Convert(tool.parameters, args);

    let validator = validatorCache.get(tool.parameters);
    if (!validator) {
        validator = Compile(tool.parameters);
        validatorCache.set(tool.parameters, validator);
    }

    if (validator.Check(args)) return { ok: true, args };

    const errors = validator
        .Errors(args)
        .map((error: { instancePath?: string; message: string }) =>
            `  - ${error.instancePath || "root"}: ${error.message}`,
        )
        .join("\n");
    return { ok: false, msg: `Validation failed:\n${errors}` };
}

/** Resolve, validate and execute a tool. Failures become model-readable text. */
export async function executeTool(
    registry: ToolRegistry,
    name: string,
    rawArgs: Record<string, unknown>,
    context: ToolContext,
): Promise<string> {
    const prepared = prepareToolCall(registry, name, rawArgs)
    if(prepared.ok) {
        return await runPreparedTool(prepared.tool, prepared.args, context)
    } else {
        return prepared.error
    }

}

/** 找工具、校验参数的结果；失败时 error 已经是 ERROR 文本。 */
export type PreparedToolCallResult =
    | { ok: true; tool: AgentTool; args: Record<string, unknown> } 
    | { ok: false; error: string }

export function prepareToolCall(
    registry: ToolRegistry,
    name: string,
    rawArgs: Record<string, unknown>,
   ): PreparedToolCallResult {
    const tool = registry.get(name)
    if (!tool)
        return { ok: false, error: `ERROR: unknown tool: ${name}` }
    // 校验本身也可能抛错（比如 schema 里有 JS 不认的正则，MCP 工具的 schema 就可能这样）：
    // 同样转成 ERROR 文本，不能让异常打断整轮、留下没有结果的 tool call
    let validation: ValidateResult;
    try {
        validation = validateArgs(tool, rawArgs);
    } catch (error) {
        return { ok: false, error: `ERROR: ${error instanceof Error ? error.message : String(error)}` }
    }
    if (!validation.ok) 
        return { ok: false, error: `ERROR: ${validation.msg}` }
    
    return { ok: true, tool, args: validation.args }

}

export async function runPreparedTool(
    tool: AgentTool,
    args: Record<string, unknown>,
    context: ToolContext,
): Promise<string> {
    // 保险：已经中止就不执行。loop 自己也会检查，这里防的是绕过 loop 直接调用的情况
    if (context.signal.aborted) return "ERROR: Operation aborted";
    try {
        return await tool.execute(args as never, context);
    } catch (error) {
        return `ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
}

