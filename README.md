# mini-pi-agent
agent 系统可以划分为agent_loop, agent_runtime, 以及sandbox.

- agent_loop（智能体执行循环）：即LLM 驱动的感知、推理、规划、执行、观察、评估等循环。决定agent 如何进行决策、迭代和自我纠正。
- agent_runtime（智能体运行时）：为Loop 提供工具调用、记忆管理、多agent协作、可观测性基础设施，目前主流的框架包含：LangChain、AutoGen，CrewAI 等。
- sandbox（执行沙箱）：在代码执行、工具调用、文件操作等不可信行为发生之前提供进程、容器、虚拟机等级别的安全保护、防止宿主环境被逃逸或者滥用。




---

## agent_loop
提供了一个最小可运行的agent_loop: `demo/min_agent_loop.ts`

## agent_runtime


## 目录结构

npm workspaces 组织的 monorepo，依赖方向只能往下：`coding-agent → agent → ai`。

```
packages/
├── ai/            @mini-pi/ai      模型接入：中间格式类型、OpenAI 兼容 translator、mock、按环境变量选 provider
├── agent/         @mini-pi/agent   agent_loop：Agent、事件总线、Tool 接口与注册表、executor
└── coding-agent/  @mini-pi/coding-agent  CLI/TUI 宿主、内置工具、sandbox、session、hooks、plugins
demo/              单文件 demo，不依赖任何包，复制出去就能跑
packages/*/test/   每个包的局部 smoke
scripts/smoke.ts   跨包冒烟测试（CI 也跑这个）
docs/              设计和进度
```

包之间用包名导入（`import { createMockApi } from "@mini-pi/ai"`），不要用 `../../ai/src/...` 这种相对路径。

## 快速开始

```bash
npm install        # 会把 packages/* 软链接到 node_modules/@mini-pi/
npm run smoke      # 不需要 key：包内 smoke + ai → agent → coding-agent 跨包 smoke
```

**不想配 key,先看看循环本身对不对:**

```bash
npm run demo:mock
```

**接真实 DeepSeek:**

```bash
export DEEPSEEK_API_KEY="sk-你的key"
npm run demo:loop
```

或者建一个 `.env`(内容抄 `.env.example`),程序会自动读取,不用每次都 `export`。

```
User: 帮我查一下现在几点
Assistant: Let me check the current time for you.
tool -> get_current_time: {"timezone":"..."}
Assistant: 现在是 ...
```

## 代码里有什么

```
类型定义      Message / Tool / CompletionRequest / CompletionResponse
              —— agent 内部统一用的形状，跟外部 API 长什么样完全无关
              两个文件里各自都有一份（故意不共享，保持每个文件单独能跑）

Tools         3 个工具的 schema：read_file / write_file / get_current_time
              每个都标了 required —— 模型自己会读这份 schema，决定哪些参数必须给

executeTool   真正执行工具，失败时返回错误文本（不是抛异常）

agentLoop     核心循环：
                调用 LLM → 有工具调用就执行、把结果塞回对话 → 没有就停下来

callLLM       demo/min_agent_loop.ts 里这个函数还包含一层"格式翻译"：
                内部的 Message[] ←→ DeepSeek/OpenAI 兼容接口认识的 JSON
              demo/agent_mock.ts 里没有这层，因为它压根不碰网络
```

## 运行 coding agent

```bash
npm run cli                      # interactive（readline，默认模式）
npm run tui                      # 终端界面：对话记录 + 固定在底部的输入框和状态栏
npm run cli -- --mode print "现在几点？"   # 单次运行
npm run cli -- --mode rpc        # stdin/stdout JSONL
```

`PROVIDER=mock` 不需要 key。tui 模式用差分渲染（参考 pi-tui）：每次只重写变化的行，模型输出时不会打断正在输入的内容；运行中回车是插话（steer），Esc 中止；对话框用 ↑↓ 选择、回车确认、Esc 取消；Ctrl+D 或 `/exit` 退出。需要在终端里运行（不支持管道）。模型的回复按 Markdown 渲染（标题、列表、引用、表格、链接），代码块按语言高亮（`marked` + `highlight.js`，参考 pi）。

## MCP

在 `~/.mini-pi/mcp.json` 里配置 MCP server（格式参考 pi），启动时自动连接，工具名为 `mcp__<server>__<tool>`。也可以用 `--mcp-config <path>` 指定别的配置文件；不读项目目录里的配置。只支持 stdio。

```json
{
  "mcpServers": {
    "amap": { "command": "npx", "args": ["-y", "@amap/amap-maps-mcp-server"] }
  }
}
```

server 需要的密钥（如上面的 `AMAP_MAPS_API_KEY`）可以放在 `.env` 或环境变量里，子进程会继承；也可以写在配置的 `env` 字段里。连不上的 server 会在 stderr 报告并跳过，不影响启动。MCP server 以当前用户的权限运行，只配置自己信任的 server。

## question 工具

interactive、tui 和 rpc 模式下，模型可以调用 `question` 工具：给出一个问题和几个选项，由用户选择，选中的结果交回模型（参考 pi 的 question 示例）。interactive 模式在终端里显示编号，tui 模式用 ↑↓ 选择；rpc 模式通过 `extension_ui_request` 交给调用方回答。用户取消时模型会收到 `User cancelled the selection`。print 模式没有界面，不装这个工具；输入关闭后（比如管道输入读完）也按没有界面处理，模型会被告知改在回复里提问。

**rpc 调用方必须处理 `extension_ui_request`**（至少回 `{ "type": "extension_ui_response", "id": ..., "cancelled": true }`）：question 不设超时，不回答的话这一轮会一直等，直到 abort 或关闭 stdin。

## 安全与隔离

mini-pi 以启动它的用户和进程的权限运行，核心不内置权限系统（参考 pi）。文件工具会拒绝工作区之外的路径（包括经由符号链接），但 bash 不受这个限制。需要更强的边界时，把整个 agent 放进容器或沙箱里运行。权限确认插件默认不装，加 `--confirm-dangerous` 启用：执行危险的 bash 命令（`rm -rf`、`sudo`、`chmod/chown 777`）前询问用户，可选允许一次、本 session 内始终允许或拒绝；没有界面的 print 模式直接拦截，rpc 模式通过 `extension_ui_request` 交给调用方回答。它只是防误操作的安全网（规则匹配能被绕过），不是安全边界。

## 实现这类 agent 时要注意的几点

- **网络请求要先检查 `res.ok`,再解析响应体**——不能假设一次 HTTP 调用一定成功;
  失败时对方返回的错误 JSON 跟成功响应的形状完全不同,不做判断会在很远的地方
  炸出一个看不懂根因的空指针错误。
- **避免用 `any` 接外部数据的类型**——一旦某个变量是 `any`,顺着它算出来的所有
  东西都会失去类型检查,包括对象结构错误、字段拼错、漏掉字段这些本该被拦下来
  的问题。
- **跨供应商格式转换时,字段不能漏**——比如把内部的工具调用转成 OpenAI 兼容格式
  时,每一项都需要带上 `id`,后续的工具执行结果要靠这个 `id` 才能跟原始调用对应
  上;漏了不会在转换那一步报错,只会在对方接口那边被拒绝。
- **接住异常之后要真的处理,不能原样再抛一次**——`catch` 里如果只是
  `throw` 出去,等于没加这层保护;应该把错误转成能重新喂回给模型的信息,让
  对话继续,而不是让整个进程崩溃。
- **多轮对话的历史要跨请求持久化**——负责"这一次输入"的函数不该自己从零
  创建消息数组,那样每次新一轮输入都会丢掉之前所有的上下文;累积对话历史的
  那个数组,生命周期要覆盖"整个程序运行期间",而不是"处理一次输入"。
