import { type ExtensionTool } from "./types.ts"
import { defineExtensionTool } from "./extension-tools.ts"
import { Type } from "typebox"

/**
 * question 工具：模型给出问题和选项，用户选一个，结果作为工具结果交回模型（参考 pi 的 question 示例）。
 * 设计见 docs/designs/2026-12-20-question-tool.md；结果文本见设计的失败表。
 */
export function createQuestionTool(): ExtensionTool {
    return defineExtensionTool({
        name: "question",
        description: "Ask the user a question and let them pick one of the options. Use when you need the user's decision to proceed.",
        // 问题和选项由模型每次调用时给出；空选项由 minItems 在参数校验时拒绝，execute 不会运行
        parameters: Type.Object({
            question: Type.String({ description: "The question to ask the user" }),
            options: Type.Array(Type.String(), { minItems: 1, description: "Options for the user to choose from" }),
        }),
        execute: async (args, ctx) => {
            if (!ctx.ui) throw new Error("No UI available (non-interactive mode); ask the user in your reply instead")
            // 调用 ctx.ui.select，不传 timeout：question 是在等人思考，不设超时；abort 照样能中断
            const answer = await ctx.ui.select(args.question, args.options, { signal: ctx.signal })
            // select 在取消和 abort 时都返回 undefined：用 signal 区分。abort 抛出，和其他被中止的工具一致
            if(answer === undefined) {
                if(ctx.signal.aborted) {
                    throw new Error("Operation aborted")
                } else {
                    return "User cancelled the selection"
                }
            }
            else { return `User selected: ${answer}` }
        }
    })
}
