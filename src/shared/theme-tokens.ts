/**
 * THEME_TOKENS — the single source of truth for the app's color surface.
 *
 * Both consumers derive from here, never hand-copy:
 *  - styles.css's CSS custom properties are GENERATED at renderer boot from
 *    these tokens (theme-vars.ts injects a <style>); the old hand-written
 *    `:root` / `[data-theme="light"]` blocks are gone.
 *  - terminal-theme.ts's xterm palette imports the shared fields (accent,
 *    text, terminalBg) so the terminal and the app chrome can never drift
 *    apart again (they already agreed — by coincidence, not by contract).
 *
 * 2026-10-20 起取 percho 的设计 token（ADR 0025）：**中性锌灰**（canvas / surface /
 * hover / border 三阶，不带蓝调）、一枚蓝强调色（light #2563eb / dark #2563eb）、
 * 三层阴影（soft / pop / dialog）、以及一套内容层 token（bubble / rule /
 * markdown-* / scrollbar-*）—— percho 的层次靠「阴影 + hairline」，不靠粗边框，
 * 所以每一条都带对应的浅深两份值。
 *
 * 字号**故意不跟 percho**：它以 15px 为正文，而我们在 2026-10-17 已按用户反馈把
 * 聊天正文收到 13.5px（14px 被当场判为偏大）。只换颜色与层级，不换已经定过的字号。
 *
 * xterm 的 background / cursor / selection / foreground 仍从这里派生
 * （terminal-theme.ts），所以终端表面与 chrome 不会漂移；pi TUI 自己的 51 个主题色
 * 仍是 pipi-dark/light（那是 pi 的调色板，不随 chrome 改）。
 */
export type ThemeMode = "dark" | "light";

export interface AppThemeTokens {
  bg: string;
  bgPanel: string;
  bgInput: string;
  /** 工具卡底色：跟 surface 同层（percho 的卡片就是 `bg-surface shadow-soft`）。 */
  toolBg: string;
  text: string;
  textDim: string;
  /** 二级/三级文字（percho 的 ink-2 / ink-faint）：标题与元信息各一档。 */
  ink2: string;
  inkFaint: string;
  /** 工作中状态行的文字基色：日间用 ink-faint，给加深扫光留对比空间。 */
  inkWorking: string;
  border: string;
  /** 分隔线与控件边缘的强档（输入框 hover / 代码块按钮）。 */
  borderStrong: string;
  /** 用户气泡底色（中性，不带强调色调）。 */
  bubble: string;
  /** hairline / fade-rule 的中段色：比 border 稍实，因为两端要渐隐掉一档。 */
  rule: string;
  accent: string;
  /** Accent tuned for TEXT on an accent-tinted surface (the active tab).
   *  The plain `accent` is a surface/rail color: on light mode it only
   *  reaches 3.7:1 against the 18% accent tint, below the 4.5:1 floor. */
  accentStrong: string;
  success: string;
  danger: string;
  /** Caution / pending state distinct from destructive errors. */
  warning: string;
  /** 中性信息色（percho 的 info）：不是提示、不是警告，只是一条结构信息。 */
  info: string;
  userBg: string;
  assistantBg: string;
  /** The terminal viewport background (xterm canvas + scrollbar area). */
  terminalBg: string;
  /** Layered surfaces: resting elevation (cards, selected tab) and floating
   *  elevation (dialogs, menus). Hierarchy is carried by these weights plus
   *  hairlines — not by thick borders. */
  shadowSoft: string;
  shadowPop: string;
  /** 对话框那一层：比 pop 更深、扩散更大（percho 的 shadow-dialog）。 */
  shadowDialog: string;
  // Semantic surface tokens (light mode must not be white-on-white).
  hover: string;
  hoverMedium: string;
  hoverStrong: string;
  hoverSoft: string;
  hoverFaint: string;
  /** 文字扫光的高光色：日间往黑推（加深），夜间往白推（提亮）。 */
  shimmerHighlight: string;
  // 内容层（markdown）：代码 / 引用 / 表格 / 链接各走一个 token
  markdownCodeBg: string;
  markdownCodeText: string;
  markdownQuoteBorder: string;
  markdownQuoteText: string;
  markdownTableBorder: string;
  markdownTableHeadBg: string;
  markdownLinkDecoration: string;
  markdownLinkHover: string;
  scrollbarThumb: string;
  scrollbarThumbHover: string;
  /** 空态构造稿字标：字描边 / 主构造线 / 次级虚线 / 标注文字。 */
  lgOutline: string;
  lgLine1: string;
  lgLine2: string;
  lgLabel: string;
}

export const MONO_STACK =
  '"SF Mono", "SFMono-Regular", "Cascadia Code", "JetBrains Mono", "Consolas", "Courier New", monospace';

/** 多行等宽内容（代码块 / 工具输出 / ASCII 图）用的栈：**CJK 等宽字体放最前**。
 *  为什么不是终端那个顺序：终端有字符网格（宽字符占两格），拉丁与中文由不同字体
 *  画也能对齐；CSS 的 pre 没有网格，每个字按**自己字体的 advance** 走 —— 若拉丁
 *  来自 Cascadia（0.6em）而中文来自另一家（1.0em），2×0.6 ≠ 1.0，框线图的右缘
 *  竖线照样错位（2026-12-21 用户报告）。CJK 等宽字体（Sarasa / Noto CJK Mono /
 *  YaHei Mono）自身就是拉丁 0.5em、中文 1.0em，一个字体服务两种字才严格对齐；
 *  它们的框线字形也按同一度量设计。都没装时才落到 Cascadia/YaHei（此时只能
 *  保证不含中文的图对齐）。 */
export const MONO_CJK_STACK =
  '"Sarasa Mono SC", "Noto Sans Mono CJK SC", "Microsoft YaHei Mono", "Cascadia Code", "Microsoft YaHei", "Consolas", monospace';

/**
 * DESIGN_SCALE — the measuring stick that is NOT theme-dependent.
 *
 * Colours live in THEME_TOKENS; spacing, radii, type sizes and elevation are the
 * same in both themes, so they are emitted once as `:root` vars and reused by
 * new/changed UI. Why it exists: 4336 lines of styles.css carried 227 font-size
 * declarations in 10 sizes, 6 radii and hundreds of hand-picked px spacings — so
 * "the same" card looked different from pane to pane, and an agent adding UI had
 * nothing to reach for but eyeballed px (docs: appearance review 2026-10-17).
 *
 * Migrate on touch — do not mass-rewrite the file. New rules use vars.
 */
const DESIGN_SCALE = {
  space: { x1: "4px", x2: "6px", x3: "8px", x4: "12px", x5: "16px", x6: "24px" },
  radius: { sm: "6px", md: "8px", lg: "12px", xl: "16px", pill: "999px" },
  /** 语义字号：meta（角标）/ label（工具名、标签）/ body（界面正文）/
   *  chat（聊天正文，比界面正文大半档）/ title（对话框标题）。
   *  chat 曾试 14px：实测偏大（用户 2026-10-17 反馈），收敛到 13.5px。 */
  font: { meta: "10.5px", label: "12px", body: "13px", chat: "13.5px", title: "15px" },
} as const;

/** `:root` declarations for DESIGN_SCALE (theme-independent). */
function designScaleCssVars(): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(DESIGN_SCALE.space)) lines.push(`  --space-${key.slice(1)}: ${value};`);
  for (const [key, value] of Object.entries(DESIGN_SCALE.radius)) lines.push(`  --radius-${key}: ${value};`);
  for (const [key, value] of Object.entries(DESIGN_SCALE.font)) lines.push(`  --fs-${key}: ${value};`);
  return lines.join("\n");
}

export const THEME_TOKENS: Record<ThemeMode, AppThemeTokens> = {
  dark: {
    // percho dark（ADR 0025）：canvas / surface / hover 三阶中性灰，强调色是蓝。
    bg: "#17171a",
    bgPanel: "#212126",
    bgInput: "#2b2b31",
    toolBg: "#212126",
    text: "#e6e6ea",
    textDim: "#9a9aa3",
    ink2: "#c6c6cd",
    // 2026-11 对比度：#6e6e77 在 panel 上只有 3.17:1，提到 3.99（bg 上 4.45），仍比 textDim 暗一档。
    inkFaint: "#7e7e87",
    inkWorking: "#9a9aa3",
    border: "#38383f",
    borderStrong: "#4b4b53",
    bubble: "#38383f",
    rule: "#34343c",
    accent: "#2563eb",
    accentStrong: "#93c5fd",
    success: "#34d399",
    danger: "#f87171",
    warning: "#f0b84a",
    info: "#6e6e77",
    // 用户气泡（2026-12-05）：带强调色调的深蓝底，与 AI 的中性气泡区分开。
    // 强调色不落在文字上（文字仍是 --text），只落在底色——「可操作才用强调色」
    // 的 percho 规范管的是交互件，气泡是身份标识。
    userBg: "#223454",
    assistantBg: "transparent",
    terminalBg: "#17171a",
    shadowSoft: "0 0 14px -2px rgba(255, 255, 255, 0.10)",
    shadowPop: "0 4px 16px rgba(255, 255, 255, 0.14)",
    shadowDialog: "0 12px 40px rgba(255, 255, 255, 0.18)",
    hover: "#2b2b31",
    hoverMedium: "#33333a",
    hoverStrong: "#3b3b43",
    hoverSoft: "#26262c",
    hoverFaint: "#202025",
    shimmerHighlight: "rgba(255, 255, 255, 0.95)",
    markdownCodeBg: "#2b2b31",
    markdownCodeText: "#d4d4db",
    markdownQuoteBorder: "#4b4b53",
    markdownQuoteText: "#9a9aa3",
    markdownTableBorder: "#38383f",
    markdownTableHeadBg: "#212126",
    markdownLinkDecoration: "#1d4ed8",
    markdownLinkHover: "#93c5fd",
    scrollbarThumb: "#4b4b53",
    scrollbarThumbHover: "#5d5d66",
    lgOutline: "#5f5f66",
    lgLine1: "#35353c",
    lgLine2: "#2b2b32",
    lgLabel: "#4a4a52",
  },
  light: {
    // 2026-11-29 用户反馈：纯白画布太刺眼 → 暖灰纸感（stone 系）。画布降到
    // #f5f5f4，面板是微妙白仍靠阴影分层；层级关系不变（canvas < surface），
    // 只是整体降一档亮度。正文层级不动，强调色改蓝（ADR 0025 的层级与强调色保留）。
    bg: "#f5f5f4",
    // 阅读隐喻：纸（画布 #f5f5f4）比桌面（面板 #edece9）亮一档——侧栏/顶栏/查看器
    // 是桌面，中间会话区是纸。首版把面板设成 #fbfbfa 近白，画布降灰后反而显得
    // 「只有中间变了」（2026-11-29 用户反馈），整层拉进纸感家族。
    bgPanel: "#edece9",
    bgInput: "#e2e1de",
    toolBg: "#edece9",
    text: "#1c1917",
    textDim: "#6b6b64",
    ink2: "#3f3f3a",
    // 对比度：暖灰底上 #86868f 掉到 3.2:1，压深到 #75756c 保住可读线。
    inkFaint: "#75756c",
    inkWorking: "#9d9d95",
    border: "#dbdad6",
    borderStrong: "#c8c7c2",
    bubble: "#e3e2df",
    rule: "#d4d3cf",
    accent: "#2563eb",
    accentStrong: "#1d4ed8",
    success: "#059669",
    danger: "#d6352c",
    warning: "#c2740a",
    info: "#a1a1aa",
    // 用户气泡（2026-12-05）：浅主题用更淡的蓝灰底，与纸色 AI 气泡区分。
    userBg: "#e0ebfc",
    assistantBg: "transparent",
    terminalBg: "#f5f5f4",
    shadowSoft: "0 0 14px -2px rgba(28, 25, 23, 0.10)",
    shadowPop: "0 4px 16px rgba(28, 25, 23, 0.13)",
    shadowDialog: "0 12px 40px rgba(28, 25, 23, 0.18)",
    hover: "#e7e6e3",
    hoverMedium: "#deddd9",
    hoverStrong: "#d6d5d1",
    hoverSoft: "#f1f0ed",
    hoverFaint: "#f8f8f7",
    shimmerHighlight: "rgba(28, 25, 23, 0.9)",
    markdownCodeBg: "#e2e1de",
    markdownCodeText: "#3f3f3a",
    markdownQuoteBorder: "#d6d5d1",
    markdownQuoteText: "#6b6b64",
    markdownTableBorder: "#dbdad6",
    markdownTableHeadBg: "#e7e6e3",
    markdownLinkDecoration: "#93c5fd",
    markdownLinkHover: "#1d4ed8",
    scrollbarThumb: "#c4c3be",
    scrollbarThumbHover: "#aeada8",
    lgOutline: "#a1a1aa",
    lgLine1: "#d2d1cd",
    lgLine2: "#e4e3e0",
    lgLabel: "#aeada8",
  },
};

const TOKEN_VAR_MAP: Array<[keyof AppThemeTokens, string]> = [
  ["bg", "--bg"],
  ["bgPanel", "--bg-panel"],
  ["bgInput", "--bg-input"],
  ["toolBg", "--tool-bg"],
  ["text", "--text"],
  ["textDim", "--text-dim"],
  ["ink2", "--ink-2"],
  ["inkFaint", "--ink-faint"],
  ["inkWorking", "--ink-working"],
  ["border", "--border"],
  ["borderStrong", "--border-strong"],
  ["bubble", "--bubble"],
  ["rule", "--rule"],
  ["accent", "--accent"],
  ["accentStrong", "--accent-strong"],
  ["success", "--success"],
  ["danger", "--danger"],
  ["warning", "--warning"],
  ["info", "--info"],
  ["userBg", "--user-bg"],
  ["assistantBg", "--assistant-bg"],
  ["terminalBg", "--terminal-bg"],
  ["shadowSoft", "--shadow-soft"],
  ["shadowPop", "--shadow-pop"],
  ["shadowDialog", "--shadow-dialog"],
  ["hover", "--hover"],
  ["hoverMedium", "--hover-medium"],
  ["hoverStrong", "--hover-strong"],
  ["hoverSoft", "--hover-soft"],
  ["hoverFaint", "--hover-faint"],
  ["shimmerHighlight", "--shimmer-highlight"],
  ["markdownCodeBg", "--markdown-code-bg"],
  ["markdownCodeText", "--markdown-code-text"],
  ["markdownQuoteBorder", "--markdown-quote-border"],
  ["markdownQuoteText", "--markdown-quote-text"],
  ["markdownTableBorder", "--markdown-table-border"],
  ["markdownTableHeadBg", "--markdown-table-head-bg"],
  ["markdownLinkDecoration", "--markdown-link-decoration"],
  ["markdownLinkHover", "--markdown-link-hover"],
  ["scrollbarThumb", "--scrollbar-thumb"],
  ["scrollbarThumbHover", "--scrollbar-thumb-hover"],
  ["lgOutline", "--lg-ol"],
  ["lgLine1", "--lg-c1"],
  ["lgLine2", "--lg-c2"],
  ["lgLabel", "--lg-lb"],
];

/** Render the `:root` (dark) and `[data-theme="light"]` blocks from tokens.
 *  Order matters: the light block must come after :root so it wins at equal
 *  specificity — exactly the cascade the old hand-written CSS relied on.
 *  --mono is theme-independent, so it lives in :root only. */
export function themeCssVars(): string {
  const block = (tokens: AppThemeTokens): string => {
    const lines = TOKEN_VAR_MAP.map(([key, varName]) => `  ${varName}: ${tokens[key]};`);
    return lines.join("\n");
  };
  return `:root {\n  --mono: ${MONO_STACK};\n  --mono-cjk: ${MONO_CJK_STACK};\n${designScaleCssVars()}\n${block(THEME_TOKENS.dark)}\n}\n[data-theme="light"] {\n${block(THEME_TOKENS.light)}\n}`;
}
