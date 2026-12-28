/**
 * 代码高亮（参考 pi 的 syntax-highlight）：highlight.js 生成带 <span class="hljs-…"> 的 HTML，
 * 这里把它转成终端颜色。只引入常用语言（core + 按需注册），控制体积和启动时间。
 */
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

const LANGUAGES = { bash, c, cpp, css, diff, go, java, javascript, json, markdown, python, rust, sql, typescript, xml, yaml };
for (const [name, language] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, language);
// 常见别名（模型写代码块时常用的语言名）
hljs.registerAliases(["sh", "shell", "zsh", "console"], { languageName: "bash" });
hljs.registerAliases(["js", "jsx", "mjs", "cjs"], { languageName: "javascript" });
hljs.registerAliases(["ts", "tsx", "mts"], { languageName: "typescript" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["rs"], { languageName: "rust" });
hljs.registerAliases(["yml"], { languageName: "yaml" });
hljs.registerAliases(["html", "svg"], { languageName: "xml" });
hljs.registerAliases(["md"], { languageName: "markdown" });

/** highlight.js 的类名 → 终端颜色（16 色）。几十种类名归成几类，没列出的不上色。 */
const COLORS: Record<string, string> = {
    keyword: "\x1b[35m", // 品红：关键字
    built_in: "\x1b[35m",
    literal: "\x1b[35m", // true / false / null
    "selector-tag": "\x1b[35m",
    string: "\x1b[32m", // 绿：字符串
    regexp: "\x1b[32m",
    char: "\x1b[32m",
    addition: "\x1b[32m",
    number: "\x1b[33m", // 黄：数字、属性
    attr: "\x1b[33m",
    attribute: "\x1b[33m",
    property: "\x1b[33m",
    symbol: "\x1b[33m",
    comment: "\x1b[90m", // 灰：注释
    quote: "\x1b[90m",
    meta: "\x1b[90m",
    doctag: "\x1b[90m",
    title: "\x1b[34m", // 蓝：函数名、类名
    "title.function": "\x1b[34m",
    "title.class": "\x1b[36m", // 青：类型
    type: "\x1b[36m",
    tag: "\x1b[36m",
    name: "\x1b[36m",
    deletion: "\x1b[31m", // 红：diff 删除
    section: "\x1b[1m", // 粗体：diff / markdown 的标题
};
const FOREGROUND_DEFAULT = "\x1b[39m";
const BOLD_OFF = "\x1b[22m";

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#x27;": "'", "&#39;": "'" };

/** 类名（如 "hljs-title function_"）→ 颜色：先试 "title.function"，再试 "title"。 */
function colorFor(className: string): string | undefined {
    const parts = className.split(/\s+/).map((part) => part.replace(/^hljs-/, "").replace(/_+$/, ""));
    const [first, second] = parts;
    if (!first) return undefined;
    return (second && COLORS[`${first}.${second}`]) || COLORS[first];
}

/** 把 highlight.js 的 HTML 转成带终端颜色的文字（span 可以嵌套：关掉内层后恢复外层的颜色）。 */
function htmlToAnsi(html: string): string {
    let out = "";
    const stack: (string | undefined)[] = [];
    const current = () => {
        for (let i = stack.length - 1; i >= 0; i--) if (stack[i]) return stack[i];
        return undefined;
    };
    const pattern = /<span class="([^"]*)">|<\/span>|&(?:amp|lt|gt|quot|#x27|#39);|[^<&]+|[<&]/g;
    for (const match of html.matchAll(pattern)) {
        const [text, className] = match;
        if (className !== undefined) {
            const color = colorFor(className);
            stack.push(color);
            if (color) out += color;
        } else if (text === "</span>") {
            const closed = stack.pop();
            if (closed) {
                if (closed === COLORS.section) out += BOLD_OFF;
                out += current() ?? FOREGROUND_DEFAULT;
            }
        } else {
            out += ENTITIES[text] ?? text;
        }
    }
    return out;
}

/** 高亮结果缓存（代码 + 语言 → 结果）：流式输出时每帧都会重新渲染整条消息，已经写完的代码块不必重算。 */
const cache = new Map<string, string>();
const CACHE_LIMIT = 64;
/** 自动识别语言只看前这么多字符：highlightAuto 要把每种语言都跑一遍，整段很长时太慢。 */
const AUTO_DETECT_LIMIT = 4096;

/** 统计（测试检查缓存是否生效）。 */
export const highlightStats = { computed: 0 };

/**
 * 高亮一段代码，返回带颜色的文字（行之间用 \n）。
 * 指定了认识的语言就按它高亮；没指定或不认识就在已引入的语言里自动识别（只看前 4KB），
 * 把握不大（relevance < 3）时不上色。highlight.js 出错时原样返回。结果按"代码 + 语言"缓存。
 */
export function highlightCode(code: string, lang?: string, options: { cache?: boolean } = {}): string {
    // 流式输出中的代码块每帧都在变：结果不进缓存，免得把写完的代码块挤出去
    if (options.cache === false) {
        highlightStats.computed++;
        return computeHighlight(code, lang);
    }
    const key = `${lang ?? ""}\0${code}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
        // 最近用过的挪到最后（Map 按插入顺序遍历，最前面的是最久没用的）
        cache.delete(key);
        cache.set(key, cached);
        return cached;
    }
    const result = computeHighlight(code, lang);
    highlightStats.computed++;
    cache.set(key, result);
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return result;
}

function computeHighlight(code: string, lang?: string): string {
    try {
        let language = lang?.trim().split(/\s+/)[0]?.toLowerCase();
        if (!language || !hljs.getLanguage(language)) {
            const auto = hljs.highlightAuto(code.slice(0, AUTO_DETECT_LIMIT));
            // 普通文字的 relevance 通常是 1～2，短代码片段 3 左右；认错语言只是颜色不太对，比不上色好
            if (auto.relevance < 3 || !auto.language) return code;
            language = auto.language;
        }
        return htmlToAnsi(hljs.highlight(code, { language, ignoreIllegals: true }).value);
    } catch {
        return code;
    }
}
