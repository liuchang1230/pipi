// 升级后「旧 pi 进程惰性加载旧 chunk」的识别。真实文案来自 1.5.0 升级后的远程
// 报告（nvm 全局安装）：1.3.0 的 chunk-66G7ITPS 尝试 import 已被删除的
// openai-completions-BGCEXFAB。收窄匹配是重点：其它模块缺失不能被吞成「重开就好」。
import { describe, expect, it } from "vitest";
import { isStalePiBundleError } from "../stale-pi";

describe("isStalePiBundleError", () => {
  it("matches the real nvm/POSIX error after a 1.3 → 1.5 upgrade", () => {
    const text =
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/home/crscu/.nvm/versions/node/v22.23.2/lib/node_modules/" +
      "@earendil-works/pi-coding-agent/dist/bundle/chunks/openai-completions-BGCEXFAB.js' imported from " +
      "/home/crscu/.nvm/versions/node/v22.23.2/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/chunk-66G7ITPS.js";
    expect(isStalePiBundleError(text)).toBe(true);
  });

  it("matches Windows separators and double quotes", () => {
    expect(
      isStalePiBundleError(
        'Cannot find module "C:\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\chunks\\openai-completions-X.js"',
      ),
    ).toBe(true);
  });

  it("does not match a missing dependency or another package", () => {
    expect(isStalePiBundleError("Cannot find module 'electron'")).toBe(false);
    expect(isStalePiBundleError("Cannot find module '@earendil-works/pi-ai/dist/index.js'")).toBe(false);
    expect(isStalePiBundleError("Cannot find module '/app/dist/bundle/chunks/openai-completions-X.js'")).toBe(false);
    expect(isStalePiBundleError("TypeError: Cannot read properties of undefined")).toBe(false);
    expect(isStalePiBundleError(null)).toBe(false);
  });

  it("requires the .js chunk suffix (a missing source file is a different failure)", () => {
    expect(
      isStalePiBundleError(
        "Cannot find module '/x/@earendil-works/pi-coding-agent/dist/bundle/chunks/openai-completions-X'",
      ),
    ).toBe(false);
  });
});
