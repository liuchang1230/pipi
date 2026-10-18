/**
 * 我们写进 `~/.pi/agent/themes/` 的两个主题，必须能过 **pi 自己的**主题校验器。
 *
 * 为什么这条要钉住：pi 1.2.0 起，启动加载的主题也要过 schema 校验，而且是
 * 严格对象——多一个顶层键、多一个 `colors` 键都判 invalid（1.0.4 不会）。
 * 主题被拒收时 pi 只会打一行诊断然后回退，用户看到的是"配色突然变回默认"，
 * 而我们的 remote/本地终端 pty 全部依赖这两个文件。所以：直接 import pi 包里的
 * `validateThemeJson`，用**上游的判断**验我们的产物，而不是在这里手抄一份 token 表。
 *
 * 同一处再钉两件小事：
 *  - `$schema` 指 pi.dev 的规范地址（旧的 GitHub raw 地址只给编辑器用，已废弃）；
 *  - 主题名必须与文件名一致（pi 按 `settings.theme` 的名字找文件）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TERMINAL_THEMES } from "../terminal-theme";

/** pi 的校验器（内部用 typebox；和 pi 启动时调的是同一个函数）。 */
async function piValidator(): Promise<(label: string, json: unknown) => unknown> {
  const mod = (await import(
    "../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme-schema.js"
  )) as { validateThemeJson: (label: string, json: unknown) => unknown };
  return mod.validateThemeJson;
}

describe("shipped pi themes", () => {
  for (const mode of ["dark", "light"] as const) {
    it(`${mode}: pi's own validator accepts the theme JSON`, async () => {
      const validate = await piValidator();
      const theme = TERMINAL_THEMES[mode];
      expect(() => validate(theme.piName, theme.pi)).not.toThrow();
      // Name ↔ file contract: pi looks the file up by the name in settings.
      expect((theme.pi as { name?: string }).name).toBe(theme.piName);
    });

    it(`${mode}: $schema points at the canonical published schema`, () => {
      const theme = TERMINAL_THEMES[mode];
      expect((theme.pi as { $schema?: string }).$schema).toBe("https://pi.dev/schemas/theme.schema.json");
    });
  }

  it("the schema pi ships is the one our URL names", () => {
    // 防止"地址换了但内容对不上"（例如上游改 token 表而我们只改了 URL）。
    const schema = JSON.parse(
      readFileSync(
        join(
          __dirname,
          "../../../node_modules/@earendil-works/pi-coding-agent/schemas/theme.schema.json"
        ),
        "utf8"
      )
    ) as { $id?: string; properties?: { colors?: { additionalProperties?: boolean } } };
    expect(schema.$id).toBe("https://pi.dev/schemas/theme.schema.json");
    expect(schema.properties?.colors?.additionalProperties).toBe(false);
  });
});
