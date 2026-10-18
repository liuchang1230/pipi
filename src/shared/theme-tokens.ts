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
 * 2026-10-17 起配色改为 macOS 系统色板：系统灰阶（window / panel / input 三层）、
 * 一枚系统蓝强调色（dark #0a84ff / light #0071e3）、Apple 语义色，并用
 * `shadowSoft` / `shadowPop` 表达层级 —— Apple 的层次靠「两层阴影 + hairline」
 * 而不是粗边框。xterm 的 background / cursor / selection / foreground 仍从这里
 * 派生（terminal-theme.ts），所以终端表面与 chrome 不会漂移；pi TUI 自己的 51
 * 个主题色仍是 pipi-dark/light（那是 pi 的调色板，不随 chrome 改）。
 */
export type ThemeMode = "dark" | "light";

export interface AppThemeTokens {
  bg: string;
  bgPanel: string;
  bgInput: string;
  /** Tool-call card surface: dark = deep dark green (subtler than page,
   *  never bright); light = soft sage green (muted, not white). */
  toolBg: string;
  text: string;
  textDim: string;
  border: string;
  accent: string;
  /** Accent tuned for TEXT on an accent-tinted surface (the active tab).
   *  The plain `accent` is a surface/rail color: on light mode it only
   *  reaches 3.7:1 against the 18% accent tint, below the 4.5:1 floor. */
  accentStrong: string;
  success: string;
  danger: string;
  /** Caution / pending state distinct from destructive errors. */
  warning: string;
  userBg: string;
  assistantBg: string;
  /** The terminal viewport background (xterm canvas + scrollbar area). */
  terminalBg: string;
  /** Layered surfaces: resting elevation (cards, selected tab) and floating
   *  elevation (dialogs, menus). Apple's hierarchy is carried by these two
   *  weights plus hairlines — not by thick borders. */
  shadowSoft: string;
  shadowPop: string;
  // Semantic surface tokens (light mode must not be white-on-white).
  hover: string;
  hoverMedium: string;
  hoverStrong: string;
  hoverSoft: string;
  hoverFaint: string;
}

/**
 * UI type stack: Apple's system font where it exists (macOS/iOS), bundled Inter
 * everywhere else (Windows/Linux), CJK fallbacks last. Inter is bundled because
 * SF Pro cannot be redistributed — it is the closest open metric match and has
 * no CJK glyphs, so Chinese still resolves to YaHei/PingFang/Noto.
 */
export const UI_STACK =
  '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", system-ui, sans-serif';

export const MONO_STACK =
  '"SF Mono", "SFMono-Regular", "Cascadia Code", "JetBrains Mono", "Consolas", "Courier New", monospace';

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
export const DESIGN_SCALE = {
  space: { x1: "4px", x2: "6px", x3: "8px", x4: "12px", x5: "16px", x6: "24px" },
  radius: { sm: "6px", md: "8px", lg: "12px", xl: "14px", pill: "999px" },
  /** 语义字号：meta（角标）/ label（工具名、标签）/ body（界面正文）/
   *  chat（聊天正文，比界面正文大半档）/ title（对话框标题）。
   *  chat 曾试 14px：实测偏大（用户 2026-10-17 反馈），收敛到 13.5px。 */
  font: { meta: "10.5px", label: "12px", body: "13px", chat: "13.5px", title: "15px" },
} as const;

/** `:root` declarations for DESIGN_SCALE (theme-independent). */
export function designScaleCssVars(): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(DESIGN_SCALE.space)) lines.push(`  --space-${key.slice(1)}: ${value};`);
  for (const [key, value] of Object.entries(DESIGN_SCALE.radius)) lines.push(`  --radius-${key}: ${value};`);
  for (const [key, value] of Object.entries(DESIGN_SCALE.font)) lines.push(`  --fs-${key}: ${value};`);
  return lines.join("\n");
}

export const THEME_TOKENS: Record<ThemeMode, AppThemeTokens> = {
  dark: {
    // macOS dark system palette (systemGray6 / secondarySystemBackground /
    // tertiarySystemFill), softened away from pure black. Accent is systemBlue
    // dark (#0a84ff); semantic colours are Apple's dark variants.
    bg: "#1c1c1e",
    bgPanel: "#242426",
    bgInput: "#2c2c2e",
    toolBg: "#232325",
    text: "#f2f2f7",
    textDim: "#98989f",
    border: "#3a3a3c",
    accent: "#0a84ff",
    accentStrong: "#64a8ff",
    success: "#30d158",
    danger: "#ff453a",
    warning: "#ff9f0a",
    userBg: "rgba(10, 132, 255, 0.16)",
    assistantBg: "rgba(255, 255, 255, 0.03)",
    terminalBg: "#1c1c1e",
    shadowSoft: "0 1px 2px rgba(0, 0, 0, 0.40)",
    shadowPop: "0 18px 50px rgba(0, 0, 0, 0.55), 0 0 0 0.5px rgba(255, 255, 255, 0.08)",
    hover: "rgba(255, 255, 255, 0.05)",
    hoverMedium: "rgba(255, 255, 255, 0.08)",
    hoverStrong: "rgba(255, 255, 255, 0.12)",
    hoverSoft: "rgba(255, 255, 255, 0.06)",
    hoverFaint: "rgba(255, 255, 255, 0.03)",
  },
  light: {
    // macOS light system palette (systemGroupedBackground + white panels).
    // accent #0071e3 keeps 4.5:1 for accent *text* at 13px; accentStrong is the
    // darker step for text on an accent-tinted surface.
    bg: "#f2f2f7",
    bgPanel: "#ffffff",
    bgInput: "#e8e8ed",
    toolBg: "#f7f7fa",
    text: "#1c1c1e",
    textDim: "#6e6e73",
    border: "#d8d8dd",
    accent: "#0071e3",
    accentStrong: "#0056b3",
    success: "#248a3d",
    danger: "#d70015",
    warning: "#b25000",
    userBg: "rgba(0, 113, 227, 0.10)",
    assistantBg: "rgba(36, 138, 61, 0.05)",
    terminalBg: "#fbfbfd",
    shadowSoft: "0 1px 2px rgba(16, 24, 40, 0.06)",
    shadowPop: "0 18px 50px rgba(16, 24, 40, 0.18), 0 0 0 0.5px rgba(16, 24, 40, 0.08)",
    hover: "rgba(0, 0, 0, 0.045)",
    hoverMedium: "rgba(0, 0, 0, 0.07)",
    hoverStrong: "rgba(0, 0, 0, 0.10)",
    hoverSoft: "rgba(0, 0, 0, 0.055)",
    hoverFaint: "rgba(0, 0, 0, 0.03)",
  },
};

const TOKEN_VAR_MAP: Array<[keyof AppThemeTokens, string]> = [
  ["bg", "--bg"],
  ["bgPanel", "--bg-panel"],
  ["bgInput", "--bg-input"],
  ["toolBg", "--tool-bg"],
  ["text", "--text"],
  ["textDim", "--text-dim"],
  ["border", "--border"],
  ["accent", "--accent"],
  ["accentStrong", "--accent-strong"],
  ["success", "--success"],
  ["danger", "--danger"],
  ["warning", "--warning"],
  ["userBg", "--user-bg"],
  ["assistantBg", "--assistant-bg"],
  ["terminalBg", "--terminal-bg"],
  ["shadowSoft", "--shadow-soft"],
  ["shadowPop", "--shadow-pop"],
  ["hover", "--hover"],
  ["hoverMedium", "--hover-medium"],
  ["hoverStrong", "--hover-strong"],
  ["hoverSoft", "--hover-soft"],
  ["hoverFaint", "--hover-faint"],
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
  return `:root {\n  --mono: ${MONO_STACK};\n${designScaleCssVars()}\n${block(THEME_TOKENS.dark)}\n}\n[data-theme="light"] {\n${block(THEME_TOKENS.light)}\n}`;
}
