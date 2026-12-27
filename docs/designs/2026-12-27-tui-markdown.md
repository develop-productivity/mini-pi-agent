# TUI 的 Markdown 渲染和代码高亮

2026-12-27 · AI 起草（用户授权 AI 全权实现）· 用户已确认，实现中

## 要解决什么

tui 模式现在把模型回复当纯文本显示：`**粗体**`、`# 标题`、代码块的 ```` ``` ```` 都原样出现，代码没有颜色，长回复不好读。

目标：tui 模式下，assistant 的回复按 Markdown 渲染，代码块按语言高亮；流式输出时边收边渲染。

依据：参考 pi 的 `pi-tui` Markdown 组件（`marked` 解析）和 `syntax-highlight.ts`（`highlight.js` 生成 HTML，再把 `<span class="hljs-…">` 转成终端颜色）。

## 方案

### 选型（用户已选 A）

| 方案 | 说明 | 结论 |
|---|---|---|
| A. `marked` + `highlight.js`（参考 pi） | 解析和高亮交给成熟的库，我们只写"token → 终端行"的部分 | **采用** |
| B. 自己写解析和高亮 | 没有依赖，但边界情况多（嵌套列表、流式时半截语法），高亮粗糙 | 不采用 |

依赖加在 `packages/coding-agent/package.json`（只有 tui 用到）。`highlight.js` 只引入 core 和常用语言（bash、javascript、typescript、json、python、go、rust、java、c、cpp、diff、yaml、markdown、sql、css、xml/html），不引入全部语言，控制体积和启动时间。

### 新增和改动的文件

```
src/tui/
  ansi-wrap.ts     能保留颜色的折行：折到下一行时，把这一行末尾"还开着"的颜色在下一行开头重新打开，行尾关掉
  markdown.ts      Markdown 组件：marked.lexer 解析成 token，再按宽度渲染成行
  highlight.ts     代码高亮：highlight.js 生成 HTML → 终端颜色；不认识的语言或高亮出错时原样显示
src/tui/components.ts
  Transcript       多一种"块"：Markdown 块（assistant 的回复）。纯文字行不变
src/host/modes/tui.ts
  assistant 的文字不再经 AgentUI.write 写成纯文字，而是写进当前的 Markdown 块
```

`createRenderer`（事件翻译器，interactive 也在用）不改。tui 直接订阅 `message_start` / `message_update` / `message_end` 处理 assistant 的文字，给 `createRenderer` 的 AgentUI 里 `write` 改成空实现。工具调用、错误提示、压缩提示仍走 `createRenderer` 的 `writeLine`。

### 渲染哪些语法

| 语法 | 显示 |
|---|---|
| 标题 `#` ~ `######` | 粗体加颜色，一级标题下面加一条线 |
| 粗体、斜体、删除线 | 终端的粗体、斜体、删除线 |
| 行内代码 | 换个颜色（不显示反引号） |
| 代码块 | 上下各一条带语言名的细线，代码高亮，按宽度折行；不按 Markdown 再解析 |
| 列表（有序、无序、嵌套） | `•` 或编号，加缩进；折行后的续行和文字对齐 |
| 引用 `>` | 左边一条竖线，文字变灰 |
| 链接 | 链接文字加下划线，后面括号里写网址（不用 OSC 8 超链接：部分终端不支持） |
| 分隔线 | 一条横线 |
| 表格 | 按列宽对齐；放不下时按"每行一项、`列名: 值`"的方式竖着显示 |
| 段落、换行 | 段落之间空一行 |
| HTML、图片、脚注、LaTeX | 不处理，原样显示文字（图片显示 alt 文字） |

### 流式输出

- 每来一个 delta，把这条消息到目前为止的全部文字重新解析、渲染。
- 结果按"文字 + 宽度"缓存：只有正在流式输出的最后一条消息会重新渲染，历史消息直接用缓存。
- 没写完的代码块（只有开头的 ```` ``` ````）：`marked` 会把剩下的内容都当成代码块，正好就是"代码还在输出"的样子。
- 一条很长的回复每次 delta 都要整条重新解析：先不优化（marked 解析几千字是毫秒级）。差分渲染只重写变化的行，终端写入量不受影响。

### 颜色

用 16 色 ANSI（和现在一样），不做主题。代码高亮把 highlight.js 的几十种类名归成几类：关键字、字符串、数字、注释、函数名、类型、内置、变量等，各用一种颜色。

## 失败表

| 情况 | 处理 |
|---|---|
| 不认识的语言、没写语言 | 尝试自动识别（只在已引入的语言里），识别不出就原样显示 |
| highlight.js 抛错 | 原样显示这段代码 |
| marked 解析出错 | 这条消息按纯文字显示 |
| 极窄终端（宽度小于缩进） | 缩进最多占一半宽度，保证每行至少能放下几个字 |
| 模型回复里有控制序列 | 和现在一样先 `sanitize`，再交给 marked |
| 会话恢复时的历史消息 | tui 现在不显示恢复的历史（和 interactive 一样），不涉及 |

## 不做什么

- 主题和 256 色 / 真彩色。
- OSC 8 超链接、图片、LaTeX、HTML 渲染。
- interactive（readline）模式的 Markdown：只在 tui 做。
- 工具结果的 Markdown 渲染（仍是一行预览）。
- 增量解析（只解析新增的部分）。

## 风险

- 依赖：`marked`、`highlight.js` 都是常用库；只在 coding-agent 引入，版本锁在 `package-lock.json`。
- 体积和启动时间：只引入常用语言；启动时间在 pty 里测一次，记进手动验证。
- 带颜色的折行是最容易出错的地方：颜色在行尾没关上会"漏"到状态栏和输入框。用假终端测试检查每一行结束时颜色都已关闭。
- 回滚：新增文件，Transcript 多一种块；revert 即可，不影响 interactive / print / rpc。

## 实现顺序

1. `ansi-wrap.ts`（保留颜色的折行），先写测试。
2. `highlight.ts`：高亮和颜色映射。
3. `markdown.ts`：token → 行，各种语法逐个加，测试。
4. Transcript 的 Markdown 块、tui 模式接入流式输出。
5. 测试：假终端加 mock 模型，回复里有标题、列表、代码块；流式输出中途的代码块；窄终端。
6. pty 手动验证，记进本文。

预计新增约 600–800 行（含测试）。

## 用户的决定（2026-12-27）

- 选方案 A（`marked` + `highlight.js`，参考 pi）。

AI 提议，用户已确认（2026-12-27）：

1. 支持的语法按上面的表，表格要做（放不下时竖着显示）。
2. 只在 tui 模式做，interactive 不变。
3. 16 色、不做主题；链接显示成"文字（网址）"。
4. 依赖只加在 coding-agent，`highlight.js` 只引入常用语言。
5. 规模约 600–800 行（含测试）。
