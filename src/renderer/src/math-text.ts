/**
 * LaTeX 定界符预处理 —— 在 remark-math 看到 markdown 之前跑。
 *
 * 为什么需要：模型输出数学至少有三种拼法 —— `$$…$$` / `$…$`（remark-math
 * 直接认）、`\[…\]` / `\(…\)`（LaTeX 原生定界符）。后一种不预处理就废了：
 * CommonMark 把 `\[` 当转义字符吃掉反斜杠，屏幕上只剩 `[ w=\frac{…} ]` 这样
 * 一段没渲染的原文（2026-12-05 用户报告）。在解析前把这两种定界符归一到
 * `$` 系，remark-math 就能统一接手。
 *
 * 纪律：代码围栏（``` / ~~~）与行内代码（`…`）里的 `\[` 是字面内容（shell
 * 命令、正则），必须原样保留 —— 先把这些片段打包暂存，替换完再放回去。
 * `\\[2pt]`（LaTeX 换行带间距）不含 `\]`，配不上对，天然安全。
 */

const STASH_SENTINEL = "\u0000LTX";

/** 把 `\[ … \]` 换成 `$$ … $$`、`\( … \)` 换成 `$ … $`，代码片段不碰。 */
export function preprocessLatexDelimiters(text: string): string {
  // 快路径：没有反斜杠就没有 LaTeX 定界符，原样返回。
  if (!text.includes("\\")) return text;
  const stash: string[] = [];
  const stashReplacer = (m: string): string => {
    stash.push(m);
    return `${STASH_SENTINEL}${stash.length - 1}${STASH_SENTINEL}`;
  };
  let out = text
    // 先打包代码围栏（未闭合的围栏吃到结尾，与 markdown 的行为一致）。
    .replace(/```[\s\S]*?(?:```|$)/g, stashReplacer)
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, stashReplacer)
    // 再打包行内代码（`` `…` `` / ```` ``…`` ````）。
    .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, stashReplacer);
  // display 数学：\[ … \] → **flow 形式**的 $$（独立成行）。为什么不是就地
  // 替换：remark-math 里单行 `$$…$$` 是 text（行内）数学，KaTeX 会按
  // text-style 排版（分号变小、无居中），而 \[…\] 在 LaTeX 语义里是 display
  // —— 归一时补上换行，让它真正走 flow 构造（居中 + displaystyle）。
  // 空内容不替换：叙述文字里的字面 `\[ \]` 保持原样，不凭空造一个空公式。
  out = out.replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => {
    const body = inner.trim();
    return body ? `\n$$\n${body}\n$$\n` : _m;
  });
  // inline 数学：\( … \) → $ … $（去首尾空格：micromark 的 text 数学要求
  // 定界符内侧不是空格，`\( x \)` 这种带空格的写法不去空格就不认）。
  out = out.replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner: string) => `$${inner.trim()}$`);
  // 放回代码片段。
  out = out.replace(new RegExp(`${STASH_SENTINEL}(\\d+)${STASH_SENTINEL}`, "g"), (_m, idx: string) =>
    stash[Number(idx)] ?? "",
  );
  return out;
}
