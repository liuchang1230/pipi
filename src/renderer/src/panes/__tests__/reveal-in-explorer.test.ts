// 「打开文件所在位置」的可见性/可用性判据（2026-10-20）：
// 原来判的是 tab.wsl —— 那个字段从来没有生产者，所以 WSL 分支是死代码。
import { describe, expect, it } from "vitest";
import { canRevealInExplorer } from "../reveal-in-explorer";

describe("canRevealInExplorer", () => {
  it("本地来源：可以", () => {
    expect(canRevealInExplorer({ isRemote: false })).toBe(true);
  });

  it("WSL 来源：可以（主进程映射成 \\wsl$ UNC）", () => {
    expect(canRevealInExplorer({ isRemote: true, wsl: { distro: "Ubuntu-22.04" } })).toBe(true);
  });

  it("SSH 远程来源：不可以（文件在远端磁盘上）", () => {
    expect(canRevealInExplorer({ isRemote: true })).toBe(false);
  });

  it("没有来源：不可以（相对路径不知道该按哪台机器解释）", () => {
    expect(canRevealInExplorer(null)).toBe(false);
    expect(canRevealInExplorer(undefined)).toBe(false);
  });
});
