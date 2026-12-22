/**
 * 终端网格对齐（terminal grid）—— 让聊天里的 ASCII 图和终端里一样对齐。
 *
 * 问题（2026-12-21 用户「ASCII 图右侧竖线对不起，终端里是对齐的」）：终端有
 * **字符网格**——宽字符占两格，每个字按格走，与字体度量无关；CSS 的 pre 没有
 * 网格，每个字按**自己字体的 advance** 走。本机（无 CJK 等宽字体）下
 * `--mono-cjk` 实际是 Cascadia（拉丁 0.586em）+ 雅黑回退（中文 1.0em），
 * 1.707 ≠ 2 —— 图里每出现一个中文，右边的竖线就往左漂 0.29 个字宽。
 *
 * 解法：对**含框线制表符**（U+2500–U+257F，ASCII 图的标志）的代码块，把连续
 * 的 CJK 字符包进 `letter-spacing` 补偿 span —— 每个中文字符的步进被补到
 * 恰好 2× 拉丁步进，等于把终端网格搬到 DOM。纯视觉：textContent 不变，
 * 复制/选择逐字一致。若用户装了真正的 CJK 等宽字体（Sarasa 等，中文本来就
 * 是拉丁的两倍宽），测得的补偿 ≈ 0，span 不生成 —— 自动降级为原生对齐。
 */

/** ASCII 图的标志：框线制表符区。 */
export function needsTerminalGrid(text: string): boolean {
  return /[\u2500-\u257F]/.test(text);
}

/** CJK 与全角字符（按 Unicode 区段；半角片假名除外——它们是窄字符）。 */
const CJK_RE = /[\u2E80-\u2EFF\u3000-\u303F\u3130-\u318F\u3200-\u9FFF\uF900-\uFAFF\uFF01-\uFF60]/;

/** 把文本切成「普通文本 / CJK 连续段」交替的 run 列表（纯函数，可测）。 */
export function splitCjkRuns(text: string): Array<{ text: string; cjk: boolean }> {
  const runs: Array<{ text: string; cjk: boolean }> = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const cjk = CJK_RE.test(text[i]!);
    const prev = i > 0 ? CJK_RE.test(text[i - 1]!) : !cjk;
    if (i > 0 && cjk !== prev) {
      runs.push({ text: text.slice(start, i), cjk: prev });
      start = i;
    }
  }
  if (start < text.length) runs.push({ text: text.slice(start), cjk: CJK_RE.test(text[start]!) });
  return runs;
}

/** 每个中文字符需要补的 letter-spacing（px）：2×拉丁步进 − 实测中文步进。 */
let cachedExtra: number | null | undefined;

function measureExtra(): number | null {
  if (cachedExtra !== undefined) return cachedExtra;
  const host = document.documentElement;
  const probe = document.createElement("span");
  probe.style.cssText =
    "position:absolute;visibility:hidden;white-space:pre;pointer-events:none;" +
    "font-family:var(--mono-cjk);font-size:12px;line-height:normal;letter-spacing:normal";
  probe.textContent = "AAAAAAAAAA";
  host.appendChild(probe);
  const latin = probe.getBoundingClientRect().width / 10;
  probe.textContent = "\u878D\u878D\u878D\u878D\u878D\u878D\u878D\u878D\u878D\u878D";
  const cjk = probe.getBoundingClientRect().width / 10;
  probe.remove();
  const extra = 2 * latin - cjk;
  cachedExtra = Math.abs(extra) < 0.05 ? 0 : Math.round(extra * 100) / 100;
  return cachedExtra;
}

/**
 * 「这个代码块要不要网格补偿」+「补偿值」一起给。返回 0 = 字体本身 2:1，
 * 不需要 span；返回 null = 测不了（无 DOM，测试环境）。
 */
export function terminalGridExtra(text: string): number | null {
  if (!needsTerminalGrid(text)) return 0;
  if (typeof document === "undefined") return null;
  return measureExtra();
}
