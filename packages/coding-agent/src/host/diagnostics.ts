/**
 * 宿主的诊断信息（MCP server 退出、监听器报错……）写到哪：默认 stderr，可以临时改道。
 *
 * tui 模式需要它：session 在 TUI 启动之前就建好了（连接 MCP 时的诊断照常写 stderr，那时还没开始画），
 * TUI 启动后改道写进对话记录（往终端直接写字会打乱差分渲染的画面），退出时再改回 stderr。
 */
export class DiagnosticRouter {
    private target: (message: string) => void = (message) => process.stderr.write(`${message}\n`);

    /** 写一条诊断（可以直接当回调传出去：箭头函数，不依赖调用时的 this）。 */
    readonly write = (message: string): void => this.target(message);

    /** 改道到 target，返回恢复原来去向的函数。 */
    route(target: (message: string) => void): () => void {
        const previous = this.target;
        this.target = target;
        return () => {
            this.target = previous;
        };
    }
}
