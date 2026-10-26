// A1 invariant tests: THEME_TOKENS is the single color source. These pin the
// generated CSS-vars output AND the cross-source contract — the xterm palette
// must derive its shared fields (accent/text/terminalBg) from the same tokens
// the app chrome uses, so the two can never drift apart again.
import { describe, expect, it } from "vitest";
import { THEME_TOKENS, themeCssVars, MONO_STACK } from "../theme-tokens";
import { TERMINAL_THEMES } from "../terminal-theme";

describe("themeCssVars (generated CSS custom properties)", () => {
  it("emits :root (dark) then [data-theme=light] so light wins the cascade", () => {
    const css = themeCssVars();
    expect(css.indexOf(":root")).toBeLessThan(css.indexOf('[data-theme="light"]'));
    // Dark values present in :root, light values in the override.
    // （2026-10-20 起为 percho 调色板，见 ADR 0025）
    expect(css).toContain("--bg: #17171a");
    expect(css).toContain("--accent: #8b5cf6");
    expect(css).toContain("--hover: #2b2b31");
    expect(css).toContain('--bg: #ffffff');
    expect(css).toContain("--accent: #7c3aed");
    expect(css).toContain("--hover: #f4f4f5");
    expect(css).toContain(`--mono: ${MONO_STACK}`);
  });

  it("covers every var name the stylesheet consumes", () => {
    const css = themeCssVars();
    for (const name of [
      "--bg", "--bg-panel", "--bg-input", "--tool-bg", "--text", "--text-dim", "--border",
      "--accent", "--accent-strong", "--success", "--danger", "--user-bg", "--assistant-bg",
      "--terminal-bg", "--hover", "--hover-medium", "--hover-strong",
      "--hover-soft", "--hover-faint", "--mono",
      // percho token（ADR 0025）
      "--ink-2", "--ink-faint", "--ink-working", "--border-strong", "--bubble", "--rule",
      "--info", "--shadow-dialog", "--shimmer-highlight", "--markdown-code-bg",
      "--markdown-quote-border", "--markdown-link-decoration", "--scrollbar-thumb", "--lg-ol",
    ]) {
      expect(css).toContain(`${name}:`);
    }
  });
});

describe("single-source contract (app chrome ⇄ terminal)", () => {
  it("xterm cursor/selection follow the accent token in both modes", () => {
    expect(TERMINAL_THEMES.dark.xterm.cursor).toBe(THEME_TOKENS.dark.accent);
    expect(TERMINAL_THEMES.dark.xterm.selectionBackground).toBe(THEME_TOKENS.dark.accent);
    expect(TERMINAL_THEMES.light.xterm.cursor).toBe(THEME_TOKENS.light.accent);
    expect(TERMINAL_THEMES.light.xterm.selectionBackground).toBe(THEME_TOKENS.light.accent);
  });

  it("xterm foreground follows the text token", () => {
    expect(TERMINAL_THEMES.dark.xterm.foreground).toBe(THEME_TOKENS.dark.text);
    expect(TERMINAL_THEMES.light.xterm.foreground).toBe(THEME_TOKENS.light.text);
  });

  it("xterm background follows the terminalBg token (matches the scrollbar CSS)", () => {
    expect(TERMINAL_THEMES.dark.xterm.background).toBe(THEME_TOKENS.dark.terminalBg);
    expect(TERMINAL_THEMES.light.xterm.background).toBe(THEME_TOKENS.light.terminalBg);
  });
});
